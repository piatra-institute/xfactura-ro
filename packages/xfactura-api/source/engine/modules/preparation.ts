import { and, asc, desc, eq, inArray, notExists, sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  accountWarnings,
  byAge,
  counterpartyIban,
  matchMovement,
  matchParts,
  namedTogether,
  otherPayee,
  partLines,
  partnersOf,
  precedentKey,
  type BankLine,
  type BankPart,
  type Booking,
  type KnownDocument,
  type KnownParty,
  type Match,
  type MatchContext,
  type MatchReason,
  type OpenPosition,
} from 'xfactura-core/bank/match';
import { isValidIban } from 'xfactura-core/ro/identifiers';
import { entryText } from 'xfactura-core/bank/mt940-information';
import {
  close,
  comparable,
  describedAlike,
  describedSame,
  precedentsOf,
  type BookedMovement,
} from 'xfactura-core/bank/precedents';
import { says, wordsIn } from 'xfactura-core/bank/text';
import { DomainError } from 'xfactura-core/errors';
import { canonical, derivedId, hashOf } from 'xfactura-core/hash';
import { profileAt, vatPeriodOf, type Loaded, type ReadSetEntry } from 'xfactura-core/kernel';
import { formatMoney, parseMoney } from 'xfactura-core/money';
import { questionOf } from 'xfactura-core/questions/kinds';
import { addWorkingDays } from 'xfactura-core/ro/calendar';
import { booksSystemOf, singleEntryExcluded } from 'xfactura-core/ro/entity';
import {
  obligationOf,
  taxTypeLabels,
  type ObligationCatalogue,
  type TaxAccounts,
} from 'xfactura-core/ro/taxaccount';
import { customsDocumentKind } from 'xfactura-core/ro/trade';
import { recognitionInput } from 'xfactura-core/ro/treatments/invoices';
import { RuleGapError, type RuleContext } from 'xfactura-core/rules';
import {
  applyTemplate,
  effectFingerprint,
  mappedVehicles,
  templateScope,
  type TemplateDefinition,
  type TemplateTreatment,
} from 'xfactura-core/templates';
import {
  addDays,
  addMonths,
  bucharestDate,
  monthEnd,
  type LocalDate,
  type Month,
} from 'xfactura-core/time';
import type { ObjectStore } from '../adapters/object-store';
import type { Database, Transaction } from '../db/database';
import {
  bankMovements,
  documentLinks,
  documents,
  evidence,
  jobs,
  ledgerAccounts,
  parties,
  payrollRunEvents,
  payrollRuns,
  proposals as proposalRows,
  proposalChecks,
  proposalVersions,
  questionAnswers,
  questions as questionRows,
  questionWithdrawals,
  schedules,
  spvSyncWindows,
  treasuryAccounts,
} from '../db/schema';
import { pausedScopes, type Paused } from '../kernel/automation';
import { appendAudit, type Actor, type Commands } from '../kernel/commands';
import type { AuditEvent } from '../kernel/events';
import { Jobs, type Consumer, type JobHandler, type Lease } from '../kernel/jobs';
import { entryStands, holdsSubject } from '../kernel/ledger';
import { movementDetails } from '../kernel/movement-details';
import { closedMonths } from '../kernel/periods';
import { maskCnpText } from '../kernel/personal';
import { SYSTEM_PRINCIPAL } from '../kernel/principals';
import { mayChangeBooks } from '../kernel/projectors';
import type { Basis, BasisInput, Proposals } from '../kernel/proposals';
import { employeeNames, namesEmployee } from '../kernel/salaries';
import { loadState } from '../kernel/state';
import { lastWaits } from '../kernel/waits';
import type { Work, WorkItem } from '../kernel/work';
import { keepStatement } from './company';
import type { Questions } from './questions';
import { bucharestMidnight, covered } from './spv';
import type { Templates } from './templates';

/*
 * Preparation: what the two inputs, the SPV's documents and the bank's movements, lead to by
 * themselves. The engine proposes, in its own name and through the ordinary proposals, what one
 * sound explanation supports, and asks a person where there are several or only a weak sign; it
 * never approves, posts or answers. A document's account comes from a person's answer about it,
 * else from an approved template, else from the partner's last two posted invoices of its kind when
 * they agree and the new one is like them, else from the answer about the partner's last one when
 * this is the same but for its month, else it is asked. A movement is matched by
 * `matchMovement` (core bank/match). Once a month has ended, its documents are booked and the term
 * for transmitting them has passed, its VAT settlement and micro tax follow; its depreciation and
 * deferrals need no such term. In the single-entry books of a PFA, II or IF only the VAT settlement
 * is left of these, and payments to the State Treasury are a person's. Each proposal keeps why it was made (its basis's `reasons`).
 *
 * Running it again changes nothing: a held subject is left alone, a proposal somebody withdrew (or
 * whose posting was reversed) is not made again unless it would book something else or a person
 * answered since, and a question somebody withdrew is not asked again. A pause of the company's
 * automation stops it.
 *
 * A question is read by everyone in the company, so it never quotes a movement or names whoever is
 * paid by the company as an employee: it refers to the movement, which each reader sees as their
 * access allows (`bank.movements`).
 */

const systemActor = (companyId: string): Actor => ({ actorId: SYSTEM_PRINCIPAL, companyId });
/** The most proposals and questions one run makes; the next continues. */
const runBudget = 100;
/** How far back month-end work is looked for. */
const monthsBack = 24;

export const preparationInput = z.object({}).strict();
const left = z.object({
  /** `document:<id>`, `movement:<id>`, or a month-end subject (`vat.settle:2026-01:1`). */
  subject: z.string(),
  reasons: z.array(z.string()),
});
export const preparationView = z.object({
  /** The company's automation is paused: nothing was looked at. */
  paused: z.boolean(),
  proposed: z.array(left.extend({ proposalId: z.string(), treatment: z.string() })),
  /** Its own proposals made again on the books as they changed. */
  revised: z.array(z.string()),
  asked: z.array(left.extend({ questionId: z.string() })),
  /** Explained once something else happens: a document booked, a month's documents, the SPV. */
  waiting: z.array(left),
  /** Left to a person or an agent, with why. */
  left: z.array(left),
  /** False when the run's budget ended first: the engine continues in a job of its own. */
  complete: z.boolean(),
});
export type Prepared = z.infer<typeof preparationView>;

type Choice = { value: string; label: string };
type AccountRow = { code: string; name: string };
type Position = OpenPosition & { kind: string };

/** The accounts a first invoice of a partner is usually booked on, offered when the company keeps
 * them. Goods for stock are received by item, so they are a choice of their own. */
const purchaseAccounts = [
  '628', '611', '612', '613', '621', '622', '623', '624', '625', '626', '604', '6022', '6028',
  '605', '603', '214', '658',
]; // prettier-ignore
const saleAccounts = ['704', '707', '706', '705', '701', '703', '708'];
/** What an invoice of a fixed asset's value may be capitalized on. */
/** What an account is for in plain words, for a person who does not know the chart; any other is
 * offered under its own name. */
const plainNames: Record<string, string> = {
  '208': 'Programe informatice și alte imobilizări necorporale',
  '2131': 'Utilaje și echipamente',
  '2132': 'Aparate de măsură și control',
  '2133': 'Mijloace de transport',
  '214': 'Mobilier, calculatoare și aparatură de birou',
  '603': 'Obiecte de inventar',
  '604': 'Materiale consumate direct',
  '605': 'Energie și apă',
  '611': 'Întreținere și reparații',
  '612': 'Chirie',
  '613': 'Asigurări',
  '621': 'Colaboratori',
  '622': 'Comisioane și onorarii',
  '623': 'Protocol, reclamă și publicitate',
  '624': 'Transport',
  '625': 'Deplasări și cazare',
  '626': 'Telefon, internet și poștă',
  '627': 'Comisioane bancare',
  '628': 'Alte servicii',
  '666': 'Dobânzi plătite',
  '703': 'Produse reziduale vândute',
  '704': 'Servicii prestate',
  '705': 'Studii și cercetări',
  '706': 'Chirii și redevențe facturate',
  '707': 'Mărfuri vândute',
  '708': 'Alte activități',
  '766': 'Dobânzi primite',
  '6022': 'Combustibil',
  '6028': 'Alte materiale consumabile',
};
const accountLabel = (row: { code: string; name: string }) =>
  short(`${plainNames[row.code] ?? row.name} (${row.code})`, 200);
const romanianDate = (date: string) => date.split('-').reverse().join('.');
const assetAccounts = ['2131', '2132', '2133', '214', '208'];
const other: Choice = { value: 'other', label: 'Altceva, o înregistrez eu' };
/** The most options a `choice` takes. */
const maxOptions = 20;
/** The most waiting subjects a run records for the worklist. */
const maxRecorded = 1000;

/** Issues that say there is nothing to propose, or that nobody can resolve on the proposal. */
const nothing = new Set([
  'NOTHING_TO_SETTLE',
  'NOTHING_TO_DEPRECIATE',
  'NOTHING_TO_RELEASE',
  'ZERO_TAX',
]);
const silent = new Set([
  ...nothing,
  'PERIOD_CLOSED',
  'LATER_CLOSED',
  'FINANCIAL_YEAR',
  'TAX_PERIOD_LOCKED',
  'SINGLE_ENTRY_EXCLUDED',
  'DOCUMENT_IN_OPENING',
  'NOT_MICRO',
]);

/** What a text says against settling an open item, an approved template's included. */
const opposed = new Set<string>([
  'unknown_document',
  'reversal',
  'words_conflict',
  'other_period',
  'partner_conflict',
]);

const abs = (value: bigint) => (value < 0n ? -value : value);
const short = (text: string, max: number) =>
  text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;
const definitionOf = (row: { scope: string; mapping: string }): TemplateDefinition => ({
  scope: templateScope.parse(JSON.parse(row.scope)),
  mapping: JSON.parse(row.mapping),
});

/** What one run keeps in hand. */
interface Run {
  companyId: string;
  actor: Actor;
  today: LocalDate;
  /** The last closed month: nothing dated in it or before is prepared. */
  closed: string | null;
  loaded: Loaded;
  single: boolean;
  paused: Paused;
  result: Prepared;
  made: number;
  /** The run's questions that still stand, by `kind/id` of their subject. */
  standing: Set<string>;
  /** A payment to the state is proposed and not posted: the next is computed on what it leaves. */
  taxPending: boolean;
  renew(): Promise<void>;
}

export class Preparation {
  constructor(
    private readonly db: Database,
    private readonly commands: Commands,
    private readonly objects: ObjectStore,
    private readonly proposals: Proposals,
    private readonly templates: Templates,
    private readonly questions: Questions,
    private readonly work: Work,
  ) {}

  /** `books.prepare`: a member or an agent asks for a run now. */
  async request(actor: Actor, key: string, input: z.infer<typeof preparationInput>) {
    await this.commands.run(actor, key, 'books.prepare', input, 'write', () =>
      Promise.resolve({ requested: true }),
    );
    return this.run(actor.companyId);
  }

  /** The job a schedule queues (`Jobs.schedule`), for what the calendar alone makes due. */
  job(): JobHandler {
    return {
      kind: 'preparation',
      interrupted: 'Pregătirea propunerilor a fost întreruptă.',
      run: (job, lease) => this.run(job.companyId, lease),
    };
  }

  /** After whatever may have changed the books or what is known: documents read from the SPV, a
   * statement, a posting, an answer, a withdrawal, a resumed automation. */
  consumer(): Consumer {
    return {
      name: 'preparation',
      handle: async (companyId, events) => {
        try {
          await this.daily(companyId);
          if (events.some(triggers)) await this.run(companyId);
          return true;
        } catch (error) {
          // One company's failure neither stops the others' nor is retried at once: its next event
          // or the night's run tries again.
          console.error(
            `Preparation of ${companyId}: ${error instanceof Error ? error.message : 'failed'}`,
          );
          return true;
        }
      },
    };
  }

  /** A run every night, once per company: a month that ends makes work due with no event. */
  private daily(companyId: string) {
    return this.db.write(async (tx) => {
      const id = derivedId('books.prepare', companyId);
      const [known] = await tx
        .select({ id: schedules.id })
        .from(schedules)
        .where(and(eq(schedules.companyId, companyId), eq(schedules.id, id)));
      if (known) return;
      const now = this.commands.clock();
      await Jobs.schedule(tx, {
        id,
        companyId,
        actorId: SYSTEM_PRINCIPAL,
        kind: 'preparation',
        rule: { kind: 'interval', minutes: 24 * 60 },
        params: {},
        firstRunAt: bucharestMidnight(addDays(bucharestDate(now), 1)) + 3_600_000,
      });
    });
  }

  async run(companyId: string, lease?: Lease): Promise<Prepared> {
    const result: Prepared = {
      paused: false,
      proposed: [],
      revised: [],
      asked: [],
      waiting: [],
      left: [],
      complete: true,
    };
    const today = bucharestDate(this.commands.clock());
    const { paused, closed, loaded } = await this.db.read(async (tx) => ({
      paused: await pausedScopes(tx, companyId),
      closed: (await closedMonths(tx, companyId)).at(-1)?.month ?? null,
      loaded: (await loadState(tx, companyId, { profile: true })).loaded,
    }));
    if (paused.company) return { ...result, paused: true };
    const run: Run = {
      companyId,
      actor: systemActor(companyId),
      today,
      closed,
      loaded,
      single: booksSystemOf(loaded.profile, today) === 'single',
      paused,
      result,
      made: 0,
      standing: new Set(),
      taxPending: await this.taxProposed(companyId),
      renew: async () => void (await lease?.renew()),
    };
    await this.refresh(run);
    const pending = await this.documents(run);
    await run.renew();
    await this.payroll(run);
    await this.movements(run, pending);
    await run.renew();
    await this.monthEnds(run, pending);
    // A question the books have answered since is taken back; a run cut short saw only part.
    if (result.complete) await this.tidy(run);
    await this.record(run);
    return result;
  }

  /**
   * Keeps what the run made and what waits, with why, in the audit log: the worklist says it beside
   * each item (`lastWaits`). A run that changes neither records nothing. One whose budget ended
   * queues the next.
   */
  private record(run: Run) {
    const { result, companyId } = run;
    const waiting = result.waiting
      .map(({ subject, reasons }) => ({ subject, reasons }))
      .sort((a, b) => (a.subject < b.subject ? -1 : 1))
      .slice(0, maxRecorded);
    return this.db.write(async (tx) => {
      const last = await lastWaits(tx, companyId);
      if (
        result.proposed.length ||
        result.revised.length ||
        result.asked.length ||
        (result.complete && canonical(waiting) !== canonical(last ?? null))
      )
        await appendAudit(tx, {
          companyId,
          actorId: SYSTEM_PRINCIPAL,
          action: 'books.prepared',
          body: {
            proposed: result.proposed.map(({ proposalId, reasons }) => ({ proposalId, reasons })),
            revised: result.revised.map((proposalId) => ({ proposalId })),
            asked: result.asked.map(({ questionId, reasons }) => ({ questionId, reasons })),
            // A run cut short saw only part of what waits: the last whole one stands.
            waiting: result.complete ? waiting : (last ?? []),
          },
        });
      if (result.complete) return;
      const [queued] = await tx
        .select({ id: jobs.id })
        .from(jobs)
        .where(
          and(
            eq(jobs.companyId, companyId),
            eq(jobs.kind, 'preparation'),
            eq(jobs.status, 'pending'),
          ),
        )
        .limit(1);
      if (!queued)
        await Jobs.enqueue(tx, {
          companyId,
          actorId: SYSTEM_PRINCIPAL,
          kind: 'preparation',
          params: {},
        });
    });
  }

  /** Whether a payment to the state is proposed, by anyone, and not posted. */
  private async taxProposed(companyId: string) {
    const [row] = await this.db.read((tx) =>
      tx.all(sql`
        select 1 from acc_proposals p where p.company_id = ${companyId}
          and p.treatment_id = 'tax.pay' and ${holdsSubject('p')}
          and not exists (select 1 from acc_entries e where e.company_id = p.company_id
            and e.proposal_id = p.id) limit 1`),
    );
    return !!row;
  }

  // Proposing and asking

  private full(run: Run) {
    if (run.made < runBudget) return false;
    run.result.complete = false;
    return true;
  }

  /**
   * Proposes a treatment unless it would repeat what was turned down: a proposal of the subject
   * that was withdrawn, or whose posting was reversed, and that books the same (or, blocked, had the
   * same input) on the same answers. `quiet` keeps a blocked proposal only for the question
   * it asks: a movement nobody can explain yet stays unexplained.
   */
  private async propose(
    run: Run,
    subject: string,
    treatmentId: string,
    input: unknown,
    reasons: string[],
    options: { basis?: BasisInput; quiet?: boolean } = {},
  ): Promise<'proposed' | 'left'> {
    const skip = (...codes: string[]) => {
      run.result.left.push({ subject, reasons: codes });
      return 'left' as const;
    };
    if (run.single && singleEntryExcluded[treatmentId]) return skip('SINGLE_ENTRY_EXCLUDED');
    const treatment = this.proposals.treatment(treatmentId);
    try {
      const parsed = treatment.input.parse(input);
      const checked = await this.db.read(async (tx) => {
        const template = options.basis?.template
          ? await this.templates.source().current(tx, run.companyId, options.basis.template)
          : null;
        const basis: Basis = {
          answers: options.basis?.answers ?? [],
          ...(template ? { template } : {}),
          reasons,
        };
        const evaluated = await this.proposals.evaluate(
          tx,
          run.companyId,
          null,
          treatment,
          parsed,
          basis,
        );
        const earlier = await tx
          .select({
            input: proposalVersions.input,
            fingerprint: proposalVersions.fingerprint,
            readSet: proposalVersions.readSet,
          })
          .from(proposalRows)
          .innerJoin(
            proposalVersions,
            and(
              eq(proposalVersions.companyId, proposalRows.companyId),
              eq(proposalVersions.proposalId, proposalRows.id),
            ),
          )
          .where(
            and(eq(proposalRows.companyId, run.companyId), eq(proposalRows.subjectKey, subject)),
          );
        return { evaluated, earlier };
      });
      const { evaluated, earlier } = checked;
      const blocks = evaluated.issues.filter((issue) => issue.severity === 'block');
      if (blocks.some((issue) => silent.has(issue.code)))
        return skip(...blocks.map((issue) => issue.code));
      if (blocks.length && options.quiet && !blocks.some((issue) => questionOf(issue)))
        return skip(...blocks.map((issue) => issue.code));
      const fingerprint = evaluated.effect ? effectFingerprint(evaluated.effect) : null;
      if (
        earlier.some(
          (row) =>
            (fingerprint ? row.fingerprint === fingerprint : row.input === canonical(parsed)) &&
            answersOf(JSON.parse(row.readSet) as ReadSetEntry[]) === answersOf(evaluated.readSet),
        )
      )
        return skip('turned_down');
      const view = await this.proposals.propose(
        run.actor,
        this.commands.ids(),
        treatmentId,
        parsed,
        undefined,
        { answers: [], ...options.basis, reasons },
      );
      run.made++;
      run.result.proposed.push({ subject, proposalId: view.id, treatment: treatmentId, reasons });
      return 'proposed';
    } catch (error) {
      // Somebody else proposed it meanwhile, or the input does not hold: it is theirs to see.
      if (error instanceof DomainError) return skip(error.code);
      if (error instanceof z.ZodError) return skip('VALIDATION');
      throw error;
    }
  }

  /** Asks a person to choose, unless a person withdrew the same question, whatever it offered then.
   * The engine's own open question about the subject that asks something else is taken back
   * first. */
  private async ask(
    run: Run,
    subject: { kind: 'document' | 'movement' | 'party' | 'company'; id: string },
    question: string,
    options: Choice[],
    reasons: string[],
  ) {
    const key = `${subject.kind}/${subject.id}`;
    const params = { question: short(question, 500), options };
    // A choice needs something to choose between.
    if (params.options.length < 2) {
      run.result.left.push({ subject: `${subject.kind}:${subject.id}`, reasons });
      return;
    }
    const earlier = await this.asked(run, subject);
    const same = earlier.filter((item) => hashOf(JSON.parse(item.params)) === hashOf(params));
    if (
      earlier.some(
        (item) =>
          item.askedBy === SYSTEM_PRINCIPAL &&
          item.withdrawnBy &&
          item.withdrawnBy !== SYSTEM_PRINCIPAL &&
          // One question is asked about a subject, however it is worded; of the company, several.
          (subject.kind !== 'company' ||
            (JSON.parse(item.params) as { question: string }).question === params.question),
      )
    ) {
      run.result.left.push({
        subject: `${subject.kind}:${subject.id}`,
        reasons: [...reasons, 'question_withdrawn'],
      });
      return;
    }
    const open = earlier.find((item) => !item.answerId && !item.withdrawnBy);
    if (open && same.includes(open)) {
      run.standing.add(key);
      return;
    }
    // Asked and answered already, and the answer books nothing on the books as they are now: the
    // same question would bring nothing else, so the movement is left, and says so.
    if (!open && subject.kind === 'movement' && same.some((item) => item.answerId)) {
      run.result.left.push({
        subject: `${subject.kind}:${subject.id}`,
        reasons: [...reasons, 'answer_unfit'],
      });
      return;
    }
    if (open?.askedBy === SYSTEM_PRINCIPAL) await this.takeBack(run, open.id);
    else if (open) return;
    const asked = await this.questions.ask(run.actor, this.commands.ids(), {
      kind: 'choice',
      subject,
      params,
    });
    run.made++;
    run.standing.add(key);
    run.result.asked.push({
      subject: `${subject.kind}:${subject.id}`,
      questionId: asked.id,
      reasons,
    });
  }

  private takeBack(run: Run, questionId: string) {
    return this.questions.withdraw(run.actor, this.commands.ids(), {
      questionId,
      reason: 'Registrele s-au schimbat și întrebarea nu mai este necesară în această formă.',
    });
  }

  /** The choices asked about a subject, oldest first, with their latest answer. */
  private asked(run: Run, subject: { kind: string; id: string }) {
    return this.db.read((tx) =>
      tx
        .select({
          id: questionRows.id,
          askedBy: questionRows.askedBy,
          params: questionRows.params,
          withdrawnBy: questionWithdrawals.createdBy,
          answerId: questionAnswers.id,
          answer: questionAnswers.value,
          answeredAt: questionAnswers.engineAt,
        })
        .from(questionRows)
        .leftJoin(
          questionWithdrawals,
          and(
            eq(questionWithdrawals.companyId, questionRows.companyId),
            eq(questionWithdrawals.questionId, questionRows.id),
          ),
        )
        .leftJoin(
          questionAnswers,
          and(
            eq(questionAnswers.companyId, questionRows.companyId),
            eq(questionAnswers.questionId, questionRows.id),
          ),
        )
        .where(
          and(
            eq(questionRows.companyId, run.companyId),
            eq(questionRows.kind, 'choice'),
            eq(questionRows.subjectKind, subject.kind),
            eq(questionRows.subjectId, subject.id),
          ),
        )
        .orderBy(asc(questionRows.createdAt), asc(questionRows.id), asc(questionAnswers.seq)),
    );
  }

  /** What a person last chose about a subject, of the choices the engine itself offered. */
  private async chosen(run: Run, subject: { kind: string; id: string }) {
    const answered = (await this.asked(run, subject))
      .filter((item) => item.answer && item.askedBy === SYSTEM_PRINCIPAL)
      .sort((a, b) => (a.answeredAt ?? 0) - (b.answeredAt ?? 0))
      .at(-1);
    return answered
      ? {
          questionId: answered.id,
          answerId: answered.answerId!,
          value: (JSON.parse(answered.answer!) as { value: string }).value,
        }
      : null;
  }

  /** Takes back the engine's open questions this run did not need again. */
  private async tidy(run: Run) {
    const rows = await this.db.read((tx) =>
      tx
        .select({
          id: questionRows.id,
          kind: questionRows.subjectKind,
          subject: questionRows.subjectId,
        })
        .from(questionRows)
        .where(
          and(
            eq(questionRows.companyId, run.companyId),
            eq(questionRows.kind, 'choice'),
            eq(questionRows.askedBy, SYSTEM_PRINCIPAL),
            notExists(
              tx
                .select({ id: questionAnswers.id })
                .from(questionAnswers)
                .where(
                  and(
                    eq(questionAnswers.companyId, run.companyId),
                    sql`${questionAnswers.questionId} = "acc_questions"."id"`,
                  ),
                ),
            ),
            notExists(
              tx
                .select({ id: questionWithdrawals.questionId })
                .from(questionWithdrawals)
                .where(
                  and(
                    eq(questionWithdrawals.companyId, run.companyId),
                    sql`${questionWithdrawals.questionId} = "acc_questions"."id"`,
                  ),
                ),
            ),
          ),
        ),
    );
    for (const row of rows)
      if (!run.standing.has(`${row.kind}/${row.subject}`)) await this.takeBack(run, row.id);
  }

  /**
   * Its own open proposals: one that follows an answer a person changed since is made again on the
   * new answer, or taken back when that names no account; one whose books moved on
   * (`acc_proposal_checks`) is evaluated again on the same input, unless that is now refused where
   * it was not. A version a person or an agent wrote is theirs.
   */
  private async refresh(run: Run) {
    const rows = await this.db.read((tx) =>
      tx
        .select({
          id: proposalRows.id,
          treatment: proposalRows.treatmentId,
          subject: proposalRows.subjectKey,
          stale: proposalChecks.stale,
          readSet: proposalVersions.readSet,
          version: proposalVersions.version,
          input: proposalVersions.input,
          basis: proposalVersions.basis,
          blocking: proposalVersions.blocking,
          hash: proposalVersions.effectHash,
        })
        .from(proposalRows)
        .innerJoin(
          proposalVersions,
          and(
            eq(proposalVersions.companyId, proposalRows.companyId),
            eq(proposalVersions.proposalId, proposalRows.id),
          ),
        )
        .leftJoin(
          proposalChecks,
          and(
            eq(proposalChecks.companyId, proposalRows.companyId),
            eq(proposalChecks.proposalId, proposalRows.id),
            eq(proposalChecks.version, proposalVersions.version),
          ),
        )
        .where(
          and(
            eq(proposalRows.companyId, run.companyId),
            eq(proposalVersions.createdBy, SYSTEM_PRINCIPAL),
            sql`${proposalVersions.version} = (select max(v.version) from acc_proposal_versions v
              where v.company_id = ${run.companyId} and v.proposal_id = "acc_proposals"."id")`,
            holdsSubject('"acc_proposals"'),
            sql`not exists (select 1 from acc_entries e where e.company_id = ${run.companyId}
              and e.proposal_id = "acc_proposals"."id")`,
          ),
        )
        .orderBy(asc(proposalRows.createdAt), asc(proposalRows.id)),
    );
    for (const row of rows) {
      if (this.full(run)) return;
      const treatment = this.proposals.treatment(row.treatment);
      const input = treatment.input.parse(JSON.parse(row.input));
      const basis = row.basis ? (JSON.parse(row.basis) as Basis) : null;
      try {
        if (basis?.reasons?.includes('answer') && (await this.answeredAnew(run, row))) continue;
        if (basis?.reasons?.includes('partner_answer') && (await this.saidAnew(run, row))) continue;
        if (!row.stale) continue;
        const evaluated = await this.db.read((tx) =>
          this.proposals.evaluate(tx, run.companyId, row.id, treatment, input, basis),
        );
        if (evaluated.effectHash === row.hash || (evaluated.blocking && !row.blocking)) continue;
        await this.proposals.propose(
          run.actor,
          this.commands.ids(),
          row.treatment,
          input,
          { proposalId: row.id, version: row.version },
          { answers: basis?.answers ?? [], template: basis?.template?.id, reasons: basis?.reasons },
        );
        run.made++;
        run.result.revised.push(row.id);
      } catch (error) {
        if (!(error instanceof DomainError)) throw error;
      }
    }
  }

  /** Follows an answer a person changed after a proposal was made on it: a document's account is
   * revised; anything else is taken back, for this run to look at the subject afresh. */
  private async answeredAnew(
    run: Run,
    row: { id: string; subject: string; readSet: string; version: number },
  ) {
    const [kind, id] = row.subject.split(':') as [string, string];
    const latest = await this.chosen(run, { kind, id });
    if (
      !latest ||
      (JSON.parse(row.readSet) as ReadSetEntry[]).some(
        (entry) => entry.kind === 'answer' && entry.version === latest.answerId,
      )
    )
      return false;
    if (kind === 'document' && !['other', 'stock'].includes(latest.value)) {
      await this.proposals.propose(
        run.actor,
        this.commands.ids(),
        'invoices.recognize',
        { documentId: id, account: latest.value },
        { proposalId: row.id, version: row.version },
        { answers: [latest.questionId], reasons: ['answer'] },
      );
      run.result.revised.push(row.id);
      run.made++;
    } else await this.takeProposalBack(run, row.id);
    return true;
  }

  /** Takes back what rests on an answer about another invoice of the partner once a person changed
   * that answer: this run then looks at the document afresh. */
  private async saidAnew(run: Run, row: { id: string; readSet: string }) {
    for (const entry of JSON.parse(row.readSet) as ReadSetEntry[]) {
      if (entry.kind !== 'answer') continue;
      const [latest] = await this.db.read((tx) =>
        tx
          .select({ id: questionAnswers.id })
          .from(questionAnswers)
          .where(
            and(
              eq(questionAnswers.companyId, run.companyId),
              eq(questionAnswers.questionId, entry.id),
            ),
          )
          .orderBy(desc(questionAnswers.seq))
          .limit(1),
      );
      if (latest?.id === entry.version) continue;
      await this.takeProposalBack(run, row.id);
      return true;
    }
    return false;
  }

  private async takeProposalBack(run: Run, proposalId: string) {
    await this.proposals.withdraw(run.actor, this.commands.ids(), {
      proposalId,
      reason: 'Răspunsul pe care se baza propunerea s-a schimbat.',
    });
    run.made++;
  }

  // Documents

  /** The worklist's items of a kind, disposed ones aside. */
  private async waiting(run: Run, kind: 'document.unproposed' | 'bank.unexplained') {
    const items: WorkItem[] = [];
    for (let after: string | undefined; ;) {
      const page = await this.work.list(run.actor, {
        kinds: [kind],
        limit: 200,
        ...(after ? { after } : {}),
      });
      items.push(...page.items);
      if (page.next === null) return items;
      after = page.next;
      await run.renew();
    }
  }

  /** The active templates of these treatments that neither they nor the company paused. */
  private async active(run: Run, treatments: readonly TemplateTreatment[]) {
    return (await this.db.read((tx) => this.templates.active(tx, run.companyId))).filter(
      (row) =>
        treatments.includes(row.treatmentId as TemplateTreatment) &&
        !run.paused.templates.has(row.id),
    );
  }

  /**
   * Proposes the booking of each document the worklist lists as unbooked whose only step is an
   * ordinary invoice's, and of what a template covers. Returns the documents still unbooked,
   * proposed ones included, for the movements and months that wait on them.
   */
  private async documents(run: Run) {
    // Those a person answered about come first: what they said may decide the partner's others.
    const answered = new Set(
      (
        await this.db.read((tx) =>
          tx.all<{ id: string }>(sql`
            select distinct q.subject_id as id from acc_questions q join acc_question_answers a
              on a.company_id = q.company_id and a.question_id = q.id
            where q.company_id = ${run.companyId} and q.kind = 'choice'
              and q.subject_kind = 'document'`),
        )
      ).map((row) => row.id),
    );
    const order = (item: WorkItem) =>
      `${answered.has(item.subject.id) ? 0 : 1}${String(item.details.date)}${item.subject.id}`;
    const items = (await this.waiting(run, 'document.unproposed')).sort((a, b) =>
      order(a) < order(b) ? -1 : 1,
    );
    const templates = await this.active(run, [
      'invoices.recognize',
      'receipts.recognize',
      'deferrals.defer',
    ]);
    /** The partners whose first invoice of a kind is being asked about. */
    const asking = new Set<string>();
    const unbooked = new Map(items.map((item) => [item.subject.id, String(item.details.date)]));
    for (const item of items) {
      if (this.full(run)) break;
      const id = item.subject.id;
      const subject = `document:${id}`;
      const date = String(item.details.date);
      if (run.closed && date.slice(0, 7) <= run.closed) {
        run.result.left.push({ subject, reasons: ['PERIOD_CLOSED'] });
        continue;
      }
      const steps = item.next.flatMap((step) =>
        step.operation === 'proposals.propose' ? [String(step.inputHint.treatment)] : [],
      );
      const kind = String(item.details.kind);
      const invoice =
        steps.length === 1 &&
        steps[0] === 'invoices.recognize' &&
        (kind === 'invoice.received' || kind === 'invoice.issued');
      const answer = invoice ? await this.chosen(run, item.subject) : null;
      if (answer?.value === 'other' || answer?.value === 'stock') {
        run.result.left.push({ subject, reasons: [`answered_${answer.value}`] });
        continue;
      }
      if (answer) {
        await this.propose(
          run,
          subject,
          'invoices.recognize',
          { documentId: id, account: answer.value },
          ['answer'],
          { basis: { answers: [answer.questionId] } },
        );
        continue;
      }
      const made = await this.templated(
        run,
        templates.filter((row) => steps.length === 1 && row.treatmentId === steps[0]),
        (tx, definition) => this.templates.documentSubject(tx, run.companyId, id, definition),
      );
      if (made.length === 1) {
        const { treatment, input, templateId } = made[0]!;
        await this.propose(run, subject, treatment, input, ['template'], {
          basis: { answers: [], template: templateId },
        });
        continue;
      }
      if (!invoice) {
        run.result.left.push({ subject, reasons: ['treatment', ...steps] });
        continue;
      }
      const partyId = item.details.partyId as string | null;
      const precedent = partyId ? await this.precedent(run, partyId, kind, id) : null;
      if (!made.length && precedent?.stock) {
        // The quantities and the items are the reception's.
        run.result.left.push({ subject, reasons: ['stock'] });
        continue;
      }
      const asset = kind === 'invoice.received' && (await this.assetSized(run, id));
      if (!made.length && !asset && precedent?.input) {
        await this.propose(
          run,
          subject,
          'invoices.recognize',
          { documentId: id, ...precedent.input },
          ['precedent'],
          precedent.answers.length ? { basis: { answers: precedent.answers } } : {},
        );
        continue;
      }
      const said =
        partyId && !made.length && !asset
          ? await this.saidOfPartner(run, partyId, kind, id, precedent?.account)
          : null;
      if (said) {
        await this.propose(
          run,
          subject,
          'invoices.recognize',
          { documentId: id, account: said.account },
          ['partner_answer'],
          { basis: { answers: [said.questionId] } },
        );
        continue;
      }
      const group = `${kind}/${partyId ?? id}`;
      if (asking.has(group)) {
        run.result.waiting.push({ subject, reasons: ['partner_question'] });
        continue;
      }
      asking.add(group);
      await this.askAccount(run, item, kind, { account: precedent?.account, asset });
    }
    await this.deferrals(run, templates);
    // Proposed and not posted yet, whoever proposed them.
    for (const row of await this.db.read((tx) =>
      tx
        .select({ id: documents.id, date: documents.docDate })
        .from(documents)
        .where(
          and(
            eq(documents.companyId, run.companyId),
            sql`exists (select 1 from acc_proposals p where p.company_id = ${run.companyId}
              and p.subject_key = 'document:' || "acc_documents"."id" and ${holdsSubject('p')}
              and not exists (select 1 from acc_entries e where e.company_id = p.company_id
                and e.proposal_id = p.id))`,
          ),
        ),
    ))
      unbooked.set(row.id, row.date);
    return unbooked;
  }

  /** What these templates make of a subject, each different input once. */
  private async templated(
    run: Run,
    rows: Awaited<ReturnType<Preparation['active']>>,
    subjectOf: (
      tx: Transaction,
      definition: TemplateDefinition,
    ) => ReturnType<Templates['documentSubject']>,
  ) {
    const made = new Map<string, { templateId: string; treatment: string; input: unknown }>();
    for (const row of rows) {
      const definition = definitionOf(row);
      const subject = await this.db.read((tx) => subjectOf(tx, definition));
      const applied = subject ? applyTemplate(definition, subject) : null;
      if (applied?.ok)
        made.set(canonical({ treatment: row.treatmentId, input: applied.input }), {
          templateId: row.id,
          treatment: row.treatmentId,
          input: applied.input,
        });
    }
    return [...made.values()];
  }

  /**
   * How the partner's last two invoices of this kind that stand were booked. `input` when both took
   * one account, with the same deduction or vehicle, and this invoice is like them: of their size
   * and described in their words. Otherwise only `account`, the last one's, which a question offers
   * first. `stock` when the last moved goods; null without one.
   */
  private async precedent(
    run: Run,
    partyId: string,
    kind: string,
    documentId: string,
  ): Promise<{
    stock: boolean;
    account: string | undefined;
    input?: Pick<z.infer<typeof recognitionInput>, 'account' | 'deduction' | 'vehicle'>;
    answers: string[];
  } | null> {
    return this.db.read(async (tx) => {
      const rows = await tx.all<{ input_json: string; body_json: string }>(sql`
        select v.input_json, d.body_json from acc_proposals q
        join acc_entries e on e.company_id = q.company_id and e.proposal_id = q.id
        join acc_proposal_versions v on v.company_id = q.company_id and v.proposal_id = q.id
          and v.version = e.version
        join acc_documents d on d.company_id = q.company_id and d.id = q.document_id
        where q.company_id = ${run.companyId} and q.treatment_id = 'invoices.recognize'
          and d.party_id = ${partyId} and d.kind = ${kind} and ${entryStands('e')}
        order by e.seq desc limit 2`);
      const earlier = rows.map((row) => {
        const parsed = recognitionInput.safeParse(JSON.parse(row.input_json));
        if (!parsed.success) return null;
        const { documentId: _, account, deduction, vehicle, stock, retail, ...rest } = parsed.data;
        return {
          stock: !!(stock || retail),
          account,
          deduction,
          vehicle,
          /** Booked on one account, on nothing else a person said about that invoice. */
          plain: !!account && Object.values(rest).every((value) => value === undefined),
          document: factsOf(row.body_json),
        };
      });
      const [last] = earlier;
      if (!last) return null;
      const found = { stock: last.stock, account: last.account, answers: [] as string[] };
      // A deduction not stated is what the books give by default (`deductionOf`).
      const unstated =
        kind !== 'invoice.issued' &&
        profileAt(run.loaded, 'vat.status', run.today as LocalDate) === 'non_vat'
          ? 'none'
          : 'full';
      const booking = (item: (typeof earlier)[number]) =>
        item &&
        canonical({
          account: item.account,
          vehicle: item.vehicle ?? null,
          deduction: item.deduction ?? (item.vehicle ? null : unstated),
        });
      if (
        earlier.length < 2 ||
        earlier.some((item) => !item?.plain || item.stock) ||
        booking(earlier[0]!) !== booking(earlier[1]!)
      )
        return found;
      const [document] = await tx
        .select({ body: documents.body })
        .from(documents)
        .where(and(eq(documents.companyId, run.companyId), eq(documents.id, documentId)));
      const now = factsOf(document!.body);
      const amounts = earlier.flatMap((item) => item!.document.net ?? []);
      if (
        now.net === null ||
        amounts.length < 2 ||
        earlier.some((item) => item!.document.currency !== now.currency) ||
        !comparable(now.net, {
          least: amounts[0]! < amounts[1]! ? amounts[0]! : amounts[1]!,
          most: amounts[0]! < amounts[1]! ? amounts[1]! : amounts[0]!,
        }) ||
        !earlier.every((item) => describedAlike(now.lines, item!.document.lines))
      )
        return found;
      const { account, vehicle, deduction } = last;
      if (!vehicle) return { ...found, input: { account, deduction } };
      const plates = mappedVehicles('invoices.recognize', { account: account!, vehicle });
      const known = (await this.templates.vehicleAnswers(tx, run.companyId, plates)).get(
        plates[0]!,
      );
      return known
        ? {
            ...found,
            input: { account, vehicle, deduction: known.deduction },
            answers: [known.questionId],
          }
        : found;
    });
  }

  /**
   * The account a person last chose for an invoice of this partner, when this one is the same but
   * for its month: the same words on its lines, its currency and, within a tenth, its net. Only
   * while the invoice they answered about is proposed or posted just so, and the last one posted
   * took the same account.
   */
  private async saidOfPartner(
    run: Run,
    partyId: string,
    kind: string,
    documentId: string,
    last: string | undefined,
  ): Promise<{ account: string; questionId: string } | null> {
    return this.db.read(async (tx) => {
      const [answered] = await tx.all<{
        question_id: string;
        value_json: string;
        body_json: string;
        input_json: string | null;
      }>(sql`
        select q.id as question_id, a.value_json, d.body_json,
          (select v.input_json from acc_proposals p join acc_proposal_versions v
            on v.company_id = p.company_id and v.proposal_id = p.id
            where p.company_id = d.company_id and p.subject_key = 'document:' || d.id
              and ${holdsSubject('p')} order by v.version desc limit 1) as input_json
        from acc_questions q
        join acc_question_answers a on a.company_id = q.company_id and a.question_id = q.id
          and a.seq = (select max(b.seq) from acc_question_answers b
            where b.company_id = q.company_id and b.question_id = q.id)
        join acc_documents d on d.company_id = q.company_id and d.id = q.subject_id
        where q.company_id = ${run.companyId} and q.kind = 'choice' and q.subject_kind = 'document'
          and q.asked_by = ${SYSTEM_PRINCIPAL} and d.party_id = ${partyId} and d.kind = ${kind}
          and d.id <> ${documentId}
        order by a.engine_at desc, a.created_at desc, a.id desc limit 1`);
      if (!answered?.input_json) return null;
      const { value } = JSON.parse(answered.value_json) as { value: string };
      const parsed = recognitionInput.safeParse(JSON.parse(answered.input_json));
      if (!parsed.success) return null;
      const { documentId: _, account, deduction, ...rest } = parsed.data;
      if (
        account !== value ||
        (deduction ?? 'full') !== 'full' ||
        (last !== undefined && last !== value) ||
        Object.values(rest).some((item) => item !== undefined)
      )
        return null;
      const [document] = await tx
        .select({ body: documents.body })
        .from(documents)
        .where(and(eq(documents.companyId, run.companyId), eq(documents.id, documentId)));
      const [now, then] = [factsOf(document!.body), factsOf(answered.body_json)];
      return now.net !== null &&
        then.net !== null &&
        now.currency === then.currency &&
        close(now.net, then.net) &&
        describedSame(now.lines, then.lines)
        ? { account: value, questionId: answered.question_id }
        : null;
    });
  }

  /** Whether an invoice's net reaches the value a tangible asset is depreciated from
   * (`ro.profit.asset_threshold`, Codul fiscal art. 28 alin. (2) lit. b)): what it bought is asked,
   * whatever was bought before. So is one in another currency, or of a day without a threshold. */
  private async assetSized(run: Run, documentId: string) {
    return this.db.read(async (tx) => {
      const [row] = await tx
        .select({ body: documents.body, date: documents.docDate })
        .from(documents)
        .where(and(eq(documents.companyId, run.companyId), eq(documents.id, documentId)));
      const { net, currency } = factsOf(row!.body);
      if (net === null || currency !== 'RON') return true;
      const threshold = await this.valueAt<string>(
        tx,
        run,
        'ro.profit.asset_threshold',
        'asset_commissioning_date',
        row!.date as LocalDate,
      );
      return threshold === null || net >= parseMoney(threshold, 'RON');
    });
  }

  /** A register value on a day; null where the register has none. */
  private async valueAt<Value>(
    tx: Transaction,
    run: Run,
    key: string,
    axis: Parameters<RuleContext['param']>[1],
    day: LocalDate,
  ): Promise<Value | null> {
    try {
      return (await this.proposals.ruleContext(tx, run.companyId)).param<Value>(key, axis, day);
    } catch (error) {
      if (error instanceof RuleGapError) return null;
      throw error;
    }
  }

  private accounts(run: Run, codes: readonly string[]): Promise<AccountRow[]> {
    return this.db.read(async (tx) => {
      const rows = await tx
        .select({ code: ledgerAccounts.code, name: ledgerAccounts.name })
        .from(ledgerAccounts)
        .where(
          and(
            eq(ledgerAccounts.companyId, run.companyId),
            inArray(ledgerAccounts.code, [...codes]),
            eq(ledgerAccounts.postable, true),
          ),
        );
      return codes.flatMap((code) => rows.find((row) => row.code === code) ?? []);
    });
  }

  private async askAccount(
    run: Run,
    item: WorkItem,
    kind: string,
    known: { account?: string | undefined; asset: boolean },
  ) {
    const staff = await this.db.read((tx) => employeeNames(tx, run.companyId));
    const [document] = await this.db.read((tx) =>
      tx
        .select({ body: documents.body, party: parties.name })
        .from(documents)
        .leftJoin(
          parties,
          and(eq(parties.companyId, documents.companyId), eq(parties.id, documents.partyId)),
        )
        .where(and(eq(documents.companyId, run.companyId), eq(documents.id, item.subject.id))),
    );
    const lines = (JSON.parse(document!.body) as { lines?: { description?: string }[] }).lines;
    const about = short(
      publicText((lines ?? []).map((line) => line.description ?? '').join(', '), staff) ?? '',
      150,
    );
    const received = kind === 'invoice.received';
    const usual = received ? purchaseAccounts : saleAccounts;
    const accounts = (
      await this.accounts(run, [
        ...new Set([
          ...(known.account ? [known.account] : []),
          ...(known.asset ? assetAccounts : []),
          ...usual,
        ]),
      ])
    ).slice(0, maxOptions - 2);
    await this.ask(
      run,
      { kind: 'document', id: item.subject.id },
      `În ce cont se înregistrează factura ${received ? 'primită de la' : 'emisă către'} ${short(publicText(document!.party ?? '', staff) ?? 'un partener', 120)}, nr. ${short(maskCnpText(String(item.details.number ?? '-')), 60)} din ${romanianDate(String(item.details.date))}${about ? ` (${about})` : ''}?`,
      [
        ...accounts.map((row) => ({
          value: row.code,
          label: accountLabel(row),
        })),
        {
          value: 'stock',
          label: received
            ? 'Bunuri care intră în stoc, le recepționez eu'
            : 'Bunuri din stoc, le descarc eu din gestiune',
        },
        other,
      ],
      [known.asset ? 'fixed_asset_value' : known.account ? 'precedent' : 'first_of_partner'],
    );
  }

  /** The deferrals an approved template spreads, once the invoice they come from is booked. */
  private async deferrals(run: Run, templates: Awaited<ReturnType<Preparation['active']>>) {
    for (const row of templates.filter((item) => item.treatmentId === 'deferrals.defer')) {
      const definition = definitionOf(row);
      const sources = await this.db.read((tx) =>
        tx.all<{ id: string }>(sql`
          select d.id from acc_documents d
          where d.company_id = ${run.companyId} and d.kind = ${definition.scope.documentKind}
            and d.created_at >= ${row.createdAt}
            ${definition.scope.partyId ? sql`and d.party_id = ${definition.scope.partyId}` : sql``}
            ${run.closed ? sql`and substr(d.doc_date, 1, 7) > ${run.closed}` : sql``}
            and exists (select 1 from acc_proposals q join acc_entries e on e.company_id = q.company_id
              and e.proposal_id = q.id where q.company_id = d.company_id
              and q.subject_key = 'document:' || d.id and ${entryStands('e')})
          order by d.doc_date, d.id`),
      );
      for (const { id } of sources) {
        if (this.full(run)) return;
        const [made] = await this.templated(run, [row], (tx) =>
          this.templates.documentSubject(tx, run.companyId, id, definition),
        );
        if (!made) continue;
        const treatment = this.proposals.treatment('deferrals.defer');
        const subject = treatment.subject(treatment.input.parse(made.input));
        if (await this.held(run, subject)) continue;
        await this.propose(run, subject, 'deferrals.defer', made.input, ['template'], {
          basis: { answers: [], template: row.id },
        });
      }
    }
  }

  private async held(run: Run, subject: string) {
    const [row] = await this.db.read((tx) =>
      tx
        .select({ id: proposalRows.id })
        .from(proposalRows)
        .where(
          and(
            eq(proposalRows.companyId, run.companyId),
            eq(proposalRows.subjectKey, subject),
            holdsSubject('"acc_proposals"'),
          ),
        ),
    );
    return !!row;
  }

  // Payroll

  /** The institutions of the company, whether they hold tax items, and what a person said of them. */
  private async institutions(run: Run) {
    const rows = await this.db.read((tx) =>
      tx.all<{ id: string; name: string; used: number | bigint }>(sql`
        select p.id, p.name, exists (select 1 from acc_open_items o
          where o.company_id = p.company_id and o.party_id = p.id
            and o.kind in ('tax.payable', 'tax.receivable')) as used
        from acc_parties p where p.company_id = ${run.companyId}
          and p.kind = 'ro_public_institution' order by p.id`),
    );
    return Promise.all(
      rows.map(async (row) => ({
        id: row.id,
        name: row.name,
        used: !!Number(row.used),
        said: (await this.chosen(run, { kind: 'party', id: row.id }))?.value ?? null,
      })),
    );
  }

  /** The tax authority: the institution the books already owe taxes to, or the one a person said is
   * ANAF. A public institution alone is not: a school may be a customer. */
  private async authority(run: Run) {
    const rows = await this.institutions(run);
    const used = rows.filter((row) => row.used);
    const found = used.length ? used : rows.filter((row) => row.said === 'authority');
    return found.length === 1 ? found[0]!.id : null;
  }

  /** Asks whether an institution is the tax authority, one at a time, the likeliest first. */
  private async askAuthority(run: Run) {
    const rows = (await this.institutions(run)).filter((row) => row.said === null);
    const likely = (name: string) => (/\banaf\b|fisc|finant/i.test(name) ? 0 : 1);
    const [first] = rows.sort((a, b) => likely(a.name) - likely(b.name));
    if (!first || this.full(run)) return;
    await this.ask(
      run,
      { kind: 'party', id: first.id },
      `Partenerul „${short(first.name, 120)}” este organul fiscal (ANAF) căruia compania îi plătește impozitele și contribuțiile?`,
      [
        { value: 'authority', label: 'Da, este ANAF' },
        { value: 'institution', label: 'Nu, este altă instituție publică' },
      ],
      ['authority'],
    );
  }

  /** A month's computed run, its first round, once the month has ended. */
  private async payroll(run: Run) {
    const rows = await this.db.read((tx) =>
      tx
        .select({ id: payrollRuns.id, month: payrollRuns.month, round: payrollRuns.round })
        .from(payrollRuns)
        .where(
          and(
            eq(payrollRuns.companyId, run.companyId),
            eq(payrollRuns.round, 1),
            eq(payrollRuns.issues, 0),
            notExists(
              tx
                .select({ id: payrollRunEvents.runId })
                .from(payrollRunEvents)
                .where(
                  and(
                    eq(payrollRunEvents.companyId, run.companyId),
                    sql`${payrollRunEvents.runId} = "acc_payroll_runs"."id"`,
                    eq(payrollRunEvents.state, 'superseded'),
                  ),
                ),
            ),
          ),
        )
        .orderBy(asc(payrollRuns.month)),
    );
    const authorityId = rows.length ? await this.authority(run) : null;
    for (const row of rows) {
      const subject = `payroll:${row.month}:1`;
      if (run.closed && row.month <= run.closed) continue;
      if (monthEnd(row.month as Month) > run.today || (await this.held(run, subject))) continue;
      if (this.full(run)) return;
      if (!authorityId) {
        run.result.waiting.push({ subject, reasons: ['authority'] });
        await this.askAuthority(run);
        continue;
      }
      await this.propose(
        run,
        subject,
        'payroll.recognize',
        { runId: row.id, month: row.month, round: 1, authorityId },
        ['payroll_run'],
      );
    }
  }

  // Bank movements

  /** The open items money may settle, less what open proposals already take off them. */
  /** What a movement may settle, with what the open proposals leave on it, and apart the customs
   * debts of imports, which are only offered. */
  private async positions(run: Run): Promise<{ positions: Position[]; customs: Position[] }> {
    const rows = await this.db.read((tx) =>
      tx.all<{
        id: string;
        kind: string;
        account: string;
        party_id: string;
        currency: string;
        normal_side: string;
        document_id: string | null;
        date: string;
        due: string | null;
        minor: number | bigint;
      }>(sql`
        select o.id, o.kind, o.control_account as account, o.party_id, o.currency, o.normal_side,
          coalesce((select g.to_id from acc_document_links g where g.company_id = o.company_id
            and g.from_id = o.document_id and g.kind in ('same_as', 'same_as_confirmed')),
            o.document_id) as document_id,
          -- An item opened before its booking kept the invoice's due date.
          coalesce(o.due_date, (select json_extract(d.body_json, '$.dueDate') from acc_documents d
            where d.company_id = o.company_id and d.id = o.document_id)) as due,
          oe.date, coalesce(sum(case l.side when 'D' then 1 else -1 end
            * coalesce(l.currency_minor, l.bani)), 0) as minor
        from acc_open_items o
        join acc_entries oe on oe.company_id = o.company_id and oe.id = o.origin_entry_id
        join acc_lines l on l.company_id = o.company_id and l.open_item_id = o.id
        where o.company_id = ${run.companyId}
          and (o.kind in ('payable', 'receivable', 'employee.payable')
            or (o.kind = 'tax.payable' and exists (select 1 from acc_documents d
              where d.company_id = o.company_id and d.id = o.document_id
                and d.kind = ${customsDocumentKind})))
        group by o.id having minor <> 0`),
    );
    const taken = new Map<string, bigint>();
    for (const { effect_json: effect } of await this.db.read((tx) =>
      tx.all<{ effect_json: string }>(sql`
        select v.effect_json from acc_proposals p
        join acc_proposal_versions v on v.company_id = p.company_id and v.proposal_id = p.id
        where p.company_id = ${run.companyId} and v.effect_json is not null and ${holdsSubject('p')}
          and v.version = (select max(w.version) from acc_proposal_versions w
            where w.company_id = p.company_id and w.proposal_id = p.id)
          and not exists (select 1 from acc_entries e where e.company_id = p.company_id
            and e.proposal_id = p.id)`),
    ))
      for (const line of (
        JSON.parse(effect) as {
          lines: {
            openItem?: string;
            side: string;
            bani: string;
            currency?: { minor: string };
          }[];
        }
      ).lines)
        if (line.openItem) {
          const minor = BigInt(line.currency?.minor ?? line.bani);
          taken.set(
            line.openItem,
            (taken.get(line.openItem) ?? 0n) + (line.side === 'D' ? minor : -minor),
          );
        }
    const open = rows.map((row): Position => {
      const minor = BigInt(row.minor) + (taken.get(row.id) ?? 0n);
      return {
        id: row.id,
        kind: row.kind,
        account: row.account,
        partyId: row.party_id,
        // A supplier's debit balance is not money to pay it.
        direction: row.normal_side === 'D' ? 'received' : 'paid',
        currency: row.currency,
        outstandingMinor: row.normal_side === 'D' ? minor : -minor,
        date: row.date,
        due: row.due,
        documentId: row.document_id,
      };
    });
    return {
      positions: open.filter((item) => item.kind !== 'tax.payable'),
      customs: open.filter((item) => item.kind === 'tax.payable' && item.outstandingMinor > 0n),
    };
  }

  private async context(
    run: Run,
    lines: ReadonlyMap<string, { line: BankLine; treasury: string; parts: BankPart[] }>,
    pending: ReadonlyMap<string, string>,
  ): Promise<
    MatchContext & {
      authorityId: string | null;
      /** The partners' names a question may give; an employee has none. */
      names: Map<string, string>;
      /** What tells a movement from its day's others, when there are more (`ordinalsOf`). */
      ordinals: Map<string, string>;
    }
  > {
    const authorityId = await this.authority(run);
    return this.db.read(async (tx) => {
      const own = await tx
        .select({
          id: treasuryAccounts.id,
          name: treasuryAccounts.name,
          iban: treasuryAccounts.iban,
          currency: treasuryAccounts.currency,
        })
        .from(treasuryAccounts)
        .where(eq(treasuryAccounts.companyId, run.companyId));
      const ownAccounts = own.flatMap((row) =>
        row.iban ? [{ iban: row.iban, currency: row.currency }] : [],
      );
      const [company] = await tx.all<{ cui: string; name: string }>(
        sql`select cui, name from acc_companies where id = ${run.companyId}`,
      );
      const known = await tx
        .select({ id: parties.id, name: parties.name, taxId: parties.taxId, kind: parties.kind })
        .from(parties)
        .where(eq(parties.companyId, run.companyId));
      // The account a settlement booked for one partner came from or went to is that partner's,
      // once a person approved it: what a policy posted is no proof for the next.
      const accounts = new Map<string, Set<string>>();
      const booked: BookedMovement[] = [];
      const settledBy: { line: BankLine; partyId: string | null; account: string }[] = [];
      const partyOf = new Map(
        (
          await tx.all<{ id: string; party_id: string }>(
            sql`select id, party_id from acc_open_items where company_id = ${run.companyId}`,
          )
        ).map((row) => [row.id, row.party_id]),
      );
      for (const row of await tx.all<{
        id: string;
        party_id: string | null;
        partners: number | bigint;
        input_json: string;
        treatment_id: string;
        account: string | null;
        accounts: number | bigint;
        by_person: number | bigint;
      }>(sql`
        select substr(q.subject_key, 10) as id, max(l.party_id) as party_id,
          count(distinct l.party_id) as partners, v.input_json, q.treatment_id,
          max(case when l.open_item_id is not null then l.account end) as account,
          count(distinct case when l.open_item_id is not null then l.account end) as accounts,
          e.policy_id is null as by_person
        from acc_proposals q
        join acc_entries e on e.company_id = q.company_id and e.proposal_id = q.id
        join acc_proposal_versions v on v.company_id = q.company_id and v.proposal_id = q.id
          and v.version = e.version
        join acc_lines l on l.company_id = e.company_id and l.entry_id = e.id
        where q.company_id = ${run.companyId} and q.subject_key like 'movement:%'
          and ${entryStands('e')}
        group by e.id order by e.seq`)) {
        const settled = lines.get(row.id);
        if (!settled) continue;
        const iban = Number(row.by_person) ? counterpartyIban(settled.line, ownAccounts) : null;
        if (iban && row.party_id && Number(row.partners) === 1)
          accounts.set(row.party_id, (accounts.get(row.party_id) ?? new Set()).add(iban));
        // Of a batch, each payment's account is the partner's whose item it was booked to.
        for (const { openItem, part } of (
          JSON.parse(row.input_json) as { allocations?: { openItem: string; part?: number }[] }
        ).allocations ?? []) {
          const paid =
            Number(row.by_person) && part && settled.parts[part - 1]?.counterpartyAccount;
          const party = partyOf.get(openItem);
          if (paid && isValidIban(paid) && party)
            accounts.set(party, (accounts.get(party) ?? new Set()).add(paid));
        }
        if (Number(row.by_person))
          settledBy.push({
            line: settled.line,
            partyId: Number(row.partners) === 1 ? row.party_id : null,
            account: Number(row.accounts) === 1 ? row.account!.split('.')[0]! : '',
          });
        if (row.treatment_id !== 'bank.settle') continue;
        const input = JSON.parse(row.input_json) as {
          lines?: { account: string }[];
          allocations?: unknown[];
          opens?: unknown[];
          cards?: unknown;
        };
        const key = precedentKey(settled.treasury, settled.line);
        if (!key) continue;
        const whole =
          input.lines?.length === 1 &&
          !input.allocations?.length &&
          !input.opens?.length &&
          !input.cards;
        booked.push({
          key,
          account: whole ? input.lines![0]!.account : null,
          minor: abs(settled.line.amountMinor),
        });
      }
      const staff = await employeeNames(tx, run.companyId);
      const invoices = await tx
        .select({
          id: documents.id,
          number: documents.number,
          date: documents.docDate,
          partyId: documents.partyId,
          kind: documents.kind,
          lines: sql<string | null>`json_extract(${documents.body}, '$.lines')`,
          ibans: sql<string | null>`json_extract(${documents.body}, '$.payeeIbans')`,
        })
        .from(documents)
        .where(
          and(
            eq(documents.companyId, run.companyId),
            inArray(documents.kind, ['invoice.received', 'invoice.issued']),
            sql`not exists (select 1 from ${documentLinks} g where g.company_id = ${run.companyId}
              and g.from_id = "acc_documents"."id" and g.kind in ('same_as', 'same_as_confirmed'))`,
          ),
        );
      const stated = new Map<string, { iban: string; documentId: string }[]>();
      for (const row of invoices)
        if (row.partyId && row.kind === 'invoice.received' && row.ibans)
          stated.set(row.partyId, [
            ...(stated.get(row.partyId) ?? []),
            ...(JSON.parse(row.ibans) as string[]).map((iban) => ({ iban, documentId: row.id })),
          ]);
      // An individual's identifier is a keyed hash, which no text prints.
      const named = known
        .filter((row) => row.id !== authorityId)
        .map((row): KnownParty => ({
          id: row.id,
          name: row.name,
          taxId: row.kind === 'ro_individual' ? null : row.taxId,
          accounts: [...(accounts.get(row.id) ?? [])],
          stated: stated.get(row.id) ?? [],
          institution: row.kind === 'ro_public_institution',
        }));
      return {
        authorityId,
        ordinals: ordinalsOf(
          lines,
          new Map(own.map((row) => [row.id, short(maskCnpText(row.name), 60)])),
        ),
        names: new Map(
          known.flatMap((row) => {
            const name = publicText(row.name, staff);
            return name ? [[row.id, name] as const] : [];
          }),
        ),
        ownAccounts,
        ownTaxId: company?.cui ?? null,
        ownName: company?.name ?? null,
        parties: named,
        positions: [],
        documents: invoices.flatMap((row): KnownDocument[] =>
          row.number
            ? [
                {
                  id: row.id,
                  number: row.number,
                  ...(row.date ? { date: row.date } : {}),
                  partyId: row.partyId,
                  direction: row.kind === 'invoice.received' ? 'paid' : 'received',
                  pending: pending.has(row.id),
                  described: ((JSON.parse(row.lines ?? '[]') ?? []) as { description?: string }[])
                    .map((line) => line.description ?? '')
                    .join(' '),
                },
              ]
            : [],
        ),
        precedents: precedentsOf(booked),
        learned: learnedOf(settledBy, {
          ownAccounts,
          ownTaxId: company?.cui ?? null,
          parties: named,
        }),
        ...(await this.taxes(tx, run, authorityId)),
      };
    });
  }

  /** What is owed to the state and by it, as the tax account reads the authority's open items. */
  private async taxes(
    tx: Transaction,
    run: Run,
    authorityId: string | null,
  ): Promise<Pick<MatchContext, 'taxes' | 'refunds'>> {
    // The payments of a PFA, II or IF follow another methodology (55.04), not `tax.pay`'s.
    if (run.single) return { taxes: null, refunds: [] };
    if (!authorityId) return { taxes: [], refunds: [] };
    const { loaded } = await loadState(tx, run.companyId, {
      openItems: [{ partyId: authorityId, openOnly: true, origins: true }],
    });
    const rules = await this.proposals.ruleContext(tx, run.companyId);
    try {
      const catalogue = rules.param<ObligationCatalogue>(
        'ro.taxaccount.obligations',
        'payment_date',
        run.today,
      );
      const accounts = rules.param<TaxAccounts>(
        'ro.taxaccount.accounts',
        'accounting_transaction_date',
        run.today,
      );
      const items = [...loaded.openItems.values()];
      return {
        taxes: items
          .filter((item) => item.kind === 'tax.payable' && item.balanceBani < 0n)
          .flatMap((item) => {
            const owed = obligationOf(item, catalogue, accounts, rules);
            if (owed.type === 'fine' || owed.type === 'other') return [];
            return [{ to: owed.separate ? owed.type : ('single' as const), minor: owed.owed }];
          }),
        refunds: items
          .filter(
            (item) =>
              item.kind === 'tax.receivable' &&
              item.balanceBani > 0n &&
              accounts.refundable.includes(item.controlAccount.split('.')[0]!),
          )
          .map((item) => ({ to: 'vat' as const, minor: item.balanceBani })),
      };
    } catch (error) {
      if (error instanceof RuleGapError) return { taxes: [], refunds: [] };
      throw error;
    }
  }

  private async movements(run: Run, pending: ReadonlyMap<string, string>) {
    const items = await this.waiting(run, 'bank.unexplained');
    if (!items.length) return;
    const lines = new Map(
      (
        await this.db.read((tx) =>
          tx.select().from(bankMovements).where(eq(bankMovements.companyId, run.companyId)),
        )
      ).map((row) => {
        const details = movementDetails(row.details);
        return [
          row.id,
          {
            treasury: row.treasuryAccountId,
            line: {
              id: row.id,
              bookingDate: row.bookingDate,
              amountMinor: row.amountMinor,
              currency: row.currency,
              ...entryText(row.reference, details.remittance, details.bankReference),
              counterparty: row.counterparty,
              counterpartyAccount: row.counterpartyAccount,
              transactionCode: details.transactionCode ?? null,
            } satisfies BankLine,
            parts: (details.parts ?? []).map((part): BankPart => ({
              amountMinor: part.amount === null ? null : parseMoney(part.amount, row.currency),
              text: part.reference ?? '',
              counterparty: part.counterparty,
              counterpartyAccount: part.counterpartyAccount,
            })),
          },
        ] as const;
      }),
    );
    const context = await this.context(run, lines, pending);
    const templates = await this.active(run, ['bank.settle', 'tax.pay']);
    // Oldest first, so that an open item goes to the movement that came first.
    const queue = items
      .map((item) => lines.get(item.subject.id)!)
      .sort((a, b) =>
        `${a.line.bookingDate}${a.line.id}` < `${b.line.bookingDate}${b.line.id}` ? -1 : 1,
      );
    let open = await this.positions(run);
    const { proposed, waiting, left } = run.result;
    const [waited, leftBefore] = [waiting.length, left.length];
    const done = new Set<string>();
    // What one movement settles is no longer offered to another: nothing is asked until a whole
    // pass over the movements left proposes nothing more.
    for (let settled = true; settled;) {
      settled = false;
      waiting.length = waited;
      left.length = leftBefore;
      const questions: (() => Promise<void>)[] = [];
      for (const { line, treasury, parts } of queue) {
        if (done.has(line.id)) continue;
        if (this.full(run)) return;
        const subject = `movement:${line.id}`;
        if (run.closed && line.bookingDate.slice(0, 7) <= run.closed) {
          left.push({ subject, reasons: ['PERIOD_CLOSED'] });
          continue;
        }
        const before = proposed.length;
        const question = await this.movement(
          run,
          line,
          parts,
          treasury,
          { ...context, ...open },
          templates,
        );
        if (question) questions.push(question);
        if (proposed.length > before) {
          done.add(line.id);
          settled = true;
          open = await this.positions(run);
        }
      }
      await run.renew();
      if (!settled)
        for (const question of questions) {
          if (this.full(run)) return;
          await question();
        }
    }
  }

  /** Proposes what explains a movement, or returns the question to ask about it. */
  private async movement(
    run: Run,
    line: BankLine,
    parts: readonly BankPart[],
    treasury: string,
    context: Awaited<ReturnType<Preparation['context']>>,
    templates: Awaited<ReturnType<Preparation['active']>>,
  ): Promise<(() => Promise<void>) | undefined> {
    const subject = `movement:${line.id}`;
    if (parts.length > 1) {
      const batch = await this.batch(run, line, parts, treasury, context, templates);
      if (batch !== 'whole') return batch.question;
    }
    const payments = parts.length > 1 ? partLines(line, parts) : [];
    /** The reasons of a booking, with what its account warns of; those of an entry of several
     * payments say so, and carry the warnings of each. */
    const warned = (booking: Booking | null, reasons: readonly string[]) => [
      ...new Set([
        ...reasons,
        ...(booking
          ? [line, ...payments].flatMap((own) => accountWarnings(own, booking, context))
          : []),
        ...(payments.length ? ['batch'] : []),
      ]),
    ];
    const elsewhere = (booking: Booking) =>
      payments.some((own) => otherPayee(own, booking, line, context));
    const book = async (
      booking: Booking,
      given: string[],
      basis?: BasisInput,
    ): Promise<undefined> => {
      const reasons = warned(booking, given);
      const made = this.bookingInput(line, booking, context.authorityId);
      if (!made) {
        run.result.waiting.push({ subject, reasons: [...reasons, 'authority'] });
        await this.askAuthority(run);
      } else if (made.treatment === 'tax.pay' && run.taxPending)
        // Each payment is distributed over what the one before leaves owed.
        run.result.waiting.push({ subject, reasons: [...reasons, 'earlier_tax_payment'] });
      else if (
        (await this.propose(run, subject, made.treatment, made.input, reasons, {
          quiet: true,
          ...(basis ? { basis } : {}),
        })) === 'proposed' &&
        made.treatment === 'tax.pay'
      )
        run.taxPending = true;
    };
    const answer = await this.chosen(run, { kind: 'movement', id: line.id });
    if (answer) {
      const booking = this.answered(answer.value, line, context);
      if (booking) return book(booking, ['answer'], { answers: [answer.questionId] });
      if (answer.value === 'other' || answer.value === 'advance') {
        run.result.left.push({ subject, reasons: warned(null, [`answered_${answer.value}`]) });
        return;
      }
      // What was chosen has been settled meanwhile: the movement is looked at afresh.
    }
    let match = matchMovement(line, treasury, context);
    if (match.outcome === 'wait') {
      run.result.waiting.push({ subject, reasons: warned(null, match.reasons) });
      return;
    }
    const made = (
      await this.templated(run, templates, (tx, definition) =>
        this.templates.movementSubject(tx, run.companyId, definition, line.id),
      )
    ).filter((item) => this.available(item.input, context.positions, line.currency));
    if (made.length === 1) {
      const template = made[0]!;
      const own = match.outcome === 'match' ? match : null;
      // A text that says something else than a settlement is not overruled by the template.
      const against =
        match.outcome === 'ask' &&
        'allocations' in (template.input as object) &&
        match.reasons.some((reason) => opposed.has(reason));
      const same =
        (!own && !against) ||
        (!!own &&
          canonical(this.bookingInput(line, own.booking, context.authorityId)?.input ?? null) ===
            canonical(this.inputOf(template.treatment, template.input)));
      const from = this.bookingOf(template.treatment, template.input, line);
      const apart = !!from && elsewhere(from);
      if (same && !apart && template.treatment === 'tax.pay' && run.taxPending) {
        run.result.waiting.push({ subject, reasons: ['template', 'earlier_tax_payment'] });
        return;
      }
      if (same && !apart) {
        const outcome = await this.propose(
          run,
          subject,
          template.treatment,
          template.input,
          warned(from, ['template']),
          {
            quiet: true,
            basis: { answers: [], template: template.templateId },
          },
        );
        if (outcome === 'proposed' && template.treatment === 'tax.pay') run.taxPending = true;
        return;
      }
      // The template and the books explain it differently: a person says which.
      match = {
        outcome: 'ask',
        reasons: [...(apart ? (['other_payee'] as const) : []), 'template', ...match.reasons],
        candidates: [
          ...(from ? [from] : []),
          ...(own && !same ? [own.booking] : match.outcome === 'ask' ? match.candidates : []),
        ],
      };
    }
    // The total alone settles nothing one of the payments shows went to somebody else.
    if (match.outcome === 'match' && elsewhere(match.booking))
      match = {
        outcome: 'ask',
        reasons: [...match.reasons, 'other_payee'],
        candidates: [match.booking],
      };
    if (match.outcome === 'match') return book(match.booking, match.reasons);
    if (match.outcome === 'none') {
      const reasons = match.reasons.length ? match.reasons : ['none'];
      run.result.left.push({ subject, reasons: warned(null, reasons) });
      return;
    }
    const awaited = await this.awaits(run, line, match.reasons, context);
    if (awaited) {
      run.result.waiting.push({ subject, reasons: warned(null, [...match.reasons, awaited]) });
      return;
    }
    const { candidates } = match;
    const reasons = warned(
      candidates.length === 1 ? candidates[0]! : null,
      match.reasons,
    ) as MatchReason[];
    const unknown = payments.some((own) => !partnersOf(own, context).ids.size);
    return () =>
      this.askMovement(run, line, { outcome: 'ask', reasons, candidates }, context, { unknown });
  }

  /**
   * A batch: the payments the bank booked as one entry, each explained by itself (`matchParts`).
   * All of them explained, it is proposed whole, each allocation naming its payment; else a person
   * is asked about the first that is not, one at a time. `whole` when only the entry as a whole can
   * be looked at: it does not state its payments' amounts, a template or its total explains it, or
   * a person answered about it.
   */
  private async batch(
    run: Run,
    line: BankLine,
    parts: readonly BankPart[],
    treasury: string,
    context: Awaited<ReturnType<Preparation['context']>>,
    templates: Awaited<ReturnType<Preparation['active']>>,
  ): Promise<'whole' | { question?: () => Promise<void> }> {
    const subject = `movement:${line.id}`;
    const leave = (list: 'left' | 'waiting', reasons: readonly string[]) => {
      run.result[list].push({ subject, reasons: [...new Set([...reasons, 'batch'])] });
      return {};
    };
    const said = new Map<number, { questionId: string; value: string }>();
    for (const item of (await this.asked(run, { kind: 'movement', id: line.id }))
      .filter((row) => row.answer && row.askedBy === SYSTEM_PRINCIPAL)
      .sort((a, b) => (a.answeredAt ?? 0) - (b.answeredAt ?? 0))) {
      const { value } = JSON.parse(item.answer!) as { value: string };
      const [, part, rest] = /^part:(\d+):(.+)$/.exec(value) ?? [];
      if (!part) return 'whole';
      said.set(Number(part), { questionId: item.id, value: rest! });
    }
    if ([...said.values()].some(({ value }) => value === 'other'))
      return leave('left', ['answered_other']);
    const used = new Set<string>();
    const found = matchParts(
      line,
      parts,
      treasury,
      context,
      new Map(
        [...said].map(([part, { questionId, value }]) => [
          part,
          (own, left) => {
            const booking = this.answered(value, own, left);
            if (booking) used.add(questionId);
            return booking;
          },
        ]),
      ),
    );
    if (!found) return 'whole';
    const explained = found.flatMap(({ part, line: own, match }) =>
      match.outcome === 'match' && match.booking.kind !== 'tax'
        ? [{ part, own, booking: match.booking, reasons: match.reasons as string[] }]
        : [],
    );
    if (explained.length === found.length) {
      const input = { allocations: [], lines: [], opens: [] } as Record<string, object[]>;
      for (const { part, own, booking } of explained) {
        const made = this.bookingInput(own, booking, null)!.input as typeof input;
        for (const key of Object.keys(input))
          input[key]!.push(...(made[key] ?? []).map((item) => ({ ...item, part })));
      }
      const reasons = explained.flatMap(({ own, booking, reasons: why }) => [
        ...(why.length ? why : ['answer']),
        ...accountWarnings(own, booking, context),
      ]);
      await this.propose(
        run,
        subject,
        'bank.settle',
        this.inputOf('bank.settle', { movementId: line.id, ...input }),
        [...new Set([...reasons, 'batch'])],
        { quiet: true, ...(used.size ? { basis: { answers: [...used] } } : {}) },
      );
      return {};
    }
    // What the entry's total or a template would book, unless a payment went to somebody else.
    const whole = matchMovement(line, treasury, context);
    const templated = await this.templated(run, templates, (tx, definition) =>
      this.templates.movementSubject(tx, run.companyId, definition, line.id),
    );
    const wholes = templated.length
      ? templated.map((item) => this.bookingOf(item.treatment, item.input, line))
      : whole.outcome === 'match'
        ? [whole.booking]
        : [];
    const apart = (own: BankLine) =>
      wholes.some((booking) => booking && otherPayee(own, booking, line, context));
    if (wholes.length && !found.some(({ line: own }) => apart(own))) return 'whole';
    const open = found.filter(({ part }) => !explained.some((item) => item.part === part));
    for (const { line: own, match } of open) {
      if (match.outcome === 'wait') return leave('waiting', match.reasons);
      const awaited =
        match.outcome === 'ask' ? await this.awaits(run, own, match.reasons, context) : null;
      if (awaited) return leave('waiting', [...match.reasons, awaited]);
    }
    const { part, line: own, match } = open.find((item) => apart(item.line)) ?? open[0]!;
    const answered = said.get(part)?.value;
    if (answered && ['advance', 'payroll', 'later'].includes(answered))
      return leave('left', [`answered_${answered}`]);
    // A payment to the state is booked by itself (`tax.pay`), which a batch does not allow.
    if (match.reasons.includes('treasury_account')) return leave('left', match.reasons);
    const taken = new Map<string, bigint>();
    for (const { booking } of explained)
      if (booking.kind === 'settle')
        for (const { openItem, minor } of booking.allocations)
          taken.set(openItem, (taken.get(openItem) ?? 0n) + minor);
    // What the other payments leave: a question offers no more than that.
    const left = context.positions.flatMap((item) => {
      const outstandingMinor = item.outstandingMinor - (taken.get(item.id) ?? 0n);
      return outstandingMinor > 0n ? [{ ...item, outstandingMinor }] : [];
    });
    const pays = (id: string) =>
      /^42/.test(context.positions.find((item) => item.id === id)?.account ?? '');
    const pay = says.salary(own.text) || [...taken.keys()].some(pays);
    // Pay nobody's name explains may be the only one of its amount still owed.
    const owed = left.filter(
      (item) =>
        pay &&
        /^421/.test(item.account) &&
        item.outstandingMinor === abs(own.amountMinor) &&
        item.date <= own.bookingDate,
    );
    const candidates: Booking[] =
      match.outcome === 'ask' && match.candidates.length
        ? match.candidates
        : owed.length === 1
          ? [
              {
                kind: 'settle',
                allocations: [{ openItem: owed[0]!.id, minor: owed[0]!.outstandingMinor }],
              },
            ]
          : [];
    return {
      question: () =>
        this.askMovement(
          run,
          own,
          {
            outcome: 'ask',
            reasons: [
              ...new Set([
                ...match.reasons,
                ...(candidates.length === 1 ? accountWarnings(own, candidates[0]!, context) : []),
                ...(apart(own) ? (['other_payee'] as const) : []),
              ]),
            ],
            candidates,
          },
          { ...context, positions: left },
          {
            batch: { part, pay },
            unknown: open.some((item) => !partnersOf(item.line, context).ids.size),
          },
        ),
    };
  }

  /** A treatment's input as it is stored, with its defaults. */
  private inputOf(treatment: string, input: unknown) {
    return this.proposals.treatment(treatment).input.parse(input);
  }

  private bookingInput(line: BankLine, booking: Booking, authorityId: string | null) {
    const amount = formatMoney(abs(line.amountMinor), line.currency);
    const settle = (part: object) => ({
      treatment: 'bank.settle',
      input: this.inputOf('bank.settle', { movementId: line.id, ...part }),
    });
    switch (booking.kind) {
      case 'settle':
        return settle({
          allocations: booking.allocations.map((item) => ({
            openItem: item.openItem,
            amount: formatMoney(item.minor, line.currency),
          })),
        });
      case 'account':
        return settle({ lines: [{ account: booking.account, amount }] });
      case 'open':
        return settle({ opens: [{ account: booking.account, partyId: booking.partyId, amount }] });
      case 'tax':
        return authorityId
          ? {
              treatment: 'tax.pay',
              input: this.inputOf('tax.pay', {
                movementId: line.id,
                authorityId,
                to: booking.to,
              }),
            }
          : null;
    }
  }

  /** A template's settlement as a candidate: the whole movement to one item or one account. */
  private bookingOf(treatment: string, input: unknown, line: BankLine): Booking | null {
    if (treatment !== 'bank.settle') return null;
    const made = input as { allocations?: { openItem: string }[]; lines?: { account: string }[] };
    if (made.allocations?.length === 1)
      return {
        kind: 'settle',
        allocations: [{ openItem: made.allocations[0]!.openItem, minor: abs(line.amountMinor) }],
      };
    return made.lines?.length === 1 ? { kind: 'account', account: made.lines[0]!.account } : null;
  }

  /** Whether what an input settles is still there once the open proposals are counted. */
  private available(input: unknown, positions: readonly OpenPosition[], currency: string) {
    const { allocations = [] } = input as { allocations?: { openItem: string; amount: string }[] };
    return allocations.every((part) => {
      const item = positions.find((position) => position.id === part.openItem);
      return (
        item &&
        item.currency === currency &&
        formatMoney(item.outstandingMinor, currency) === part.amount
      );
    });
  }

  /** What may still arrive and explain money the books do not: the month's payroll for an employee
   * with nothing open; the SPV's messages, of its day for a partner with nothing open, and to the
   * end of the term a document of that day is transmitted in for one the text names. */
  private async awaits(
    run: Run,
    line: BankLine,
    reasons: readonly string[],
    context: Awaited<ReturnType<Preparation['context']>>,
  ): Promise<'payroll' | 'spv' | null> {
    const unknown = reasons.includes('unknown_document');
    if (!unknown && !reasons.includes('nothing_open')) return null;
    return this.db.read(async (tx) => {
      if (line.amountMinor < 0n && !unknown) {
        const employed = new Set(
          (
            await tx.all<{ id: string }>(sql`
              select distinct party_id as id from acc_employees
              where company_id = ${run.companyId}`)
          ).map((row) => row.id),
        );
        const { ids } = partnersOf(line, {
          ...context,
          parties: context.parties.filter((party) => employed.has(party.id)),
        });
        if (ids.size) return 'payroll';
      }
      const windows = await tx
        .select({ to: spvSyncWindows.to })
        .from(spvSyncWindows)
        .where(eq(spvSyncWindows.companyId, run.companyId));
      if (!windows.length) return null;
      const day = line.bookingDate as LocalDate;
      const last = (unknown && (await this.transmittedBy(tx, run, day))) || day;
      return Math.max(...windows.map((window) => window.to)) < bucharestMidnight(addDays(last, 1))
        ? 'spv'
        : null;
    });
  }

  /** The last day an invoice issued on a day is transmitted to RO e-Factura
   * (`ro.deadline.efactura`, OUG nr. 120/2021 art. 10 alin. (7)); null without the term. */
  private async transmittedBy(tx: Transaction, run: Run, day: LocalDate) {
    const term = await this.valueAt<{ workingDays: number }>(
      tx,
      run,
      'ro.deadline.efactura',
      'invoice_issue_date',
      day,
    );
    return term && addWorkingDays(day, term.workingDays);
  }

  /** The value a candidate is offered under, which says by itself what it books. */
  private valueOf(booking: Booking, line: BankLine, context: MatchContext): string | null {
    switch (booking.kind) {
      case 'account':
        return `account:${booking.account}`;
      case 'tax':
        return `tax:${booking.to}`;
      case 'open':
        return `open:${booking.account}:${booking.partyId}`;
      case 'settle': {
        if (booking.allocations.length === 1) return `item:${booking.allocations[0]!.openItem}`;
        const together = namedTogether(line, context);
        if (
          together.length === booking.allocations.length &&
          together.every((position) =>
            booking.allocations.some((part) => part.openItem === position.id),
          )
        )
          return `named:${together[0]!.partyId}`;
        const item = context.positions.find(
          (position) => position.id === booking.allocations[0]?.openItem,
        );
        return item ? `oldest:${item.partyId}` : null;
      }
    }
  }

  /** What a chosen value books on the books as they are now; null when it no longer fits, or when
   * the person said it is something else. */
  private answered(value: string, line: BankLine, context: MatchContext): Booking | null {
    const [kind, first, second] = value.split(':') as [string, string?, string?];
    const amount = abs(line.amountMinor);
    if (kind === 'account' && first) return { kind: 'account', account: first };
    if (kind === 'tax' && first) return { kind: 'tax', to: first as 'single' };
    if (kind === 'open' && first && second)
      return { kind: 'open', account: first as '4551', partyId: second };
    const direction = line.amountMinor < 0n ? 'paid' : 'received';
    const named =
      kind === 'named' ? new Set(namedTogether(line, context).map((item) => item.id)) : null;
    const items = [...context.positions, ...(context.customs ?? [])]
      .filter(
        (item) =>
          item.outstandingMinor > 0n &&
          item.currency === line.currency &&
          item.direction === direction &&
          (named
            ? named.has(item.id)
            : kind === 'item'
              ? item.id === first
              : kind === 'oldest' && item.partyId === first && item.date <= line.bookingDate),
      )
      .sort(byAge);
    let rest = amount;
    const allocations = [];
    for (const item of items) {
      if (rest === 0n) break;
      const minor = item.outstandingMinor < rest ? item.outstandingMinor : rest;
      allocations.push({ openItem: item.id, minor });
      rest -= minor;
    }
    return rest === 0n && allocations.length ? { kind: 'settle', allocations } : null;
  }

  /** Whether choosing a value books the candidate it stands for: money of one partner, all of it. */
  private offers(value: string, booking: Booking, line: BankLine, context: MatchContext) {
    if (booking.kind !== 'settle') return true;
    const partners = new Set(
      [...context.positions, ...(context.customs ?? [])]
        .filter((item) => booking.allocations.some((part) => part.openItem === item.id))
        .map((item) => item.partyId),
    );
    return partners.size === 1 && this.answered(value, line, context) !== null;
  }

  private async askMovement(
    run: Run,
    line: BankLine,
    match: Extract<Match, { outcome: 'ask' }>,
    context: Awaited<ReturnType<Preparation['context']>>,
    {
      batch,
      unknown,
    }: {
      /** The payment of a batch it is about, and whether the batch pays salaries. */
      batch?: { part: number; pay: boolean };
      /** One of the entry's payments went to nobody the books know, maybe as pay: amounts beside
       * the entry's total, which every reader sees, would tell it. */
      unknown?: boolean;
    } = {},
  ) {
    const paid = line.amountMinor < 0n;
    const partners = partnersOf(line, context).ids;
    const numbers = new Map(context.documents.map((item) => [item.id, item.number]));
    const names = new Map(
      (
        await this.accounts(
          run,
          match.candidates.flatMap((item) => ('account' in item ? [item.account] : [])),
        )
      ).map((row) => [row.code, row.name]),
    );
    const options = new Map<string, Choice>();
    for (const booking of match.candidates) {
      const value = this.valueOf(booking, line, context);
      // Offered is only what choosing it books: not what several partners are owed, which no value
      // says, nor what the money does not fit.
      if (!value || !this.offers(value, booking, line, context)) continue;
      const party = (id: string) => short(context.names.get(id) ?? 'un salariat', 80);
      let label: string;
      if (booking.kind === 'account')
        label = accountLabel({
          code: booking.account,
          name: names.get(booking.account) ?? 'Contul',
        });
      else if (booking.kind === 'tax')
        label =
          booking.to === 'single'
            ? 'Impozite și contribuții către ANAF (contul unic)'
            : `Plată pentru: ${taxNames(booking.to)}`;
      else if (booking.kind === 'open')
        label = run.single
          ? // 4551 holds a PFA's, II's or IF's own holder's money, which is no loan.
            `Bani aduși în activitate de titular, ${party(booking.partyId)} (${booking.account})`
          : `Împrumut acordat societății de ${party(booking.partyId)} (${booking.account})`;
      else {
        const customs = context.customs?.find(
          (position) => position.id === booking.allocations[0]!.openItem,
        );
        const item =
          customs ??
          context.positions.find((position) => position.id === booking.allocations[0]!.openItem)!;
        const number = item.documentId ? numbers.get(item.documentId) : undefined;
        label = value.startsWith('named:')
          ? `Facturile indicate în textul plății, ${party(item.partyId)}${unknown ? '' : `, în total ${formatMoney(abs(line.amountMinor), line.currency)} ${line.currency}`}`
          : booking.allocations.length > 1
            ? `Sumele nedecontate cu ${party(item.partyId)}, în ordinea scadenței`
            : // What an employee is owed is pay, which not every reader may see.
              /^42/.test(item.account) || !context.names.has(item.partyId)
              ? `${/^421/.test(item.account) ? 'Salariu de plată' : 'Sumă datorată unui salariat'}, din ${romanianDate(item.date)} (${item.account})`
              : `${number ? `Factura ${short(maskCnpText(number), 60)}` : customs ? 'Datorie în vamă' : 'Sumă nedecontată'} din ${romanianDate(item.date)}, ${party(item.partyId)}${unknown ? '' : `, rest ${formatMoney(item.outstandingMinor, item.currency)} ${item.currency}`}${number && item.due ? `, scadentă la ${romanianDate(item.due)}` : ''}${number ? '' : ` (${item.account})`}`;
      }
      options.set(value, { value, label: short(label, 200) });
      if (options.size >= maxOptions - 2) break;
    }
    // Money before its invoice is an advance, which the engine does not book from the bank.
    if (
      (match.reasons.some((reason) =>
        ['nothing_open', 'excess', 'unknown_document'].includes(reason),
      ) ||
        (batch && !batch.pay && !options.size)) &&
      // Banknotes, a loan and pay are no advance for an invoice, nor is money of a lender or an
      // employee.
      !context.positions.some(
        (item) => /^(?:4551|42)/.test(item.account) && partners.has(item.partyId),
      ) &&
      // Nor is a supplier's money coming back an advance from a customer.
      !(
        batch &&
        !paid &&
        (match.reasons.includes('other_direction') ||
          context.documents.some(
            (item) => item.direction === 'paid' && !!item.partyId && partners.has(item.partyId),
          ))
      ) &&
      !says.cash(line.text) &&
      !says.loan(line.text) &&
      !says.salary(line.text)
    )
      options.set('advance', {
        value: 'advance',
        label: paid ? 'Avans plătit, urmează factura' : 'Avans încasat, urmează factura',
      });
    if (batch && !options.size)
      options.set(
        'unbooked',
        batch.pay
          ? { value: 'payroll', label: 'Salariu care nu este încă înregistrat' }
          : { value: 'later', label: 'Sumă care nu este încă înregistrată' },
      );
    const day = `${romanianDate(line.bookingDate)}${context.ordinals.get(line.id) ?? ''}`;
    const what = batch
      ? `${paid ? 'plata' : 'încasarea'} nr. ${batch.part} din lotul bancar din ${day}`
      : `${paid ? 'plata' : 'încasarea'} bancară din ${day}`;
    await this.ask(
      run,
      { kind: 'movement', id: line.id },
      `Ce reprezintă ${what}?${match.reasons.includes('new_account') ? ' Atenție: contul în care s-a plătit nu este printre cele cunoscute ale furnizorului.' : ''}${match.reasons.includes('account_unread') ? ' Atenție: extrasul indică pentru beneficiar un cont care nu a putut fi citit.' : ''}${match.reasons.includes('unknown_payee') ? ' Atenție: contul în care s-a plătit nu este printre cele cunoscute ale salariaților.' : ''}`,
      [...options.values(), other].map((option) =>
        batch ? { ...option, value: `part:${batch.part}:${option.value}` } : option,
      ),
      batch ? [...new Set([...match.reasons, 'batch'])] : match.reasons,
    );
  }

  // The month's end

  /** The months to look at: ended, after the last closed one, from the first entry's. */
  private async endedMonths(run: Run) {
    const [first] = await this.db.read((tx) =>
      tx.all<{ month: string | null }>(
        sql`select min(period) as month from acc_entries where company_id = ${run.companyId}`,
      ),
    );
    if (!first?.month) return [];
    const last = addMonths(run.today.slice(0, 7) as Month, -1);
    let month = (run.closed ? addMonths(run.closed as Month, 1) : first.month) as Month;
    const oldest = addMonths(last, 1 - monthsBack);
    if (month < oldest) month = oldest;
    const months: Month[] = [];
    for (; month <= last; month = addMonths(month, 1)) months.push(month);
    return months;
  }

  private async monthEnds(run: Run, unbooked: ReadonlyMap<string, string>) {
    const months = await this.endedMonths(run);
    if (!months.length) return;
    const windows = await this.db.read((tx) =>
      tx
        .select({ from: spvSyncWindows.from, to: spvSyncWindows.to })
        .from(spvSyncWindows)
        .where(eq(spvSyncWindows.companyId, run.companyId)),
    );
    const unposted = await this.db.read((tx) =>
      tx.all<{ date: string; minor: number | bigint }>(sql`
        select m.booking_date as date, m.amount_minor as minor from acc_bank_movements m
        where m.company_id = ${run.companyId} and not exists (select 1 from acc_proposals p
          join acc_entries e on e.company_id = p.company_id and e.proposal_id = p.id
          where p.company_id = m.company_id and p.subject_key = 'movement:' || m.id
            and ${entryStands('e')})`),
    );
    const authorityId = await this.authority(run);
    const [deferred] = await this.db.read((tx) =>
      tx.all(sql`
        select 1 from acc_open_items where company_id = ${run.companyId}
          and kind in ('deferral.expense', 'deferral.revenue') limit 1`),
    );
    // A step's next month waits for the posting of the one before, which it is computed on.
    const stopped = new Set<string>();
    const step = async (
      treatment: string,
      subject: string,
      input: () => Promise<unknown>,
      needs: { documents?: boolean; transmitted?: boolean; bank?: boolean; authority?: boolean },
      from: LocalDate,
      to: LocalDate,
    ) => {
      if (stopped.has(treatment) || (run.single && singleEntryExcluded[treatment])) return;
      const held = await this.db.read((tx) =>
        tx.all<{ posted: number | bigint }>(sql`
          select exists (select 1 from acc_entries e where e.company_id = p.company_id
            and e.proposal_id = p.id) as posted
          from acc_proposals p where p.company_id = ${run.companyId}
            and p.subject_key = ${subject} and ${holdsSubject('p')}`),
      );
      if (held.length) {
        if (!Number(held[0]!.posted)) stopped.add(treatment);
        return;
      }
      if (this.full(run)) return;
      const waits: string[] = [];
      if (needs.documents && [...unbooked.values()].some((date) => date <= to))
        waits.push('documents');
      // A document of the month arrives until the term for transmitting it ends, or a person says
      // that none is missing.
      const complete = needs.transmitted ? await this.complete(run, to) : null;
      if (needs.documents && !complete?.confirmed) {
        if (needs.transmitted && (!complete?.last || run.today <= complete.last))
          waits.push('transmission');
        if (
          windows.length &&
          !covered(
            windows,
            bucharestMidnight(from),
            bucharestMidnight(addDays(complete?.last ?? to, 1)),
          )
        )
          waits.push('spv');
      }
      if (needs.bank && unposted.some((row) => row.date >= from && row.date <= to))
        waits.push('bank');
      if (needs.authority && !authorityId) waits.push('authority');
      if (waits.length) {
        run.result.waiting.push({ subject, reasons: waits });
        stopped.add(treatment);
        if (waits.includes('authority')) await this.askAuthority(run);
        else if (complete && waits.every((wait) => wait === 'transmission' || wait === 'spv'))
          await this.askComplete(run, to);
        return;
      }
      const outcome = await this.propose(run, subject, treatment, await input(), ['month_end']);
      const last = run.result.left.at(-1);
      // Nothing to do in this month is no news.
      if (outcome === 'left' && last?.reasons.some((code) => nothing.has(code)))
        run.result.left.pop();
      else stopped.add(treatment);
    };
    for (const month of months) {
      const from = `${month}-01` as LocalDate;
      const to = monthEnd(month);
      // Single-entry books deduct the year's fiscal depreciation in the Registrul de evidență
      // fiscală, from the assets' cards: a month's is booked only for an asset that leaves.
      if (!run.single)
        await step(
          'assets.depreciate',
          `depreciation:${month}`,
          () => Promise.resolve({ month }),
          {},
          from,
          to,
        );
      if (deferred)
        await step(
          'deferrals.release',
          `deferrals-release:${month}:1`,
          () => Promise.resolve({ month }),
          // An invoice of the month may defer more.
          { documents: true },
          from,
          to,
        );
      const period = vatPeriodOf(run.loaded, to);
      const quarter = `${month.slice(0, 4)}-Q${Math.ceil(Number(month.slice(5)) / 3)}`;
      const quarterEnd = Number(month.slice(5)) % 3 === 0;
      const quarterStart = `${addMonths(month, -2)}-01` as LocalDate;
      if (
        profileAt(run.loaded, 'vat.status', to) === 'normal_vat' &&
        (period === month || quarterEnd) &&
        (await this.moved(run, ['442'], null, to))
      )
        await step(
          'vat.settle',
          `vat.settle:${period}:1`,
          async () => ({
            period,
            date: to,
            authorityId,
            evidenceId: await this.note(run, period),
          }),
          {
            documents: true,
            transmitted: true,
            // Under VAT on collection the money decides what is chargeable.
            bank: profileAt(run.loaded, 'vat.cash', to) === 'yes',
            authority: true,
          },
          period === month ? from : quarterStart,
          to,
        );
      if (
        quarterEnd &&
        profileAt(run.loaded, 'income_tax', to) === 'micro' &&
        // Revenue, or discounts received (609).
        (await this.moved(run, ['7', '609'], quarterStart, to))
      )
        await step(
          'tax.micro',
          `micro:${quarter}:1`,
          () => Promise.resolve({ quarter, date: to, authorityId }),
          // Money nobody explained yet may be revenue.
          { documents: true, transmitted: true, bank: true, authority: true },
          quarterStart,
          to,
        );
    }
  }

  private completeQuestion(to: LocalDate) {
    return `Au ajuns în registre toate documentele emise și primite până la ${romanianDate(to)}?`;
  }

  /** Whether the documents to a day are all in: a person said so (`confirmed`), or the term for
   * transmitting them, whose last day this gives, has passed. */
  private async complete(run: Run, to: LocalDate) {
    const question = this.completeQuestion(to);
    const said = (await this.asked(run, { kind: 'company', id: run.companyId }))
      .filter(
        (item) =>
          item.answer &&
          item.askedBy === SYSTEM_PRINCIPAL &&
          (JSON.parse(item.params) as { question: string }).question === question,
      )
      .at(-1);
    return {
      confirmed: !!said && (JSON.parse(said.answer!) as { value: string }).value === 'complete',
      answered: !!said,
      last: await this.db.read((tx) => this.transmittedBy(tx, run, to)),
    };
  }

  private async askComplete(run: Run, to: LocalDate) {
    if (this.full(run) || (await this.complete(run, to)).answered) return;
    await this.ask(
      run,
      { kind: 'company', id: run.companyId },
      this.completeQuestion(to),
      [
        { value: 'complete', label: 'Da, sunt toate; se pot propune TVA și impozitul perioadei' },
        { value: 'incomplete', label: 'Nu, mai aștept documente' },
      ],
      ['transmission'],
    );
  }

  /** Whether anything was posted on accounts (by their first digits) to a day, from another. */
  private async moved(run: Run, accounts: string[], from: LocalDate | null, to: LocalDate) {
    const [row] = await this.db.read((tx) =>
      tx.all(sql`
        select 1 from acc_lines l join acc_entries e on e.company_id = l.company_id
          and e.id = l.entry_id
        where l.company_id = ${run.companyId} and e.date between ${from ?? ''} and ${to}
          and (${sql.join(
            accounts.map((account) => sql`l.account like ${`${account}%`}`),
            sql` or `,
          )}) limit 1`),
    );
    return !!row;
  }

  /** The note a VAT settlement cites: that the engine computes it from the VAT registers. One per
   * period, however often it is prepared; the figures are the proposal's. */
  private async note(run: Run, period: string) {
    const filename = `regularizare-tva-${period}.json`;
    const [kept] = await this.db.read((tx) =>
      tx
        .select({ id: evidence.id })
        .from(evidence)
        .where(
          and(
            eq(evidence.companyId, run.companyId),
            eq(evidence.filename, filename),
            eq(evidence.createdBy, SYSTEM_PRINCIPAL),
          ),
        )
        .limit(1),
    );
    if (kept) return kept.id;
    const { id } = await this.commands.run(
      run.actor,
      this.commands.ids(),
      'books.prepare.note',
      { period },
      'write',
      async (tx) => ({
        id: await keepStatement(
          tx,
          this.objects,
          this.commands,
          run.actor,
          filename,
          (evidenceId) => ({
            schema: 'xfactura.vatSettlementNote@1',
            noteId: evidenceId,
            period,
            basis: 'Jurnalele de TVA ale perioadei, așa cum sunt înregistrate.',
          }),
        ),
      }),
    );
    return id;
  }
}

/** Whether an event may let something be prepared. The engine's own proposals and questions do
 * not, but what a policy posted does. */
function triggers(event: AuditEvent) {
  if (event.actorId === SYSTEM_PRINCIPAL) return event.operation === 'policies.applied';
  return (
    mayChangeBooks(event.operation) ||
    ['proposals.withdraw', 'questions.withdraw', 'automation.resume'].includes(event.operation)
  );
}

const taxNames = (type: string) => taxTypeLabels[type as keyof typeof taxTypeLabels] ?? type;

/** By partner, the words of the movements that settled its items, each with the account the last
 * one settled: none (`''`) where it took several, or something else. */
function learnedOf(
  settled: readonly { line: BankLine; partyId: string | null; account: string }[],
  context: Pick<MatchContext, 'ownAccounts' | 'ownTaxId' | 'parties'>,
) {
  const learned = new Map<string, Map<string, string>>();
  for (const { line, partyId, account } of settled) {
    // One booked to an account alone names no partner: its counterparty tells.
    const partners = partyId ? [partyId] : [...partnersOf(line, context).ids];
    for (const id of partners) {
      const words = learned.get(id) ?? new Map<string, string>();
      learned.set(id, words);
      for (const word of wordsIn(line.text)) words.set(word, account);
    }
  }
  return learned;
}

/** What tells a movement from the day's others of its direction, where there are more: its account,
 * when they are of several, and its place among that account's, in the order they are listed. */
function ordinalsOf(
  lines: ReadonlyMap<string, { line: BankLine; treasury: string }>,
  accounts: ReadonlyMap<string, string>,
) {
  const days = new Map<string, Map<string, string[]>>();
  for (const { line, treasury } of [...lines.values()].sort((a, b) =>
    a.line.id < b.line.id ? -1 : 1,
  )) {
    const key = `${line.bookingDate}/${line.amountMinor < 0n}`;
    const day = days.get(key) ?? new Map<string, string[]>();
    days.set(key, day.set(treasury, [...(day.get(treasury) ?? []), line.id]));
  }
  const told = new Map<string, string>();
  for (const day of days.values())
    for (const [treasury, ids] of day)
      for (const [at, id] of ids.entries()) {
        const parts = [
          ...(day.size > 1 ? [`contul „${accounts.get(treasury) ?? treasury}”`] : []),
          ...(ids.length > 1
            ? [`${at ? `a ${at + 1}-a` : 'prima'} din acea zi, în ordinea din listă`]
            : []),
        ];
        if (parts.length) told.set(id, ` (${parts.join(', ')})`);
      }
  return told;
}

/** The answers a read set holds, for comparing what two versions rely on. */
const answersOf = (readSet: readonly ReadSetEntry[]) =>
  readSet
    .flatMap((entry) => (entry.kind === 'answer' ? [`${entry.id}/${entry.version}`] : []))
    .sort()
    .join();

/** A text a question may give to everyone who reads it: without CNPs, and null when it names an
 * employee. */
function publicText(text: string, staff: readonly (readonly string[])[]) {
  return !text || staff.some((name) => namesEmployee(text, name)) ? null : maskCnpText(text);
}

/** What an invoice's body says for comparing it with another: its net, currency and lines. */
function factsOf(body: string) {
  const { totals, currency, lines } = JSON.parse(body) as {
    totals?: { net?: string };
    currency?: string;
    lines?: { description?: string }[];
  };
  return {
    net: totals?.net === undefined ? null : abs(parseMoney(totals.net, currency ?? 'RON')),
    currency: currency ?? null,
    lines: (lines ?? []).map((line) => line.description ?? ''),
  };
}
