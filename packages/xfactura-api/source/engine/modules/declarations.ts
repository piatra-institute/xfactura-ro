import { and, asc, desc, eq } from 'drizzle-orm';
import { z } from 'zod';
import { requireCondition } from 'xfactura-core/errors';
import { hashOf } from 'xfactura-core/hash';
import type { ReturnFormats } from 'xfactura-core/ro/declarations/formats';
import type { DataClass, Issue, JsonValue, ReadSetEntry } from 'xfactura-core/kernel';
import { vatPeriodEnd } from 'xfactura-core/ro/treatments/vat-settlement';
import type { Transaction } from '../db/database';
import {
  artifactEvents,
  artifacts,
  commands,
  evidence,
  fiscalYears,
  taxPeriodEvents,
  type artifactStates,
} from '../db/schema';
import type { DeclarationValidator } from '../adapters/declaration-validator';
import { pdfAttachments, pdfHasSignature, type PdfAttachments } from '../adapters/pdf-attachments';
import { sha256, type ObjectStore } from '../adapters/object-store';
import type { ActionHandler } from '../kernel/actions';
import { appendAudit, commandKey, type Actor, type Commands } from '../kernel/commands';
import { lockedByReturnMessage } from '../kernel/errors';
import { maskCnpText, shownFilename } from '../kernel/personal';
import { taxPeriodLock } from '../kernel/tax-locks';
import { d212CountsPersonal, d212WithoutPersonal } from './pit-personal';
import { FormatGaps } from './format-gaps';

type State = (typeof artifactStates)[number];
/** A return's problem; `health` when it names a medical certificate or quotes its codes (D112's
 * sick leave), which a caller who may not read health data reads as `healthProblem`. */
export type DeclarationProblem = {
  code: string;
  message: string;
  health?: true;
  /** It tells of a person's own situation: a caller who may not read personal data learns only
   * that it stops the return. */
  personal?: true;
  details?: JsonValue;
};

/** The steps whose detail comes from outside the engine (ANAF's validator, ANAF's answer as
 * recorded), and what a caller who may not read a return's health data reads instead. */
const personalProblem =
  'Declarația nu se poate pregăti din cauza unor date personale ale titularului, pe care nu le puteți vedea: o pregătește o persoană care are acces la ele.';
const outsideDetails: readonly string[] = ['validation_failed', 'accepted', 'rejected'];
const personalDetail =
  'Ascuns: mesajul validatorului sau al ANAF poate cita date personale din declarația unică.';
const healthDetail =
  'Ascuns: mesajul validatorului sau al ANAF poate cita date de sănătate (coduri de diagnostic) din D112.';

/** A return's notices for a caller who may not read health data: those that tell of someone's
 * absence are left out. */
export const noticesWithoutHealth = <T>(notices: readonly T[] | undefined): T[] =>
  (notices ?? []).filter((notice) => !(notice as { health?: true } | null)?.health);

/**
 * A D112's summary (its `prepared` step) as a caller who may not read health data reads it: when
 * the month is due, not why. A quarterly employer's month filed monthly because of sick leave or
 * a contract that ended (`basis: event`, art. 147 alin. (11)) would tell it, and so would its
 * deadline's rule: every D112's filing names the return's deadline alone (`D112`), as the
 * calendar does (`d112WithoutHealth`). The notices about someone's absence are left out.
 */
function summaryWithoutHealth(detail: string) {
  let summary: {
    filing?: { period?: unknown; month?: unknown } | null;
    notices?: { health?: true }[];
  } | null;
  try {
    summary = JSON.parse(detail) as typeof summary;
  } catch {
    return detail;
  }
  if (!summary) return detail;
  const { notices, ...rest } = summary;
  const told = noticesWithoutHealth(notices);
  const shown = { ...rest, ...(told.length ? { notices: told } : {}) };
  if (!summary.filing) return notices ? JSON.stringify(shown) : detail;
  const { period, month } = summary.filing;
  return JSON.stringify({
    ...shown,
    filing: { period, month, deadline: 'D112', counted: null, basis: null, event: null },
  });
}

/** What a problem about sick leave says to a caller who may not read health data. */
const healthProblem =
  'Absența sau concediul medical al unui salariat (date de sănătate pe care această identitate nu le poate citi) împiedică declarația: un proprietar sau un revizor vede problema pregătind-o.';

/** The returns whose files carry individuals' identifying data: the CNPs they open from their
 * seals (D112's insured, D204's members, D205's beneficiaries, D212's taxpayer, D394's and
 * D406's individuals) or a non-resident's identification (D207); D112 also each insured's pay and
 * the diagnosis and indemnity codes of their medical certificates: `health`, whether or not a
 * month had sick leave, so that a file's classes never tell that someone was ill. */
const personalReturns: Record<string, DataClass[]> = {
  D112: ['health', 'payroll', 'personal'],
  D204: ['personal'],
  D205: ['personal'],
  D207: ['personal'],
  D212: ['personal'],
  D394: ['personal'],
  D406: ['personal'],
};

/** The data classes of a return's files beyond `evidence`: its XML, ANAF's PDF of it, the signed
 * copy and ANAF's answers are `tax`, and some `personal`, `payroll` and `health` too
 * (`personalReturns`). `evidence.read`, `.list` and `.get` give them only to a caller who may read
 * every one. */
export const declarationClasses = (kind: string): DataClass[] => [
  'tax',
  ...(personalReturns[kind] ?? []),
];

/**
 * One kind of return the books produce. `prepare` reads what the return is computed from and
 * writes its XML in ANAF's format for the period; the read-set hash is what makes a prepared
 * return stale when the books change.
 */
export interface DeclarationKind {
  kind: string;
  description: string;
  /** The tax ledger an authorized return locks for its period; null for informative returns. */
  tax: string | null;
  period: z.ZodType<string>;
  /** ANAF's format for the reporting period, or null (a FORMAT_GAP) when no layout is verified
   * for it: the registry of layouts (core `ro/declarations/formats.ts`) pins each with the last
   * period someone verified it for, and a later period is not written in it. */
  format(period: string): string | null;
  prepare(
    tx: Transaction,
    companyId: string,
    period: string,
    options: Record<string, unknown>,
  ): Promise<{
    xml: string;
    inputs: ReadSetEntry[];
    problems: DeclarationProblem[];
    summary: JsonValue;
  }>;
  /** Reads the same inputs again, for staleness; `summary` is the one `prepare` returned, for a
   * kind whose inputs depend on whose return it is. */
  inputs(
    tx: Transaction,
    companyId: string,
    period: string,
    summary?: JsonValue,
  ): Promise<ReadSetEntry[]>;
  /** What of these inputs changed since `prepare`, for a kind that can name it: the reason, and
   * the inputs as they would be had only that not changed. Null when it is something else. */
  changed?(
    inputs: readonly ReadSetEntry[],
    summary: JsonValue,
  ): { message: string; without: ReadSetEntry[] } | null;
  options?: z.ZodType<Record<string, unknown>>;
  /** False when ANAF publishes no validator for the period's format (D212 for the income of
   * 2025, filed only through ANAF's web form): its returns are checked by the module's own
   * controls, never reach `validated_official`, and so cannot be authorized. */
  officialValidation?(period: string): boolean;
  /** What a person should know before authorizing the return, none of it blocking: facts nobody
   * stated, each with its question. */
  notices?(
    tx: Transaction,
    companyId: string,
    artifact: { period: string; summary: JsonValue },
  ): Promise<Issue[]>;
  /**
   * For a return nobody files twice for a period (D300, D398): why one ANAF holds is neither
   * replaced nor followed by another, nor its period reopened. The others admit a rectifying one.
   */
  filedOnce?(
    tx: Transaction,
    companyId: string,
    period: string,
  ): Promise<DeclarationProblem | null>;
  /**
   * What authorizing the return needs beyond ANAF's validation, each a blocking finding: the
   * annual statements' signature roles (Legea 82/1991 art. 28 alin. (10)–(13)) and the
   * accompanying documents a person must supply. `summary` is the one `prepare` returned.
   */
  authorization?(
    tx: Transaction,
    companyId: string,
    artifact: { period: string; summary: JsonValue },
  ): Promise<DeclarationProblem[]>;
}

/**
 * A kind's format for a period: what `write` names, when the registry has a layout verified for
 * the period; null (a FORMAT_GAP) otherwise, or when the writer refuses the period.
 */
export function verifiedFormat(
  formats: ReturnFormats,
  kind: string,
  period: string,
  write: () => string | null,
): string | null {
  if (!formats.layout(kind, period)) return null;
  try {
    return write();
  } catch {
    return null;
  }
}

export const prepareInput = z
  .object({
    kind: z.string().min(1).max(20),
    period: z.string().min(4).max(10),
    /** The return this one rectifies. */
    supersedesId: z.uuid().optional(),
    options: z.record(z.string(), z.unknown()).default({}),
  })
  .strict();
export const artifactInput = z.object({ artifactId: z.uuid() }).strict();
export const signedInput = z.object({ artifactId: z.uuid(), evidenceId: z.uuid() }).strict();
export const submissionInput = z
  .object({
    artifactId: z.uuid(),
    /** ANAF's registration number from the receipt (recipisă). */
    registrationNumber: z.string().trim().min(1).max(60),
    submittedOn: z.iso.date(),
    receiptEvidenceId: z.uuid().optional(),
  })
  .strict();
export const outcomeInput = z
  .object({
    artifactId: z.uuid(),
    outcome: z.enum(['accepted', 'rejected']),
    /** ANAF's confirmation or error message, kept as evidence. */
    evidenceId: z.uuid(),
    detail: z.string().trim().max(4000).optional(),
  })
  .strict();
export const reopenInput = z
  .object({ artifactId: z.uuid(), reason: z.string().trim().min(10).max(1000) })
  .strict();
export const artifactView = z.object({
  id: z.string(),
  kind: z.string(),
  period: z.string(),
  format: z.string(),
  state: z.string(),
  evidenceId: z.string(),
  /** Null to a caller who may not read the return's classes: it would tell what its XML says. */
  xmlHash: z.string().nullable(),
  supersedesId: z.string().nullable(),
  steps: z.array(
    z.object({
      state: z.string(),
      actor: z.string().nullable(),
      detail: z.string().nullable(),
      evidenceId: z.string().nullable(),
      at: z.string(),
    }),
  ),
});

async function latestStep(tx: Transaction, companyId: string, artifactId: string) {
  const [row] = await tx
    .select()
    .from(artifactEvents)
    .where(and(eq(artifactEvents.companyId, companyId), eq(artifactEvents.artifactId, artifactId)))
    .orderBy(desc(artifactEvents.seq))
    .limit(1);
  return row;
}

async function appendStep(
  tx: Transaction,
  actor: Actor,
  artifactId: string,
  step: { state: State; actor?: string; detail?: string; evidenceId?: string },
) {
  const last = await latestStep(tx, actor.companyId, artifactId);
  await tx.insert(artifactEvents).values({
    companyId: actor.companyId,
    artifactId,
    seq: (last?.seq ?? 0) + 1,
    state: step.state,
    actor: step.actor ?? null,
    detail: step.detail ?? null,
    evidenceId: step.evidenceId ?? null,
    createdBy: actor.actorId,
  });
  await appendAudit(tx, {
    companyId: actor.companyId,
    actorId: actor.actorId,
    ...(actor.agentId ? { agentId: actor.agentId } : {}),
    action: `declarations.${step.state}`,
    body: { artifactId, ...step },
  });
}

/**
 * Tax returns from the books. Each is prepared in ANAF's format for its period, checked by
 * ANAF's own validator, authorized by a person on its exact XML (which locks the tax period),
 * and exported as the PDF the company signs and files.
 */
export class Declarations {
  private readonly kinds = new Map<string, DeclarationKind>();

  constructor(
    private readonly commands: Commands,
    private readonly objects: ObjectStore,
    private readonly validator?: DeclarationValidator,
    /** Each return's FORMAT_GAP, from the registry of layouts and the returns' formats, which
     * `add` gives it. */
    private readonly gaps: FormatGaps = new FormatGaps(),
  ) {}

  add(...kinds: DeclarationKind[]) {
    for (const kind of kinds) this.kinds.set(kind.kind, kind);
    this.gaps.add(...kinds);
  }

  private kind(kind: string) {
    const found = this.kinds.get(kind);
    requireCondition(found, 'DECLARATION_KIND', `Declarația ${kind} nu este disponibilă.`, 404);
    return found;
  }

  /** A return's format for a period, as `prepare` would write it; null for a kind the engine
   * does not prepare, a period not in the kind's notation, or a FORMAT_GAP. */
  formatOf(kind: string, period: string): string | null {
    return this.gaps.formatOf(kind, period);
  }

  /** Why a return cannot be written for a period, or filed as `written` (`FormatGaps.gap`). */
  formatGap(kind: string, period: string, written?: string): string | null {
    return this.gaps.gap(kind, period, written);
  }

  /** Refuses a prepared return whose format is no longer the one verified for its period. */
  private requireVerifiedFormat(row: { kind: string; period: string; format: string }) {
    const gap = this.formatGap(row.kind, row.period, row.format);
    requireCondition(!gap, 'FORMAT_GAP', gap ?? '');
  }

  /** The validator that runs a kind: with ANAF's two kits, the SAF-T kit for D406 and the
   * general kit for the others. */
  private validatorFor(kind: string) {
    return this.validator?.for ? this.validator.for(kind) : this.validator;
  }

  private installedValidator(kind: string) {
    const validator = this.validatorFor(kind);
    requireCondition(
      validator,
      'VALIDATOR_UNAVAILABLE',
      `Validatorul ANAF pentru ${kind} nu este instalat.`,
      503,
    );
    return validator;
  }

  /** Prepares a return; when ANAF's validator is installed, validates it at once. A period
   * before the books or without a verified layout is refused before the options are read: no
   * option makes it writable. */
  async prepare(actor: Actor, key: string, input: z.infer<typeof prepareInput>) {
    const kind = this.kind(input.kind);
    const period = kind.period.parse(input.period);
    const prepared = await this.commands.run(
      actor,
      key,
      'declarations.prepare',
      input,
      'write',
      async (tx, access) => {
        const [firstYear] = await tx
          .select({ from: fiscalYears.from })
          .from(fiscalYears)
          .where(and(eq(fiscalYears.companyId, actor.companyId), eq(fiscalYears.kind, 'financial')))
          .orderBy(asc(fiscalYears.from))
          .limit(1);
        const calendarPeriod = period.replace(/-C$/, '');
        const end =
          calendarPeriod.length === 4 ? `${calendarPeriod}-12-31` : vatPeriodEnd(calendarPeriod);
        requireCondition(
          !firstYear || end >= firstYear.from,
          'DECLARATION_BEFORE_BOOKS',
          `Perioada ${period} precedă primul exercițiu financiar, deschis la ${firstYear?.from}.`,
        );
        const format = kind.format(period);
        requireCondition(format, 'FORMAT_GAP', this.gaps.gap(kind.kind, period) ?? '');
        const options = kind.options ? kind.options.parse(input.options) : {};
        if (input.supersedesId) {
          const [original] = await tx
            .select()
            .from(artifacts)
            .where(
              and(eq(artifacts.companyId, actor.companyId), eq(artifacts.id, input.supersedesId)),
            );
          requireCondition(
            original?.kind === kind.kind && original.period === period,
            'RECTIFICATION',
            'O declarație rectificativă înlocuiește o declarație de același tip și pentru aceeași perioadă.',
          );
          const filed = await kind.filedOnce?.(tx, actor.companyId, period);
          requireCondition(!filed, filed?.code ?? '', filed?.message ?? '');
          const state = (await latestStep(tx, actor.companyId, original.id))?.state;
          requireCondition(
            [
              'prepared',
              'validation_failed',
              'validated_official',
              'authorized',
              'exported_for_signing',
              'signed_imported',
              'accepted',
              'rejected',
            ].includes(state ?? ''),
            'RECTIFICATION',
            'Declarația inițială a fost depusă și așteaptă răspunsul ANAF; înregistrați-l întâi.',
          );
        }
        const result = await kind.prepare(tx, actor.companyId, period, options);
        // A problem about a medical certificate names it and may quote its codes: a caller who
        // may not read health data learns only that sick leave stops the return.
        const disclosable = await this.commands.disclosable(tx, actor, access.role);
        const health = disclosable(['health']);
        const personal = disclosable(['personal']);
        const withheld = result.problems.some((problem) => problem.personal) && !personal;
        const problems = [
          ...result.problems
            .filter((problem) => !problem.personal || personal)
            .map(({ personal: _, ...problem }) =>
              problem.health && !health
                ? { code: problem.code, message: healthProblem, health: true as const }
                : personal
                  ? problem
                  : { ...problem, message: maskCnpText(problem.message, true) },
            ),
          ...(withheld ? [{ code: 'PERSONAL_DATA', message: personalProblem }] : []),
        ];
        requireCondition(
          !problems.length,
          problems[0]?.code ?? 'DECLARATION',
          problems[0]?.message ?? '',
          422,
          { problems },
        );
        const bytes = Buffer.from(result.xml, 'utf8');
        const hash = sha256(bytes);
        const [stored] = await tx
          .select({ id: evidence.id })
          .from(evidence)
          .where(and(eq(evidence.companyId, actor.companyId), eq(evidence.hash, hash)));
        const evidenceId = stored?.id ?? this.commands.ids();
        if (!stored) {
          await this.objects.put(actor.companyId, bytes, 64 * 1024 * 1024);
          await tx.insert(evidence).values({
            id: evidenceId,
            companyId: actor.companyId,
            hash,
            filename: `${kind.kind}-${period}.xml`,
            mediaType: 'application/xml',
            size: bytes.length,
            createdBy: actor.actorId,
            engineAt: this.commands.clock(),
          });
        }
        const id = this.commands.ids();
        await tx.insert(artifacts).values({
          id,
          companyId: actor.companyId,
          kind: kind.kind,
          period,
          tax: kind.tax,
          format,
          inputHash: hashOf(result.inputs),
          evidenceId,
          xmlHash: hash,
          supersedesId: input.supersedesId ?? null,
          createdBy: actor.actorId,
        });
        await appendStep(tx, actor, id, {
          state: 'prepared',
          detail: JSON.stringify(result.summary),
        });
        if (input.supersedesId)
          await appendStep(tx, actor, input.supersedesId, {
            state: 'superseded',
            detail: `Înlocuită de ${id}.`,
          });
        return { artifactId: id };
      },
    );
    if (this.validatorFor(kind.kind) && kind.officialValidation?.(period) !== false)
      await this.validate(actor, { artifactId: prepared.artifactId });
    return this.view(actor, prepared.artifactId);
  }

  /** Runs ANAF's validator on a prepared return's exact XML. */
  async validate(actor: Actor, input: z.infer<typeof artifactInput>) {
    const target = await this.commands.db.read(async (tx) => {
      await this.commands.authorize(tx, actor, 'write', 'declarations.validate');
      const [row] = await tx
        .select()
        .from(artifacts)
        .where(and(eq(artifacts.companyId, actor.companyId), eq(artifacts.id, input.artifactId)));
      requireCondition(row, 'NOT_FOUND', 'Declarația nu există.', 404);
      return row;
    });
    this.requireVerifiedFormat(target);
    requireCondition(
      this.kind(target.kind).officialValidation?.(target.period) !== false,
      'NO_OFFICIAL_VALIDATOR',
      `ANAF nu publică un validator pentru declarația ${target.kind} pe ${target.period}: ea se depune prin formularul ANAF, după controalele structurii.`,
      422,
    );
    requireCondition(
      this.validator,
      'VALIDATOR_UNAVAILABLE',
      'Validatorul ANAF nu este instalat.',
      503,
    );
    const validator = this.installedValidator(target.kind);
    const result = await validator.validate(
      target.kind,
      await this.objects.get(actor.companyId, target.xmlHash),
    );
    await this.commands.db.write(async (tx) => {
      await this.commands.authorize(tx, actor, 'write', 'declarations.validate');
      if ((await latestStep(tx, actor.companyId, target.id))?.state !== 'prepared') return;
      await appendStep(tx, actor, target.id, {
        state: result.ok ? 'validated_official' : 'validation_failed',
        actor: validator.id,
        ...(result.ok ? {} : { detail: result.messages.join('\n').slice(0, 8000) }),
      });
    });
    return this.view(actor, target.id);
  }

  /** The PDF ANAF's tool produces from the authorized XML, to be signed and filed. */
  async exportPdf(actor: Actor, input: z.infer<typeof artifactInput>) {
    requireCondition(
      this.validator,
      'VALIDATOR_UNAVAILABLE',
      'Validatorul ANAF nu este instalat.',
      503,
    );
    const target = await this.commands.db.read(async (tx) => {
      await this.commands.authorize(tx, actor, 'write', 'declarations.pdf');
      const [row] = await tx
        .select()
        .from(artifacts)
        .where(and(eq(artifacts.companyId, actor.companyId), eq(artifacts.id, input.artifactId)));
      requireCondition(row, 'NOT_FOUND', 'Declarația nu există.', 404);
      // Before the authorization: a return in a format no longer verified for its period is
      // refused for that, whatever its state.
      this.requireVerifiedFormat(row);
      const step = await latestStep(tx, actor.companyId, row.id);
      requireCondition(
        step?.state === 'authorized' || step?.state === 'exported_for_signing',
        'NOT_AUTHORIZED',
        'Se exportă pentru semnare numai o declarație autorizată.',
      );
      return row;
    });
    const validator = this.installedValidator(target.kind);
    const result = await validator.pdf(
      target.kind,
      await this.objects.get(actor.companyId, target.xmlHash),
    );
    requireCondition(
      result.ok && result.pdf,
      'PDF',
      // An error may be logged: ANAF's tool may quote a record, CNP included.
      maskCnpText(result.messages.join('\n'), true) || 'PDF-ul nu a putut fi produs.',
    );
    const bytes = result.pdf;
    await this.commands.db.write(async (tx) => {
      await this.commands.authorize(tx, actor, 'write', 'declarations.pdf');
      const hash = sha256(bytes);
      const [stored] = await tx
        .select({ id: evidence.id })
        .from(evidence)
        .where(and(eq(evidence.companyId, actor.companyId), eq(evidence.hash, hash)));
      const evidenceId = stored?.id ?? this.commands.ids();
      if (!stored) {
        await this.objects.put(actor.companyId, bytes, 64 * 1024 * 1024);
        await tx.insert(evidence).values({
          id: evidenceId,
          companyId: actor.companyId,
          hash,
          filename: `${target.kind}-${target.period}.pdf`,
          mediaType: 'application/pdf',
          size: bytes.length,
          createdBy: actor.actorId,
          engineAt: this.commands.clock(),
        });
      }
      if ((await latestStep(tx, actor.companyId, target.id))?.state === 'authorized')
        await appendStep(tx, actor, target.id, {
          state: 'exported_for_signing',
          actor: validator.id,
          evidenceId,
        });
    });
    return this.view(actor, target.id);
  }

  /**
   * Authorizing a return is a reviewed action on its exact XML and on a fresh hash of what it
   * was computed from: if the books changed since preparation, the preview shows it stale and
   * execution refuses. Execution locks the tax period for what the return declares.
   */
  authorizeHandler(): ActionHandler<z.infer<typeof artifactInput>> {
    return {
      operation: 'declarations.authorize',
      permission: 'review',
      input: artifactInput,
      preview: async (tx, companyId, { artifactId }) => {
        const [row] = await tx
          .select()
          .from(artifacts)
          .where(and(eq(artifacts.companyId, companyId), eq(artifacts.id, artifactId)));
        requireCondition(row, 'NOT_FOUND', 'Declarația nu există.', 404);
        const step = await latestStep(tx, companyId, row.id);
        const kind = this.kind(row.kind);
        const [prepared] = await tx
          .select({ detail: artifactEvents.detail })
          .from(artifactEvents)
          .where(
            and(
              eq(artifactEvents.companyId, companyId),
              eq(artifactEvents.artifactId, row.id),
              eq(artifactEvents.state, 'prepared'),
            ),
          )
          .limit(1);
        const summary = prepared?.detail ? (JSON.parse(prepared.detail) as JsonValue) : null;
        const inputs = await kind.inputs(tx, companyId, row.period, summary);
        const current = hashOf(inputs);
        const reason = current === row.inputHash ? null : kind.changed?.(inputs, summary);
        const stale = [
          ...(reason ? [`${reason.message}; pregătiți declarația din nou.`] : []),
          ...(hashOf(reason?.without ?? inputs) === row.inputHash
            ? []
            : ['Registrele s-au schimbat de la pregătire; pregătiți declarația din nou.']),
        ];
        const required = kind.authorization
          ? await kind.authorization(tx, companyId, { period: row.period, summary })
          : [];
        // What `prepare` found that stops nothing, but whoever authorizes should know.
        const found = (summary as { notices?: JsonValue[] } | null)?.notices ?? [];
        // Prepared beside the filed one, without naming it as replaced.
        const filed = await kind.filedOnce?.(tx, companyId, row.period);
        const formatGap = this.formatGap(row.kind, row.period, row.format);
        const findings = [
          ...(formatGap ? [{ code: 'FORMAT_GAP', message: formatGap }] : []),
          ...(step?.state === 'validated_official'
            ? []
            : [{ code: 'NOT_VALIDATED', message: 'Declarația nu a trecut validarea ANAF.' }]),
          ...(stale.length ? [{ code: 'STALE', message: stale.join(' ') }] : []),
          ...(filed ? [filed] : []),
          ...required,
        ];
        // What a person should know before authorizing, which stops nothing.
        const unstated = kind.notices
          ? await kind.notices(tx, companyId, { period: row.period, summary })
          : [];
        const notices = [...found, ...(unstated as unknown as JsonValue[])];
        return {
          blocking: findings.length > 0,
          preview: {
            artifactId,
            kind: row.kind,
            period: row.period,
            xmlHash: row.xmlHash,
            inputHash: current,
            findings,
            ...(notices.length ? { notices } : {}),
          },
        };
      },
      execute: async (tx, actor, { artifactId }) => {
        const [row] = await tx
          .select()
          .from(artifacts)
          .where(and(eq(artifacts.companyId, actor.companyId), eq(artifacts.id, artifactId)));
        await appendStep(tx, actor, artifactId, { state: 'authorized' });
        const tax = row!.tax;
        if (tax) {
          const { period, kind } = row!;
          const lock = await taxPeriodLock(tx, actor.companyId, { tax, period, kind });
          requireCondition(!lock.locked, 'TAX_PERIOD_LOCKED', lockedByReturnMessage);
          await tx.insert(taxPeriodEvents).values({
            companyId: actor.companyId,
            tax,
            period,
            seq: lock.next,
            kind: 'lock',
            reference: artifactId,
            createdBy: actor.actorId,
          });
        }
        return { artifactId, locked: tax ? `${tax} ${row!.period}` : null };
      },
    };
  }

  /**
   * Forms whose official ANAF PDF tool attaches supporting files alongside the return XML.
   * Any form not listed here takes the strict rule (only the authorized XML may be attached).
   */
  private static readonly allowedExtraAttachments: Record<
    string,
    { extensions: readonly string[] }
  > = {
    // ANAF's tool may attach a compressed archive of accompanying documents alongside the XML.
    S1005: { extensions: ['.zip'] },
    // ANAF's tool attaches a compressed archive of accompanying documents alongside the XML.
    S1003: { extensions: ['.zip'] },
  };

  /**
   * The PDF the company signed: it must carry, as an attachment, one file byte-equal to the
   * authorized XML, and a signature. Extra attachments are refused unless the form is listed in
   * `allowedExtraAttachments`, in which case their names and SHA-256 hashes are recorded. The
   * signature itself is verified by ANAF on filing.
   */
  async importSigned(actor: Actor, key: string, input: z.infer<typeof signedInput>) {
    commandKey(key);
    const storedKey = actor.agentId ? `agent/${actor.agentId}/${key}` : key;
    const pre = await this.commands.read(actor, 'declarations.importSigned', async (tx) => {
      const [previous] = await tx
        .select({ key: commands.key })
        .from(commands)
        .where(
          and(
            eq(commands.companyId, actor.companyId),
            eq(commands.actorId, actor.actorId),
            eq(commands.key, storedKey),
          ),
        );
      if (previous) return { replay: true as const };
      const row = await this.artifact(tx, actor.companyId, input.artifactId);
      requireCondition(
        (await latestStep(tx, actor.companyId, row.id))?.state === 'exported_for_signing',
        'NOT_EXPORTED',
        'Se importă semnat doar PDF-ul exportat pentru semnare.',
      );
      const [file] = await tx
        .select()
        .from(evidence)
        .where(and(eq(evidence.companyId, actor.companyId), eq(evidence.id, input.evidenceId)));
      requireCondition(file, 'EVIDENCE', 'Documentul justificativ nu este disponibil.', 404);
      return { replay: false as const, fileId: file.id, fileHash: file.hash, xmlHash: row.xmlHash };
    });

    let attachmentResult: PdfAttachments | undefined;
    let authorizedXml: Uint8Array | undefined;
    let hasSignature = false;
    if (!pre.replay) {
      const bytes = await this.objects.get(actor.companyId, pre.fileHash);
      authorizedXml = await this.objects.get(actor.companyId, pre.xmlHash);
      attachmentResult = await pdfAttachments(bytes);
      hasSignature = pdfHasSignature(bytes);
    }

    return this.commands.run(
      actor,
      key,
      'declarations.importSigned',
      input,
      'write',
      async (tx, access) => {
        const row = await this.artifact(tx, actor.companyId, input.artifactId);
        requireCondition(
          (await latestStep(tx, actor.companyId, row.id))?.state === 'exported_for_signing',
          'NOT_EXPORTED',
          'Se importă semnat doar PDF-ul exportat pentru semnare.',
        );
        const [file] = await tx
          .select()
          .from(evidence)
          .where(and(eq(evidence.companyId, actor.companyId), eq(evidence.id, input.evidenceId)));
        requireCondition(file, 'EVIDENCE', 'Documentul justificativ nu este disponibil.', 404);
        requireCondition(
          !pre.replay &&
            file.id === pre.fileId &&
            file.hash === pre.fileHash &&
            row.xmlHash === pre.xmlHash &&
            attachmentResult !== undefined &&
            authorizedXml !== undefined,
          'CONFLICT',
          'Documentul justificativ s-a schimbat în timpul verificării; reîncercați.',
          409,
        );
        if (!attachmentResult.ok) {
          requireCondition(
            false,
            attachmentResult.reason === 'ambiguous'
              ? 'SIGNED_PDF_AMBIGUOUS'
              : 'SIGNED_PDF_UNREADABLE',
            attachmentResult.reason === 'ambiguous'
              ? 'Atașamentele PDF-ului semnat sunt ambigue și nu pot fi verificate sigur.'
              : attachmentResult.reason === 'encrypted'
                ? 'PDF-ul semnat este criptat și nu poate fi citit.'
                : attachmentResult.reason === 'too_large'
                  ? 'PDF-ul semnat depășește limitele de citire.'
                  : 'Atașamentele PDF-ului semnat nu au putut fi citite.',
          );
        }
        // A file reached from both the EmbeddedFiles tree and a page annotation with the same
        // name and bytes is the same attachment, not an extra one.
        const inNameTree = attachmentResult.attachments.filter(
          (attachment) => attachment.location.kind === 'document',
        );
        const attachments = attachmentResult.attachments.filter(
          (attachment) =>
            attachment.location.kind === 'document' ||
            !inNameTree.some(
              (docItem) =>
                docItem.name === attachment.name &&
                Buffer.from(docItem.bytes).equals(Buffer.from(attachment.bytes)),
            ),
        );
        const expected = Buffer.from(authorizedXml);
        const matching = attachments.filter((attachment) =>
          Buffer.from(attachment.bytes).equals(expected),
        );
        requireCondition(
          matching.length > 0,
          'SIGNED_MISMATCH',
          'PDF-ul semnat nu conține exact XML-ul autorizat al declarației.',
        );
        const extras = [
          ...matching.slice(1),
          ...attachments.filter((attachment) => !Buffer.from(attachment.bytes).equals(expected)),
        ];
        const allowed = Declarations.allowedExtraAttachments[row.kind];
        const unexpected = allowed
          ? extras.filter(
              (extra) =>
                !allowed.extensions.some((ext) => extra.name.toLowerCase().endsWith(ext)) ||
                !hasArchiveSignature(extra.bytes),
            )
          : extras;
        const personal = (await this.commands.disclosable(tx, actor, access.role))(['personal']);
        requireCondition(
          unexpected.length === 0,
          'SIGNED_EXTRA_ATTACHMENT',
          `PDF-ul semnat conține ${unexpectedCountLabel(unexpected.length)}: ${unexpected.map((item) => shownFilename(item.name, personal)).join(', ')}.`,
        );
        requireCondition(hasSignature, 'NOT_SIGNED', 'PDF-ul nu poartă o semnătură.');
        const extraDetail = extras
          .map((attachment) => `${attachment.name} (sha256:${sha256(attachment.bytes)})`)
          .join(', ');
        await appendStep(tx, actor, row.id, {
          state: 'signed_imported',
          evidenceId: file.id,
          detail:
            extras.length > 0
              ? `XML-ul autorizat este atașat împreună cu ${extras.length === 1 ? 'atașamentul admis' : 'atașamentele admise'}: ${extraDetail}; semnătura se verifică de ANAF la depunere.`
              : 'XML-ul autorizat este atașat; semnătura se verifică de ANAF la depunere.',
        });
        return { artifactId: row.id };
      },
    );
  }

  /** The filing, recorded from ANAF's receipt (recipisă). */
  recordSubmission(actor: Actor, key: string, input: z.infer<typeof submissionInput>) {
    return this.commands.run(
      actor,
      key,
      'declarations.recordSubmission',
      input,
      'write',
      async (tx) => {
        const row = await this.artifact(tx, actor.companyId, input.artifactId);
        requireCondition(
          (await latestStep(tx, actor.companyId, row.id))?.state === 'signed_imported',
          'NOT_SIGNED',
          'Se depune doar declarația semnată și importată.',
        );
        await appendStep(tx, actor, row.id, {
          state: 'submitted',
          actor: input.registrationNumber,
          detail: `Depusă la ${input.submittedOn}.`,
          ...(input.receiptEvidenceId ? { evidenceId: input.receiptEvidenceId } : {}),
        });
        return { artifactId: row.id };
      },
    );
  }

  /** ANAF's answer to a filed return. */
  recordOutcome(actor: Actor, key: string, input: z.infer<typeof outcomeInput>) {
    return this.commands.run(
      actor,
      key,
      'declarations.recordOutcome',
      input,
      'write',
      async (tx) => {
        const row = await this.artifact(tx, actor.companyId, input.artifactId);
        requireCondition(
          (await latestStep(tx, actor.companyId, row.id))?.state === 'submitted',
          'NOT_SUBMITTED',
          'Răspunsul ANAF se înregistrează pentru o declarație depusă.',
        );
        await appendStep(tx, actor, row.id, {
          state: input.outcome,
          evidenceId: input.evidenceId,
          ...(input.detail ? { detail: input.detail } : {}),
        });
        return { artifactId: row.id };
      },
    );
  }

  /**
   * Reopening a filed tax period for correction is a reviewed action in the name of the return
   * that locked it; its rectification is then prepared with `supersedesId`, authorized and filed.
   * The period of a return filed only once (`filedOnce`) stays locked once ANAF holds it.
   */
  reopenHandler(): ActionHandler<z.infer<typeof reopenInput>> {
    return {
      operation: 'declarations.reopen',
      permission: 'review',
      input: reopenInput,
      preview: async (tx, companyId, { artifactId, reason }) => {
        const row = await this.artifact(tx, companyId, artifactId);
        const { tax, period, kind } = row;
        const lock = tax ? await taxPeriodLock(tx, companyId, { tax, period, kind }) : null;
        // What is posted in the reopened period would reach no return: none follows the filed one.
        const filed = await this.kinds.get(row.kind)?.filedOnce?.(tx, companyId, row.period);
        const findings = [
          ...(lock?.locked
            ? []
            : [{ code: 'NOT_LOCKED', message: 'Perioada fiscală a declarației nu este blocată.' }]),
          ...(filed ? [filed] : []),
        ];
        return {
          blocking: findings.length > 0,
          preview: {
            artifactId,
            tax: row.tax,
            period: row.period,
            reason,
            findings,
          },
        };
      },
      execute: async (tx, actor, { artifactId }) => {
        const row = await this.artifact(tx, actor.companyId, artifactId);
        const { period, kind } = row;
        const lock = await taxPeriodLock(tx, actor.companyId, { tax: row.tax!, period, kind });
        await tx.insert(taxPeriodEvents).values({
          companyId: actor.companyId,
          tax: row.tax!,
          period: row.period,
          seq: lock.next,
          kind: 'unlock',
          reference: artifactId,
          createdBy: actor.actorId,
        });
        return { artifactId, unlocked: `${row.tax} ${row.period}` };
      },
    };
  }

  private async artifact(tx: Transaction, companyId: string, artifactId: string) {
    const [row] = await tx
      .select()
      .from(artifacts)
      .where(and(eq(artifacts.companyId, companyId), eq(artifacts.id, artifactId)));
    requireCondition(row, 'NOT_FOUND', 'Declarația nu există.', 404);
    return row;
  }

  view(actor: Actor, artifactId: string) {
    return this.commands.read(actor, 'declarations.list', async (tx, access) => {
      const [row] = await tx
        .select()
        .from(artifacts)
        .where(and(eq(artifacts.companyId, actor.companyId), eq(artifacts.id, artifactId)));
      requireCondition(row, 'NOT_FOUND', 'Declarația nu există.', 404);
      const disclosable = await this.commands.disclosable(tx, actor, access.role);
      return this.describe(tx, row, disclosable);
    });
  }

  list(actor: Actor) {
    return this.commands.read(actor, 'declarations.list', async (tx, access) => {
      const rows = await tx
        .select()
        .from(artifacts)
        .where(eq(artifacts.companyId, actor.companyId))
        .orderBy(asc(artifacts.kind), asc(artifacts.period), asc(artifacts.createdAt));
      const disclosable = await this.commands.disclosable(tx, actor, access.role);
      return Promise.all(rows.map((row) => this.describe(tx, row, disclosable)));
    });
  }

  /**
   * A return with its steps, as a caller reads it. For a caller who may not read the return's
   * classes, or personal data whatever the return, the steps' details carry no CNP (ANAF's
   * validator may quote the records it refuses, an attachment's name may hold one);
   * and for a return that holds health data (D112), a caller who may not read it reads no detail
   * from outside the engine (the validator's messages, ANAF's answer), which may quote a
   * diagnosis code: only that it is withheld.
   */
  private async describe(
    tx: Transaction,
    row: typeof artifacts.$inferSelect,
    disclosable: (classes: readonly DataClass[]) => boolean,
  ) {
    const classes = declarationClasses(row.kind);
    const mask = !disclosable(classes);
    const cnps = disclosable(['personal']);
    const withheld = classes.includes('health') && !disclosable(['health']);
    const steps = await tx
      .select()
      .from(artifactEvents)
      .where(
        and(eq(artifactEvents.companyId, row.companyId), eq(artifactEvents.artifactId, row.id)),
      )
      .orderBy(asc(artifactEvents.seq));
    const quotesPerson =
      mask &&
      row.kind === 'D212' &&
      d212CountsPersonal(steps.find((step) => step.state === 'prepared')?.detail);
    return {
      id: row.id,
      kind: row.kind,
      period: row.period,
      format: row.format,
      state: steps.at(-1)!.state,
      evidenceId: row.evidenceId,
      xmlHash: mask ? null : row.xmlHash,
      supersedesId: row.supersedesId,
      steps: steps.map((step) => ({
        state: step.state,
        actor: step.actor,
        detail:
          withheld && step.detail && outsideDetails.includes(step.state)
            ? healthDetail
            : quotesPerson && step.detail && outsideDetails.includes(step.state)
              ? personalDetail
              : withheld && step.detail && step.state === 'prepared' && row.kind === 'D112'
                ? maskCnpText(summaryWithoutHealth(step.detail), true)
                : (mask || !cnps) && step.detail
                  ? row.kind === 'D212' && step.state === 'prepared'
                    ? d212WithoutPersonal(step.detail)
                    : // The attachments' hashes stand in this step: only what reads as a CNP is masked.
                      maskCnpText(step.detail, step.state !== 'signed_imported')
                  : step.detail,
        evidenceId: step.evidenceId,
        at: step.createdAt,
      })),
    };
  }
}

/** ZIP (`PK\x03\x04` or empty `PK\x05\x06`) or RAR (`Rar!\x1A\x07`) archive header. */
function hasArchiveSignature(bytes: Uint8Array) {
  const head = Buffer.from(bytes.subarray(0, 8)).toString('latin1');
  return /^(?:PK\x03\x04|PK\x05\x06|Rar!\x1a\x07)/.test(head);
}

/** Romanian numeral agreement (`de` from 20 upwards mod 100, and for 0). */
function unexpectedCountLabel(count: number) {
  if (count === 1) return '1 atașament suplimentar nepermis';
  const de = count % 100 === 0 || count % 100 >= 20 ? ' de' : '';
  return `${count}${de} atașamente suplimentare nepermise`;
}
