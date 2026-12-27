import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import { DomainError, requireCondition } from 'xfactura-core/errors';
import { canonical } from 'xfactura-core/hash';
import { invoiceKinds } from 'xfactura-core/ro/treatments/invoices';
import { bucharestDate, bucharestHour, dayName, type LocalDate } from 'xfactura-core/time';
import { parseInvoiceXml, type InvoiceDocument } from 'xfactura-core/ubl/invoice-document';
import type { Transaction } from '../db/database';
import {
  companies,
  documents,
  dispositions,
  evidence,
  outbox,
  spvMessages,
  spvSyncWindows,
  submissionEvents,
  submissions,
  type submissionStates,
} from '../db/schema';
import { parseInvoiceArchive, type ParsedArchiveMember } from '../adapters/archive';
import {
  EFacturaMessageLimited,
  EFacturaRateLimited,
  EFacturaRefused,
  EFacturaUnauthorized,
} from '../adapters/anaf-efactura';
import { EFacturaUnavailable, type EFacturaPort, type SpvMessage } from '../adapters/efactura';
import { sha256, type ObjectStore } from '../adapters/object-store';
import { appendAudit, type Actor, type Commands } from '../kernel/commands';
import type { CloseCheck } from '../kernel/periods';
import { cnpNamedBy, maskCnpText, maskedCode, refuseNamedCnp } from '../kernel/personal';
import type { Detector, Draft } from '../kernel/work';
import { cleanIdentifierText, dateLabel, idLabel, textLabel } from '../kernel/work-names';
import { recordInvoice } from './invoices';

type State = (typeof submissionStates)[number];
type Step = { state: State; uploadId?: string; downloadId?: string; detail?: string };

/** A `submitting` step with no outcome after this long belongs to an attempt that died. */
export const STALE_SUBMITTING_MS = 10 * 60_000;
/**
 * How long after an upload its message must appear before a fully synced inbox shows it was
 * never received. TO-SOURCE: ANAF's processing horizon; three days is a deliberate margin.
 */
export const ABSENCE_HORIZON_MS = 3 * 86_400_000;
/** How far back ANAF lists messages, which is also the longest window `spv.sync` asks for. */
export const MAX_WINDOW_MS = 60 * 86_400_000;

export const submitInput = z.object({ documentId: z.uuid() }).strict();
export const submissionInput = z.object({ submissionId: z.uuid() }).strict();
export const archiveInput = z.object({ evidenceId: z.uuid() }).strict();
export const archiveView = z.object({
  messageId: z.string(),
  kind: z.string(),
  outcome: z.string(),
  documentId: z.string().nullable(),
  detail: z.string().nullable(),
});
export const syncInput = z
  .object({ from: z.iso.datetime({ offset: true }), to: z.iso.datetime({ offset: true }) })
  .strict()
  .refine((input) => Date.parse(input.from) < Date.parse(input.to), {
    message: 'Intervalul se termină înainte să înceapă.',
  })
  .refine((input) => Date.parse(input.to) - Date.parse(input.from) <= MAX_WINDOW_MS, {
    message: 'Sincronizați cel mult 60 de zile odată.',
  });
export const submissionView = z.object({
  id: z.string(),
  documentId: z.string(),
  number: z.string().nullable(),
  state: z.string(),
  uploadId: z.string().nullable(),
  downloadId: z.string().nullable(),
  detail: z.string().nullable(),
  steps: z.array(z.object({ state: z.string(), at: z.string() })),
});
export const syncView = z.object({
  listed: z.number(),
  recorded: z.number(),
  outcomes: z.record(z.string(), z.number()),
  submissions: z.record(z.string(), z.string()),
  /** The messages ANAF listed and did not deliver, still waited for (`spv.message` items). */
  undelivered: z.array(z.string()),
  /** Why the reading ended before every message was asked for; what it read is kept, and the
   * window is not covered unless only messages waiting since before were left. */
  stopped: z.string().optional(),
});

const issuedKinds = [invoiceKinds.sale, invoiceKinds.saleCredit];

/** The instant a Bucharest calendar day starts. */
export const bucharestMidnight = (date: LocalDate) => bucharestHour(date, 0);

/** Whether the union of the windows covers [from, to). */
export function covered(windows: { from: number; to: number }[], from: number, to: number) {
  let reached = from;
  for (const window of [...windows].sort((a, b) => a.from - b.from)) {
    if (window.from > reached) break;
    reached = Math.max(reached, window.to);
    if (reached >= to) return true;
  }
  return reached >= to;
}

const DAY_MS = 86_400_000;
/** How long a scheduled reading asks ANAF about at once: each part it reads is kept, so a failure
 * resumes from it. */
const PART_MS = 10 * DAY_MS;

/**
 * What a scheduled reading of the inbox asks for at `now`: from the first instant the windows
 * already read leave uncovered, a day earlier for messages ANAF lists late, up to now, in parts;
 * never further back than the 60 days ANAF lists (an hour less, for the time the calls take).
 * `gap`: what fell out of those 60 days unread since the last window, which only the archives
 * downloaded from SPV can still fill.
 */
export function dueWindows(windows: { from: number; to: number }[], now: number) {
  const horizon = now - MAX_WINDOW_MS + 3_600_000;
  let reached = horizon;
  for (const window of [...windows].sort((a, b) => a.from - b.from)) {
    if (window.from > reached) break;
    reached = Math.max(reached, window.to);
  }
  const last = windows.length ? Math.max(...windows.map((window) => window.to)) : null;
  const parts: { from: number; to: number }[] = [];
  for (let from = Math.max(horizon, Math.min(reached, now) - DAY_MS); from < now; from += PART_MS)
    parts.push({ from, to: Math.min(from + PART_MS, now) });
  return { parts, gap: last !== null && last < horizon ? { from: last, to: horizon } : null };
}

/*
 * A message ANAF lists and does not deliver (it refuses the download, answers 5xx or not at all)
 * must not keep the others from being read, nor pass for read. It waits in the outbox, with what
 * the list said of it, and each reading of a later day asks for it again, after the new ones and
 * also once ANAF no longer lists it, until it is delivered or a person sets its worklist item
 * aside.
 *
 * Downloads without an answer one after another (`silenceLimit`) are a service that is down: the
 * reading ends there. Those messages are `unsure`: they wait too, so that the next reading starts
 * with the others, but the worklist does not name them while ANAF may only be down (the failed
 * run is named instead). One asked for on `unsureDays` different days is named all the same, so
 * that a person can set it aside.
 *
 * A download refused with 401 or 403 after the list was given counts as one without an answer:
 * it may be the message's own, or the authorization's, and only the others can tell.
 */
const silenceLimit = 3;
const unsureDays = 3;
/** What the windows one run reads learn of ANAF together. */
export interface Reading {
  /** Downloads without an answer since the last delivery: of new messages, of waiting ones. */
  silent: number;
  silentWaiting: number;
  /** Downloads refused with 401 or 403 one after another, among those without an answer. */
  denied: number;
  /** ANAF delivered something. */
  delivered: boolean;
  /** Why it ended early. */
  ended: Error | null;
  /** Messages still `unsure` after the last window. */
  unsure: number;
}
export const newReading = (): Reading => ({
  silent: 0,
  silentWaiting: 0,
  denied: 0,
  delivered: false,
  ended: null,
  unsure: 0,
});

/** ANAF refuses access (HTTP 401, 403), which it does for a message or for the company. */
const isDenied = (error: unknown): error is EFacturaRefused =>
  error instanceof EFacturaRefused && [401, 403].includes(error.status ?? 0);
const accessDenied = () =>
  new EFacturaUnauthorized(
    'ANAF refuză accesul la mesajele SPV ale companiei: verificați autorizarea în SPV.',
  );
/** The refused access that the unanswered downloads of a reading amount to, if they do. */
export const deniedOf = (reading: Reading) =>
  reading.denied >= silenceLimit ? accessDenied() : null;

const waitingKind = 'spv.message';
const waitingId = (messageId: string) => `spv:${messageId}`;
interface Waiting {
  message: SpvMessage;
  /** Why ANAF says it does not deliver it. */
  reason: string;
  /** The day of Bucharest it was last asked for. */
  tried: string;
  /** On how many different days it was asked for. */
  days: number;
  /** Asked for only while ANAF seemed down. */
  unsure?: boolean;
}

/** Why a message was not delivered, as a person reads it. */
const reasonOf = (error: Error) => {
  const text =
    error instanceof EFacturaUnavailable && !/^(?:ANAF|S-au|Limita) /.test(error.message)
      ? 'ANAF nu a răspuns.'
      : error.message.slice(0, 500).replace(/[:\s]+$/, '');
  return /[.!?]$/.test(text) ? text : `${text}.`;
};

/** The messages ANAF did not deliver, with whether a person set each aside or read it by hand. */
export async function waitingMessages(tx: Transaction, companyId: string) {
  const rows = await tx
    .select({ payload: outbox.payload })
    .from(outbox)
    .where(
      and(
        eq(outbox.companyId, companyId),
        eq(outbox.kind, waitingKind),
        eq(outbox.status, 'pending'),
      ),
    )
    .orderBy(asc(outbox.id));
  const pending = rows.map((row) => row.payload as Waiting);
  // One whose archive a person downloaded and imported was read, under an identifier of its own:
  // the upload it answers and its kind say so.
  const imported = pending.length
    ? await tx
        .select({ uploadId: spvMessages.uploadId, kind: spvMessages.kind })
        .from(spvMessages)
        .where(
          and(
            eq(spvMessages.companyId, companyId),
            inArray(
              spvMessages.uploadId,
              pending.map((item) => item.message.uploadId),
            ),
          ),
        )
    : [];
  const aside = pending.length
    ? await tx
        .select({ id: dispositions.subjectId })
        .from(dispositions)
        .where(
          and(
            eq(dispositions.companyId, companyId),
            eq(dispositions.subjectKind, 'spvMessage'),
            inArray(
              dispositions.subjectId,
              pending.map((item) => item.message.id),
            ),
          ),
        )
    : [];
  const ids = new Set(aside.map((row) => row.id));
  return pending.map((item) => ({
    ...item,
    aside: ids.has(item.message.id),
    read: imported.some(
      ({ uploadId, kind }) => uploadId === item.message.uploadId && kind === item.message.kind,
    ),
  }));
}

const messageNames: Record<SpvMessage['kind'], string> = {
  sent: 'factură trimisă',
  received: 'factură primită',
  error: 'erori la o factură',
  buyer_message: 'mesaj al cumpărătorului',
};

/** The messages ANAF does not deliver, on the worklist until they are read or set aside. */
export const undeliveredDetector: Detector = {
  id: 'spv-undelivered',
  kinds: ['spv.message'],
  async list({ tx, companyId }, page) {
    const found = (await waitingMessages(tx, companyId)).filter(
      ({ message, read, unsure, days }) =>
        !read &&
        !(unsure && days < unsureDays) &&
        (page.only !== undefined
          ? message.id === page.only
          : page.after === null || waitingId(message.id) > page.after),
    );
    const items = found.slice(0, page.limit).map(({ message, reason }): Draft => {
      const date = bucharestDate(message.createdAt);
      return {
        kind: 'spv.message',
        subject: { kind: 'spvMessage', id: message.id },
        // Not a block, which no one could set aside: the month's close holds on it by itself.
        severity: 'warn',
        due: null,
        period: date.slice(0, 7),
        message: cleanIdentifierText(
          `ANAF nu livrează mesajul SPV ${message.id} din ${dayName(date)} (${messageNames[message.kind]}): ${reason} Mesajul este cerut din nou la citirile din zilele următoare.`,
        ),
        details: {
          kind: message.kind,
          outcome: 'undelivered',
          uploadId: message.uploadId,
          date,
          detail: reason,
        },
        labels: {
          kind: textLabel('Tip'),
          outcome: textLabel('Rezultat'),
          uploadId: idLabel('Încărcare SPV', 'spvUpload'),
          date: dateLabel('Data mesajului'),
          detail: textLabel('Detaliu'),
        },
        next: [
          { operation: 'spv.importArchive', by: 'agent', inputHint: {} },
          {
            operation: 'work.dispose',
            by: 'human',
            inputHint: { disposition: 'dealt_with' },
          },
        ],
        cursor: waitingId(message.id),
      };
    });
    return { items, next: found.length > page.limit ? items.at(-1)!.cursor : null };
  },
};

async function latestStep(tx: Transaction, companyId: string, submissionId: string) {
  const [row] = await tx
    .select()
    .from(submissionEvents)
    .where(
      and(
        eq(submissionEvents.companyId, companyId),
        eq(submissionEvents.submissionId, submissionId),
      ),
    )
    .orderBy(desc(submissionEvents.seq))
    .limit(1);
  return row;
}

async function appendStep(
  tx: Transaction,
  actor: Actor,
  submissionId: string,
  step: Step,
  at: number,
) {
  const last = await latestStep(tx, actor.companyId, submissionId);
  await tx.insert(submissionEvents).values({
    companyId: actor.companyId,
    submissionId,
    seq: (last?.seq ?? 0) + 1,
    state: step.state,
    uploadId: step.uploadId ?? null,
    downloadId: step.downloadId ?? null,
    detail: step.detail ?? null,
    createdBy: actor.actorId,
    createdAt: new Date(at).toISOString(),
  });
  await appendAudit(tx, {
    companyId: actor.companyId,
    actorId: actor.actorId,
    ...(actor.agentId ? { agentId: actor.agentId } : {}),
    action: `spv.submission.${step.state}`,
    body: { submissionId, ...step },
  });
}

/** The error messages of an ANAF error report (`header/Error/@errorMessage`). */
function errorMessages(members: ParsedArchiveMember[]) {
  const text = members
    .filter((member) => member.kind === 'supporting_xml')
    .map((member) => member.bytes.toString('utf8'))
    .join('\n');
  return [...text.matchAll(/errorMessage="([^"]*)"/g)].map((match) => match[1]!).join(' | ');
}

/**
 * e-Factura through the SPV: uploads of issued documents, authorized by a person and never
 * repeated on their own; the inbox, read in windows whose union is the coverage; and the
 * archives it delivers, which import purchases and confirm or contradict the company's sales.
 */
export class Spv {
  constructor(
    private readonly commands: Commands,
    private readonly objects: ObjectStore,
    private readonly port?: EFacturaPort,
    /** The time, injectable so tests can reach ANAF's horizons without waiting for them. */
    private readonly clock: () => number = Date.now,
  ) {}

  private connection() {
    requireCondition(this.port, 'SPV_UNAVAILABLE', 'Conexiunea cu SPV nu este configurată.', 503);
    return this.port;
  }

  /** Authorizes the upload of an issued document's kept XML, then sends it once. */
  async submit(actor: Actor, key: string, input: z.infer<typeof submitInput>) {
    this.connection();
    const { submissionId } = await this.commands.run(
      actor,
      key,
      'spv.submit',
      input,
      'write',
      async (tx) => {
        const [document] = await tx
          .select()
          .from(documents)
          .where(and(eq(documents.companyId, actor.companyId), eq(documents.id, input.documentId)));
        requireCondition(
          document && (issuedKinds as string[]).includes(document.kind) && document.evidenceId,
          'NOT_SUBMITTABLE',
          'Se transmit numai facturile și notele de credit emise, cu XML-ul lor.',
        );
        const [source] = await tx
          .select()
          .from(evidence)
          .where(
            and(eq(evidence.companyId, actor.companyId), eq(evidence.id, document.evidenceId)),
          );
        requireCondition(
          source?.mediaType === 'application/xml',
          'NOT_SUBMITTABLE',
          'Documentul nu are un XML e-Factura păstrat.',
        );
        for (const earlier of await tx
          .select({ id: submissions.id })
          .from(submissions)
          .where(
            and(
              eq(submissions.companyId, actor.companyId),
              eq(submissions.documentId, document.id),
            ),
          )) {
          const step = await latestStep(tx, actor.companyId, earlier.id);
          requireCondition(
            step?.state === 'rejected' || step?.state === 'absent',
            'SUBMISSION_OPEN',
            'Documentul a fost deja transmis; o transmitere incertă se clarifică din SPV, nu se repetă.',
            409,
            { submissionId: earlier.id },
          );
        }
        const id = this.commands.ids();
        await tx.insert(submissions).values({
          id,
          companyId: actor.companyId,
          documentId: document.id,
          evidenceId: source.id,
          xmlHash: source.hash,
          createdBy: actor.actorId,
        });
        await appendStep(tx, actor, id, { state: 'authorized' }, this.clock());
        return { submissionId: id };
      },
    );
    await this.send(actor, submissionId);
    return this.view(actor, submissionId);
  }

  /**
   * Sends an authorized submission. Moving to `submitting` is the single claim on the upload:
   * a retry, or a second process, finds it taken and sends nothing.
   */
  private async send(actor: Actor, submissionId: string) {
    const claimed = await this.commands.db.write(async (tx) => {
      await this.commands.authorize(tx, actor, 'write', 'spv.submit');
      const step = await latestStep(tx, actor.companyId, submissionId);
      if (step?.state !== 'authorized') return null;
      await appendStep(tx, actor, submissionId, { state: 'submitting' }, this.clock());
      const [company] = await tx.select().from(companies).where(eq(companies.id, actor.companyId));
      const [row] = await tx
        .select({ hash: submissions.xmlHash })
        .from(submissions)
        .where(and(eq(submissions.companyId, actor.companyId), eq(submissions.id, submissionId)));
      return { cif: company!.cui, hash: row!.hash };
    });
    if (!claimed) return;
    let step: Step;
    try {
      const xml = await this.objects.get(actor.companyId, claimed.hash);
      const { uploadId } = await this.connection().upload({ cif: claimed.cif, xml });
      step = { state: 'submitted', uploadId };
    } catch (error) {
      if (!(error instanceof EFacturaUnavailable || error instanceof EFacturaRefused))
        // Its text can hold what the engine keeps sealed: only its class is written.
        console.error('SPV upload failed', {
          submission: submissionId,
          error: error instanceof Error ? error.name : typeof error,
        });
      step = {
        state: 'uncertain',
        detail:
          error instanceof EFacturaUnavailable
            ? `Răspunsul SPV nu a sosit (${error.message.replace(/\.$/, '')}); rezultatul se află la sincronizare.`
            : error instanceof EFacturaRefused
              ? `Transmiterea a eșuat: ${error.message}`
              : 'Transmiterea s-a oprit din cauza unei erori interne; rezultatul se află la sincronizare.',
      };
    }
    await this.commands.db.write(async (tx) => {
      await this.commands.authorize(tx, actor, 'write', 'spv.submit');
      await appendStep(tx, actor, submissionId, step, this.clock());
    });
  }

  /** Asks ANAF how a submitted upload was processed. */
  async refresh(actor: Actor, input: z.infer<typeof submissionInput>) {
    const port = this.connection();
    const current = await this.view(actor, input.submissionId);
    const cif = await this.commands.db.read(async (tx) => {
      const [company] = await tx.select().from(companies).where(eq(companies.id, actor.companyId));
      return company!.cui;
    });
    let next: Step | null = null;
    if (
      current.state === 'submitting' &&
      this.clock() - Date.parse(current.steps.at(-1)!.at) > STALE_SUBMITTING_MS
    )
      next = {
        state: 'uncertain',
        detail: 'Încercarea de transmitere s-a întrerupt; rezultatul se află la sincronizare.',
      };
    if (current.state === 'submitted') {
      const status = await port.status({ cif, uploadId: current.uploadId! });
      if (status.state === 'ok') next = { state: 'accepted', downloadId: status.messageId };
      if (status.state === 'nok') {
        const archive = await port.download({ cif, messageId: status.messageId });
        next = {
          state: 'rejected',
          downloadId: status.messageId,
          detail: errorMessages(await parseInvoiceArchive(archive)).slice(0, 2000),
        };
      }
    }
    if (next) {
      const step = next;
      await this.commands.db.write(async (tx) => {
        await this.commands.authorize(tx, actor, 'write', 'spv.refresh');
        // Only from the state this answer is about; a concurrent sync may have moved on.
        const latest = await latestStep(tx, actor.companyId, input.submissionId);
        if (latest?.state === current.state)
          await appendStep(tx, actor, input.submissionId, step, this.clock());
      });
    }
    return this.view(actor, input.submissionId);
  }

  /**
   * Lists the inbox for a window, downloads every message not yet recorded and records what
   * its archive became. The window then counts as covered; a message ANAF does not deliver is
   * asked for again on later days (`waitingMessages`), the new ones first. A reading that ends
   * early keeps what it read (`stopped`). `reading` joins the windows of one run.
   */
  async sync(
    actor: Actor,
    key: string,
    input: z.infer<typeof syncInput>,
    reading: Reading = newReading(),
  ) {
    const port = this.connection();
    const from = Date.parse(input.from);
    const to = Date.parse(input.to);
    // A window reaching into the future would count messages not yet created as read.
    requireCondition(
      to <= this.clock(),
      'SPV_WINDOW',
      'Intervalul sincronizat nu poate depăși momentul actual.',
    );
    const cif = await this.commands.db.read(async (tx) => {
      await this.commands.authorize(tx, actor, 'write', 'spv.sync');
      const [company] = await tx.select().from(companies).where(eq(companies.id, actor.companyId));
      return company!.cui;
    });
    const listed = new Map<string, SpvMessage>();
    for (let page = 1, pages = 1; page <= pages; page += 1) {
      const result = await port.messages({ cif, from, to, page }).catch((error: unknown) => {
        throw isDenied(error) ? accessDenied() : error;
      });
      pages = result.pages;
      // Listings can repeat a message across pages and windows; its id identifies it.
      for (const message of result.messages) listed.set(message.id, message);
    }
    const recordedOf = async (tx: Transaction, ids: string[]) =>
      new Set(
        (
          await tx
            .select({ id: spvMessages.id })
            .from(spvMessages)
            .where(
              and(
                eq(spvMessages.companyId, actor.companyId),
                inArray(spvMessages.id, [...ids, '']),
              ),
            )
        ).map((row) => row.id),
      );
    const today = bucharestDate(this.clock());
    const { known, waiting } = await this.commands.db.read(async (tx) => {
      const waiting = await waitingMessages(tx, actor.companyId);
      const ids = [...listed.keys(), ...waiting.map((item) => item.message.id)];
      return { known: await recordedOf(tx, ids), waiting };
    });
    const asked = new Map(listed);
    for (const { message } of waiting) asked.set(message.id, message);
    const before = new Map(waiting.map((item) => [item.message.id, item]));
    const byAge = (a: SpvMessage, b: SpvMessage) =>
      a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1);
    const news = [...listed.values()]
      .filter(({ id }) => !known.has(id) && !before.has(id))
      .sort(byAge);
    // Asked for once a day (ANAF counts the downloads of a message, and today's answer is known),
    // unless ANAF seemed down; those asked for longest ago first, so each has its turn.
    const again = waiting
      .filter(
        (item) =>
          !known.has(item.message.id) &&
          !item.aside &&
          !item.read &&
          (item.tried < today || item.unsure),
      )
      .sort((a, b) =>
        a.tried === b.tried ? byAge(a.message, b.message) : a.tried < b.tried ? -1 : 1,
      )
      .map((item) => item.message);
    const archives = new Map<string, Uint8Array>();
    const fresh: SpvMessage[] = [];
    const missed: { message: SpvMessage; reason: string; silent: boolean }[] = [];
    /** Downloads these in order; false when the reading ends before the last of them. */
    const fetchAll = async (messages: SpvMessage[], count: 'silent' | 'silentWaiting') => {
      for (const message of messages) {
        if (reading[count] >= silenceLimit) return false;
        try {
          archives.set(message.id, await port.download({ cif, messageId: message.id }));
          fresh.push(message);
          Object.assign(reading, { silent: 0, silentWaiting: 0, denied: 0, delivered: true });
        } catch (error) {
          const denied = isDenied(error);
          const silent =
            denied ||
            (error instanceof EFacturaUnavailable && !(error instanceof EFacturaRateLimited));
          const ofMessage =
            error instanceof EFacturaMessageLimited ||
            (error instanceof EFacturaRefused && !(error instanceof EFacturaUnauthorized));
          if (!ofMessage && !silent) {
            // A call limit or a missing authorization holds for every message.
            if (!(error instanceof EFacturaUnavailable || error instanceof EFacturaRefused))
              throw error;
            reading.ended = error;
            return false;
          }
          missed.push({ message, reason: reasonOf(error as Error), silent });
          if (silent) reading.denied = denied ? reading.denied + 1 : 0;
          if (silent && ++reading[count] >= silenceLimit && count === 'silent') {
            reading.ended = deniedOf(reading) ?? (error as Error);
            return false;
          }
        }
      }
      return true;
    };
    // The window is covered once every new message was asked for: the others wait already.
    const covered = await fetchAll(news, 'silent');
    if (covered) await fetchAll(again, 'silentWaiting');
    if (reading.ended && !fresh.length && !missed.length) throw reading.ended;
    const down =
      reading.silent >= silenceLimit ||
      (reading.silentWaiting >= silenceLimit && !reading.delivered);

    return this.commands.run(
      actor,
      key,
      'spv.sync',
      { ...input, messages: fresh.map((message) => message.id) },
      'write',
      async (tx) => {
        const outcomes: Record<string, number> = {};
        const reconciled: Record<string, string> = {};
        // Another reading may have recorded some while this one downloaded them.
        const already = await recordedOf(tx, [...asked.keys()]);
        const recording = fresh.filter((message) => !already.has(message.id));
        for (const message of recording) {
          const outcome = await this.record(tx, actor, message, archives.get(message.id)!);
          outcomes[outcome.outcome] = (outcomes[outcome.outcome] ?? 0) + 1;
          if (outcome.submission) reconciled[outcome.submission] = outcome.state!;
        }
        for (const { message, reason, silent } of missed) {
          if (already.has(message.id)) continue;
          const named = before.get(message.id);
          const days = (named?.days ?? 0) + (named?.tried === today ? 0 : 1);
          const unsure = down && silent && (!named || named.unsure);
          const payload: Waiting = {
            message,
            reason,
            tried: today,
            days,
            ...(unsure ? { unsure: true } : {}),
          };
          await tx
            .insert(outbox)
            .values({
              id: waitingId(message.id),
              companyId: actor.companyId,
              kind: waitingKind,
              payload,
              attempts: 1,
            })
            .onConflictDoUpdate({
              target: [outbox.companyId, outbox.id],
              set: { payload, attempts: sql`${outbox.attempts} + 1` },
            });
        }
        const read = [...already, ...recording.map((message) => message.id)];
        if (read.length)
          await tx
            .update(outbox)
            .set({ status: 'done' })
            .where(
              and(
                eq(outbox.companyId, actor.companyId),
                eq(outbox.kind, waitingKind),
                inArray(outbox.id, read.map(waitingId)),
              ),
            );
        // ANAF answers: what was left unsure is the messages' own.
        if (!down && !reading.ended)
          await tx
            .update(outbox)
            .set({ payload: sql`json_remove(${outbox.payload}, '$.unsure')` })
            .where(
              and(
                eq(outbox.companyId, actor.companyId),
                eq(outbox.kind, waitingKind),
                eq(outbox.status, 'pending'),
              ),
            );
        if (covered) {
          const [last] = await tx
            .select({ seq: spvSyncWindows.seq })
            .from(spvSyncWindows)
            .where(eq(spvSyncWindows.companyId, actor.companyId))
            .orderBy(desc(spvSyncWindows.seq))
            .limit(1);
          await tx.insert(spvSyncWindows).values({
            companyId: actor.companyId,
            seq: (last?.seq ?? 0) + 1,
            from,
            to,
            messages: listed.size,
            createdBy: actor.actorId,
          });
        }
        Object.assign(reconciled, await this.confirmAbsences(tx, actor));
        const left = (await waitingMessages(tx, actor.companyId)).filter(
          (item) => !item.aside && !item.read,
        );
        reading.unsure = left.filter((item) => item.unsure).length;
        return {
          listed: listed.size,
          recorded: recording.length,
          outcomes,
          submissions: reconciled,
          undelivered: left.map((item) => item.message.id),
          ...(reading.ended ? { stopped: reasonOf(reading.ended) } : {}),
        };
      },
    );
  }

  /** Whether this installation reaches e-Factura at all. */
  get available() {
    return this.port !== undefined;
  }

  /** What a scheduled reading asks for now (`dueWindows`). */
  due(companyId: string) {
    return this.commands.db.read(async (tx) =>
      dueWindows(
        await tx
          .select({ from: spvSyncWindows.from, to: spvSyncWindows.to })
          .from(spvSyncWindows)
          .where(eq(spvSyncWindows.companyId, companyId)),
        this.clock(),
      ),
    );
  }

  /**
   * An archive downloaded from the SPV website, kept as evidence: read like a synced message.
   * It has no ANAF message metadata, so its direction comes from the invoice (the company as
   * supplier: sent) and it adds nothing to the synced coverage.
   */
  importArchive(actor: Actor, key: string, input: z.infer<typeof archiveInput>) {
    const execute = async (tx: Transaction) => {
      const [source] = await tx
        .select()
        .from(evidence)
        .where(and(eq(evidence.companyId, actor.companyId), eq(evidence.id, input.evidenceId)));
      requireCondition(source, 'EVIDENCE', 'Documentul justificativ nu este disponibil.', 404);
      const bytes = await this.objects.get(actor.companyId, source.hash);
      // The archive is the caller's, not ANAF's: whom its invoice names may be a guess.
      if (!(await this.commands.readable(tx, actor))(['personal'])) {
        // What stops a damaged archive names its member, which may be named by a CNP.
        const members = await parseInvoiceArchive(bytes).catch((error: unknown) => {
          if (!(error instanceof DomainError)) throw error;
          const { code, message, status, details } = error;
          throw new DomainError(code, maskCnpText(message, true), status, details);
        });
        const given = members.find((item) => item.kind === 'invoice');
        if (given) refuseNamedCnp(false, actor, parseInvoiceXml(given.bytes));
      }
      const id = `archive:${source.hash.slice(0, 40)}`;
      const [known] = await tx
        .select()
        .from(spvMessages)
        .where(and(eq(spvMessages.companyId, actor.companyId), eq(spvMessages.id, id)));
      if (known)
        return {
          messageId: id,
          kind: known.kind,
          outcome: known.outcome,
          documentId: known.documentId,
          detail: known.detail,
        };
      const members = await parseInvoiceArchive(bytes);
      const invoice = members.find((member) => member.kind === 'invoice');
      const [company] = await tx.select().from(companies).where(eq(companies.id, actor.companyId));
      const supplier = invoice && parseInvoiceXml(invoice.bytes).supplier;
      const message: SpvMessage = {
        id,
        // ANAF names the invoice member after the upload index.
        uploadId: (invoice ?? members[0])?.filename.replace(/\.xml$/i, '') ?? '',
        kind: !invoice
          ? 'error'
          : supplier!.country === 'RO' && supplier!.taxId.replace(/^RO/i, '') === company!.cui
            ? 'sent'
            : 'received',
        createdAt: this.clock(),
        details: `Arhivă încărcată: ${source.filename}`.slice(0, 500),
      };
      const result = await this.record(tx, actor, message, bytes);
      return {
        messageId: id,
        kind: message.kind,
        outcome: result.outcome,
        documentId: result.documentId ?? null,
        detail: result.detail ?? null,
      };
    };
    // Its detail quotes ANAF's messages and a sale's differences: read as `messages` gives it.
    return this.commands.run(
      actor,
      key,
      'spv.importArchive',
      input,
      'write',
      execute,
      async (tx, access, result) => {
        const cnps = (await this.commands.disclosable(tx, actor, access.role))(['personal']);
        return cnps || result.detail === null
          ? result
          : { ...result, detail: maskCnpText(result.detail, true) };
      },
    );
  }

  /** What one message's archive becomes: a purchase, a confirmed sale or a submission's end. */
  private async record(tx: Transaction, actor: Actor, message: SpvMessage, archive: Uint8Array) {
    const keep = async (bytes: Uint8Array, filename: string, mediaType: string) => {
      const hash = sha256(bytes);
      const [stored] = await tx
        .select({ id: evidence.id })
        .from(evidence)
        .where(and(eq(evidence.companyId, actor.companyId), eq(evidence.hash, hash)));
      if (stored) return { id: stored.id, hash };
      await this.objects.put(actor.companyId, bytes, 64 * 1024 * 1024);
      const id = this.commands.ids();
      await tx.insert(evidence).values({
        id,
        companyId: actor.companyId,
        hash,
        filename,
        mediaType,
        size: bytes.length,
        createdBy: actor.actorId,
        engineAt: this.commands.clock(),
      });
      return { id, hash };
    };
    const archiveEvidence = await keep(archive, `spv-${message.id}.zip`, 'application/zip');
    let result: {
      outcome: (typeof spvMessages.$inferInsert)['outcome'];
      documentId?: string;
      detail?: string;
      submission?: string;
      state?: State;
    };
    try {
      result = await this.interpret(tx, actor, message, await parseInvoiceArchive(archive), keep);
    } catch (error) {
      result = {
        outcome: 'error',
        detail: `${(error as DomainError).code ?? 'ERROR'}: ${(error as Error).message}`.slice(
          0,
          2000,
        ),
      };
    }
    await tx.insert(spvMessages).values({
      companyId: actor.companyId,
      id: message.id,
      uploadId: message.uploadId,
      kind: message.kind,
      createdAtAnaf: message.createdAt,
      details: message.details.slice(0, 2000),
      evidenceId: archiveEvidence.id,
      documentId: result.documentId ?? null,
      outcome: result.outcome,
      detail: result.detail ?? null,
      createdBy: actor.actorId,
    });
    return result;
  }

  private async interpret(
    tx: Transaction,
    actor: Actor,
    message: SpvMessage,
    members: ParsedArchiveMember[],
    keep: (
      bytes: Uint8Array,
      filename: string,
      mediaType: string,
    ) => Promise<{ id: string; hash: string }>,
  ) {
    const pending = await this.pendingSubmissions(tx, actor.companyId);
    if (message.kind === 'error') {
      const submission = pending.find((item) => item.uploadId === message.uploadId);
      if (!submission) return { outcome: 'recorded' as const, detail: errorMessages(members) };
      await appendStep(
        tx,
        actor,
        submission.id,
        {
          state: 'rejected',
          downloadId: message.id,
          detail: errorMessages(members).slice(0, 2000),
        },
        this.clock(),
      );
      return {
        outcome: 'reconciled' as const,
        documentId: submission.documentId,
        submission: submission.id,
        state: 'rejected' as const,
      };
    }
    if (message.kind === 'buyer_message') return { outcome: 'recorded' as const };
    const member = members.find((item) => item.kind === 'invoice');
    if (!member) throw new DomainError('ARCHIVE_INVOICE', 'Arhiva nu conține factura.');
    const kept = await keep(member.bytes, member.filename, 'application/xml');
    if (message.kind === 'received') {
      const recorded = await recordInvoice(
        tx,
        actor,
        kept.id,
        member.bytes,
        'spv',
        this.commands.ids,
        this.commands.identities,
      );
      return {
        outcome: recorded.created ? ('created' as const) : ('matched' as const),
        documentId: recorded.row.id,
      };
    }

    // A sent invoice: the end of one of our submissions, or confirmation of a known sale.
    const submission = pending.find(
      (item) => item.xmlHash === kept.hash || item.uploadId === message.uploadId,
    );
    if (submission) {
      await appendStep(
        tx,
        actor,
        submission.id,
        {
          state: 'accepted',
          uploadId: message.uploadId,
          downloadId: message.id,
          detail: 'Confirmată din SPV.',
        },
        this.clock(),
      );
      return {
        outcome: 'reconciled' as const,
        documentId: submission.documentId,
        submission: submission.id,
        state: 'accepted' as const,
      };
    }
    const body = parseInvoiceXml(member.bytes);
    const [known] = await tx
      .select({ id: documents.id, body: documents.body, evidenceId: documents.evidenceId })
      .from(documents)
      .where(
        and(
          eq(documents.companyId, actor.companyId),
          eq(documents.number, body.number),
          eq(documents.docDate, body.issueDate),
          inArray(documents.kind, issuedKinds),
        ),
      );
    if (!known) {
      const recorded = await recordInvoice(
        tx,
        actor,
        kept.id,
        member.bytes,
        'spv',
        this.commands.ids,
        this.commands.identities,
      );
      return { outcome: 'created' as const, documentId: recorded.row.id };
    }
    const differences = compareSale(JSON.parse(known.body) as InvoiceDocument, body);
    return differences.length
      ? { outcome: 'differs' as const, documentId: known.id, detail: differences.join('; ') }
      : { outcome: 'matched' as const, documentId: known.id };
  }

  /** Submissions still waiting for ANAF's answer. */
  private async pendingSubmissions(tx: Transaction, companyId: string) {
    const rows = await tx.select().from(submissions).where(eq(submissions.companyId, companyId));
    const pending = [];
    for (const row of rows) {
      const step = await latestStep(tx, companyId, row.id);
      if (step?.state !== 'submitted' && step?.state !== 'uncertain') continue;
      const [upload] = await tx
        .select({ uploadId: submissionEvents.uploadId })
        .from(submissionEvents)
        .where(
          and(
            eq(submissionEvents.companyId, companyId),
            eq(submissionEvents.submissionId, row.id),
            eq(submissionEvents.state, 'submitted'),
          ),
        );
      pending.push({ ...row, uploadId: upload?.uploadId ?? null });
    }
    return pending;
  }

  /** An uncertain upload whose whole horizon is synced, without its message, never arrived. */
  private async confirmAbsences(tx: Transaction, actor: Actor) {
    const windows = await tx
      .select({ from: spvSyncWindows.from, to: spvSyncWindows.to })
      .from(spvSyncWindows)
      .where(eq(spvSyncWindows.companyId, actor.companyId));
    // The answer to an upload may be a message ANAF does not deliver: nothing is absent then.
    const waiting = (await waitingMessages(tx, actor.companyId)).filter(
      ({ message, read }) => !read && ['sent', 'error'].includes(message.kind),
    );
    const confirmed: Record<string, string> = {};
    for (const submission of await this.pendingSubmissions(tx, actor.companyId)) {
      const steps = await tx
        .select()
        .from(submissionEvents)
        .where(
          and(
            eq(submissionEvents.companyId, actor.companyId),
            eq(submissionEvents.submissionId, submission.id),
          ),
        )
        .orderBy(asc(submissionEvents.seq));
      if (steps.at(-1)?.state !== 'uncertain') continue;
      const sent = Date.parse(steps.find((step) => step.state === 'submitting')!.createdAt);
      const [from, to] = [sent - 60_000, sent + ABSENCE_HORIZON_MS];
      if (!covered(windows, from, to)) continue;
      if (waiting.some(({ message }) => message.createdAt >= from && message.createdAt < to))
        continue;
      await appendStep(
        tx,
        actor,
        submission.id,
        {
          state: 'absent',
          detail:
            'SPV nu conține încărcarea în intervalul sincronizat; poate fi autorizată din nou.',
        },
        this.clock(),
      );
      confirmed[submission.id] = 'absent';
    }
    return confirmed;
  }

  view(actor: Actor, submissionId: string) {
    return this.commands.read(actor, 'spv.submissions', async (tx, access) => {
      const [row] = await tx
        .select({ submission: submissions, number: documents.number })
        .from(submissions)
        .innerJoin(
          documents,
          and(
            eq(documents.companyId, submissions.companyId),
            eq(documents.id, submissions.documentId),
          ),
        )
        .where(and(eq(submissions.companyId, actor.companyId), eq(submissions.id, submissionId)));
      requireCondition(row, 'NOT_FOUND', 'Transmiterea nu există.', 404);
      const cnps = (await this.commands.disclosable(tx, actor, access.role))(['personal']);
      return this.describe(tx, actor.companyId, row.submission, row.number, !cnps);
    });
  }

  list(actor: Actor) {
    return this.commands.read(actor, 'spv.submissions', async (tx, access) => {
      const cnps = (await this.commands.disclosable(tx, actor, access.role))(['personal']);
      const rows = await tx
        .select({ submission: submissions, number: documents.number })
        .from(submissions)
        .innerJoin(
          documents,
          and(
            eq(documents.companyId, submissions.companyId),
            eq(documents.id, submissions.documentId),
          ),
        )
        .where(eq(submissions.companyId, actor.companyId))
        .orderBy(asc(submissions.createdAt), asc(submissions.id));
      return Promise.all(
        rows.map((row) => this.describe(tx, actor.companyId, row.submission, row.number, !cnps)),
      );
    });
  }

  /** ANAF's messages; a caller who may not read personal data in clear reads their details
   * without CNPs (a B2C buyer's, quoted by the comparison of a sale or by ANAF). */
  messages(actor: Actor) {
    return this.commands.read(actor, 'spv.messages', async (tx, access) => {
      const cnps = (await this.commands.disclosable(tx, actor, access.role))(['personal']);
      const rows = await tx
        .select({
          id: spvMessages.id,
          uploadId: spvMessages.uploadId,
          kind: spvMessages.kind,
          createdAt: spvMessages.createdAtAnaf,
          documentId: spvMessages.documentId,
          outcome: spvMessages.outcome,
          detail: spvMessages.detail,
        })
        .from(spvMessages)
        .where(eq(spvMessages.companyId, actor.companyId))
        .orderBy(asc(spvMessages.createdAtAnaf), asc(spvMessages.id));
      return cnps
        ? rows
        : rows.map((row) => ({
            ...row,
            detail: row.detail === null ? null : maskCnpText(row.detail, true),
          }));
    });
  }

  /** A submission with its steps; `mask`: ANAF's messages without CNPs, for a caller who may
   * not read personal data in clear. */
  private async describe(
    tx: Transaction,
    companyId: string,
    submission: typeof submissions.$inferSelect,
    number: string | null,
    mask = false,
  ) {
    const steps = await tx
      .select()
      .from(submissionEvents)
      .where(
        and(
          eq(submissionEvents.companyId, companyId),
          eq(submissionEvents.submissionId, submission.id),
        ),
      )
      .orderBy(asc(submissionEvents.seq));
    const last = steps.at(-1)!;
    return {
      id: submission.id,
      documentId: submission.documentId,
      number: mask && number ? maskCnpText(number) : number,
      state: last.state,
      uploadId: steps.findLast((step) => step.uploadId)?.uploadId ?? null,
      downloadId: steps.findLast((step) => step.downloadId)?.downloadId ?? null,
      detail: mask && last.detail ? maskCnpText(last.detail, true) : last.detail,
      steps: steps.map((step) => ({ state: step.state, at: step.createdAt })),
    };
  }
}

/** Where an SPV copy of a sale differs from the document in the books. */
function compareSale(books: InvoiceDocument, spv: InvoiceDocument) {
  const differences: string[] = [];
  const same = <T>(label: string, a: T, b: T, shown = (value: T): unknown => value) => {
    if (canonical(a) !== canonical(b))
      differences.push(
        `${label}: ${canonical(shown(a))} în registre, ${canonical(shown(b))} în SPV`,
      );
  };
  same('tip', books.documentType, spv.documentType);
  same('monedă', books.currency, spv.currency);
  // The buyer is who the code names: a person's CNP, however either copy writes it, is the same
  // buyer. A code is masked before it is written into the message, which every reader sees, as a
  // JSON string would write a tab or a line break inside it as `\t` or `\n`.
  const buyer = (code: string) => cnpNamedBy(code) ?? code.replace(/^RO/i, '');
  same('client', buyer(books.customer.taxId), buyer(spv.customer.taxId), maskedCode);
  same('totaluri', books.totals, spv.totals);
  same('TVA', books.taxes, spv.taxes);
  return differences;
}

/** Uploads still without an answer are reported. Whether the month's messages were read is
 * `spv.coverage` (`missing-work.ts`). */
export const spvChecks: CloseCheck[] = [
  {
    id: 'spv.pending',
    async run(tx, companyId, month) {
      const rows = await tx
        .select({ id: submissions.id, date: documents.docDate })
        .from(submissions)
        .innerJoin(
          documents,
          and(
            eq(documents.companyId, submissions.companyId),
            eq(documents.id, submissions.documentId),
          ),
        )
        .where(eq(submissions.companyId, companyId));
      const pending: string[] = [];
      for (const row of rows.filter((item) => item.date.startsWith(month))) {
        const step = await latestStep(tx, companyId, row.id);
        if (step && !['accepted', 'rejected', 'absent'].includes(step.state)) pending.push(row.id);
      }
      return pending.length
        ? [
            {
              code: 'SPV_PENDING',
              severity: 'warn' as const,
              message: 'Există facturi din această lună transmise fără răspuns definitiv din SPV.',
              count: pending.length,
              items: pending.slice(0, 20),
            },
          ]
        : [];
    },
  },
];
