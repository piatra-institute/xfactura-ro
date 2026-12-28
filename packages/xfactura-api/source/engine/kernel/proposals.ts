import { and, asc, desc, eq, gte, inArray, isNull, notExists, sql } from 'drizzle-orm';
import { z, ZodError } from 'zod';
import { DomainError, requireCondition } from 'xfactura-core/errors';
import { canonical, derivedId, hashOf } from 'xfactura-core/hash';
import {
  effectTotals,
  financialYearOf,
  profileAt,
  validateEffect,
  type AnswerRecord,
  type Effect,
  type Issue,
  type JsonValue,
  type Loaded,
  type PostedEntry,
  type ReadSetEntry,
  type Treatment,
} from 'xfactura-core/kernel';
import { questionKind } from 'xfactura-core/questions/kinds';
import { booksSystemOf, singleEntryExcluded } from 'xfactura-core/ro/entity';
import { mismatchesWithoutPay } from 'xfactura-core/ro/payroll/stated';
import type { CreditInput } from 'xfactura-core/ro/treatments/invoices';
import { settledSince } from 'xfactura-core/ro/texts';
import type { GeneralJournalInput } from 'xfactura-core/ro/treatments/ledger';
import { periodName, vatPeriodEnd } from 'xfactura-core/ro/vat-periods';
import {
  inSpecialReturn,
  regularizeVat,
  type VatFilings,
} from 'xfactura-core/ro/vat-regularization';
import {
  RuleContext,
  RuleGapError,
  type ParameterRegister,
  type UseMode,
} from 'xfactura-core/rules';
import { closingIssue } from 'xfactura-core/ro/treatments/mixed-closing';
import { effectFingerprint } from 'xfactura-core/templates';
import { bucharestDate, type LocalDate } from 'xfactura-core/time';
import type { Transaction } from '../db/database';
import {
  approvals,
  documents,
  entries,
  lines,
  periodEvents,
  profileFacts,
  proposalChecks,
  proposals,
  proposalVersions,
  questionAnswers,
  questions,
  withdrawals,
  type Role,
} from '../db/schema';
import { appendAudit, type Access, type Actor, type Commands } from './commands';
import {
  cnpMask,
  cnpsIn,
  entryTextKeys,
  healthClasses,
  maskCnpText,
  maskCnps,
  asksAboutCnp,
  openAnswer,
  payClasses,
  payPayment,
  personnelAccount,
  requirePersonal,
  salaryPayment,
  sickClaimWithoutHealth,
  singlePayroll,
  withoutPersons,
  type Seal,
} from './personal';
import { originalIssue, withOriginal } from './credit-original';
import { reversalOrderIssues } from './reversal-order';
import { salarySubject, salarySubjects } from './salaries';
import { hashedClasses } from './withheld-hashes';
import {
  requireActiveApprover,
  requireSegregated,
  segregationOn,
  type Segregation,
  type Work,
} from './controls';
import { SYSTEM_PRINCIPAL } from './principals';
import {
  documentBookingRows,
  firstOrdinaryEntry,
  holdsSubject,
  standingOpening,
  standingTaxOpenings,
  writeEntry,
} from './ledger';
import { closedMonths } from './periods';
import {
  contradictedReturns,
  filedVatReturnMessage,
  lockedPeriodMessage,
  lockedSpecialMessage,
  specialStornoIssues,
  undeclaredStornoIssues,
  regularizationIssues,
  filedContents,
  doubtfulStorno,
  vatFilings,
} from './vat-returns';
import { taxPeriodLock } from './tax-locks';
import { booksOpened, filedReturnQuestion } from './vat-before-opening';
import {
  bookedPositionsById,
  createdPositions,
  cnpsOfProposals,
  positionAccess,
  proposalTexts,
  unavailablePosition,
} from './position-reads';
import { loadAccounts, loadState, mergeStates } from './state';
import { auditHead } from './events';
import { rootOf, sourceReview } from './sources';
import {
  viewEffect,
  type PreviewEffect,
  type ProposalChange,
  type ProposalRead,
  type ProposalView,
  type ReadEffect,
  type StoredEffect,
} from './views';
import type { PostingPolicies } from './policies';

const assurance: Record<string, UseMode> = {
  preview: 'preview',
  shadow: 'shadow',
  live: 'posting',
};

const positionId = z.uuid();

/** What a proposal relies on beyond the books: the questions whose answers it cites, and the
 * template that made its input (by id; the version kept is the template's current one). */
export type BasisInput = {
  answers: string[];
  template?: string | undefined;
  /** Why the engine prepared the version (core bank/reasons): only its own code gives them. */
  reasons?: readonly string[] | undefined;
};
export type TemplateRef = { id: string; version: number };
export type Basis = { answers: string[]; template?: TemplateRef; reasons?: string[] };

/** The basis a version keeps: its answers' questions, sorted and once each, and the template;
 * with the engine's reasons for a version it prepared; null without any. */
export function basisOf(
  input:
    { answers?: string[] | undefined; reasons?: readonly string[] | undefined } | null | undefined,
  template?: TemplateRef | null,
): Basis | null {
  const answers = [...new Set(input?.answers ?? [])].sort();
  const reasons = input?.reasons ?? [];
  if (!answers.length && !template && !reasons.length) return null;
  return {
    answers,
    ...(template ? { template } : {}),
    ...(reasons.length ? { reasons: [...reasons] } : {}),
  };
}

/** What the templates tell proposals: a template's current version, and whether an input is
 * what a version makes of its document or movement while the template stands. */
export interface TemplateSource {
  current(tx: Transaction, companyId: string, templateId: string): Promise<TemplateRef | null>;
  conforms(
    tx: Transaction,
    companyId: string,
    template: TemplateRef,
    treatmentId: string,
    input: unknown,
  ): Promise<boolean>;
  /** The questions whose answers that hold a template version relies on (a vehicle's use): a
   * proposal citing the template cites them too. */
  answers(tx: Transaction, companyId: string, template: TemplateRef): Promise<string[]>;
}

/** The input a version stored, read by its treatment's schema of today. One that a later schema no
 * longer reads is as stale as one whose books moved: the proposal is revised. */
function storedInput(treatment: Treatment, row: { input: string }): unknown {
  const parsed = treatment.input.safeParse(JSON.parse(row.input));
  // The fields alone, never what they hold.
  if (!parsed.success)
    console.warn('Stored proposal input no longer reads', {
      treatment: treatment.id,
      fields: parsed.error.issues.flatMap((issue) =>
        issue.code === 'unrecognized_keys'
          ? issue.keys.map((key) => [...issue.path, key].join('.'))
          : [issue.path.join('.')],
      ),
    });
  requireCondition(
    parsed.success,
    'STALE',
    'Datele cerute de acest tratament s-au schimbat de la întocmirea propunerii. Retrageți-o și pregătiți-o din nou.',
    409,
  );
  return parsed.data;
}

/** One version a batch names: it must be the latest, unchanged, and need no acknowledgement. */
export type BatchMember = { proposalId: string; version: number; effectHash: string };
/** Where a batch member stands: `ready`, or why it cannot be approved in a batch. */
export const memberStates = [
  'ready',
  'missing',
  'superseded',
  'changed',
  'posted',
  'withdrawn',
  'blocked',
  'acknowledgement',
  'stale',
] as const;
export type MemberState = (typeof memberStates)[number];

/**
 * The answers a basis cites, each question at its latest answer: the read-set entries (empty
 * for a question without one) and the answers a treatment reads (`Loaded.answers`).
 */
export async function basisAnswers(
  tx: Transaction,
  companyId: string,
  basis: Basis | null,
  /** Opens the answers kept sealed (a month's absences) for the treatment that reads them. */
  seal?: Seal,
): Promise<{ readSet: ReadSetEntry[]; answers: Map<string, AnswerRecord> }> {
  const answers = new Map<string, AnswerRecord>();
  if (!basis?.answers.length) return { readSet: [], answers };
  const rows = await tx
    .select({
      questionId: questionAnswers.questionId,
      id: questionAnswers.id,
      seq: questionAnswers.seq,
      value: questionAnswers.value,
      evidenceId: questionAnswers.evidenceId,
      engineAt: questionAnswers.engineAt,
      kind: questions.kind,
      subjectKind: questions.subjectKind,
      subjectId: questions.subjectId,
      params: questions.params,
    })
    .from(questionAnswers)
    .innerJoin(
      questions,
      and(
        eq(questions.companyId, questionAnswers.companyId),
        eq(questions.id, questionAnswers.questionId),
      ),
    )
    .where(
      and(
        eq(questionAnswers.companyId, companyId),
        inArray(questionAnswers.questionId, basis.answers),
      ),
    );
  const latest = new Map<string, (typeof rows)[number]>();
  for (const row of rows)
    if ((latest.get(row.questionId)?.seq ?? 0) < row.seq) latest.set(row.questionId, row);
  for (const [questionId, row] of latest)
    answers.set(questionId, {
      questionId,
      answerId: row.id,
      kind: row.kind,
      subject: { kind: row.subjectKind, id: row.subjectId },
      params: JSON.parse(row.params) as JsonValue,
      value: openAnswer(seal, companyId, row.kind, JSON.parse(row.value)) as JsonValue,
      evidenceId: row.evidenceId,
      // The engine's time of the answer, never the database's: no treatment decides on wall
      // time. An answer recorded before the engine kept it counts as the earliest.
      answeredAt: new Date(row.engineAt ?? 0).toISOString(),
    });
  return {
    readSet: basis.answers.map((questionId) => ({
      kind: 'answer' as const,
      id: questionId,
      version: latest.get(questionId)?.id ?? '',
    })),
    answers,
  };
}

/** The read-set entries of a basis: each question, at its latest answer (empty without one). */
export async function answerReads(
  tx: Transaction,
  companyId: string,
  basis: Basis | null,
): Promise<ReadSetEntry[]> {
  return (await basisAnswers(tx, companyId, basis)).readSet;
}

export interface Evaluated {
  effect: Effect | null;
  issues: Issue[];
  readSet: ReadSetEntry[];
  rules: { mode: UseMode; used: { id: string; status: string; attestationId?: string }[] };
  rulesHash: string;
  effectHash: string;
  blocking: boolean;
}

/** The prefix of the references a preview gives what an effect would create: never an id, so
 * nothing can be booked against one, and never equal to one the engine assigns. */
export const provisionalPrefix = 'provisional:';

/**
 * Replaces the refs a treatment used for new open items, stock layers and schedules with stable
 * ids derived from the proposal; for a preview (`proposalId` null), with provisional references
 * (`provisional:<kind>:<ref>`) that are no identifier at all.
 */
function resolveRefs(effect: Effect, proposalId: string | null): Effect {
  const name = (kind: 'openItem' | 'stockLayer' | 'schedule', ref: string) =>
    proposalId === null ? `${provisionalPrefix}${kind}:${ref}` : derivedId(proposalId, kind, ref);
  const items = new Map(effect.openItems.map((item) => [item.ref, name('openItem', item.ref)]));
  const resolve = (reference: string | undefined) =>
    reference === undefined ? undefined : (items.get(reference) ?? reference);
  const layers = new Map(
    (effect.stockLayers ?? []).map((layer) => [layer.ref, name('stockLayer', layer.ref)]),
  );
  return {
    ...effect,
    // effect@2 only: an effect without them keeps neither key, so it hashes as before.
    ...(effect.stockLayers
      ? {
          stockLayers: effect.stockLayers.map((layer) => ({
            ...layer,
            ref: layers.get(layer.ref)!,
          })),
        }
      : {}),
    ...(effect.stockMoves
      ? {
          stockMoves: effect.stockMoves.map((move) => ({
            ...move,
            layer: layers.get(move.layer) ?? move.layer,
          })),
        }
      : {}),
    lines: effect.lines.map((line) =>
      line.openItem === undefined ? line : { ...line, openItem: resolve(line.openItem)! },
    ),
    openItems: effect.openItems.map((item) => ({ ...item, ref: items.get(item.ref)! })),
    schedules: effect.schedules.map((schedule) => ({
      ...schedule,
      ref: schedule.version === 1 ? name('schedule', schedule.ref) : schedule.ref,
      openItem: resolve(schedule.openItem)!,
    })),
  };
}

const provisional = (id: string | undefined) => id?.startsWith(provisionalPrefix) === true;
const marked = <T extends object>(item: T, ...ids: (string | undefined)[]) =>
  ids.some(provisional) ? { ...item, provisional: true as const } : item;

/** A preview's effect with what it would create marked `provisional: true`: the open items,
 * stock layers and schedules it names by a provisional reference, and the lines and moves that
 * name one. */
export function markProvisional(effect: ReadEffect): PreviewEffect {
  return {
    ...effect,
    lines: effect.lines.map((line) => marked(line, line.openItem)),
    openItems: effect.openItems.map((item) => marked(item, item.id)),
    schedules: effect.schedules.map((schedule) => marked(schedule, schedule.id, schedule.openItem)),
    ...(effect.stockLayers
      ? { stockLayers: effect.stockLayers.map((layer) => marked(layer, layer.id)) }
      : {}),
    ...(effect.stockMoves
      ? { stockMoves: effect.stockMoves.map((move) => marked(move, move.layer)) }
      : {}),
  };
}

/** Lines' totals per currency in minor units, as integer strings (`effectTotals`). */
const totalsView = (lines: Pick<Effect, 'lines'>['lines']) =>
  effectTotals({ lines }).map((total) => ({
    currency: total.currency,
    debit: total.debit.toString(),
    credit: total.credit.toString(),
    difference: total.difference.toString(),
  }));

function accountCodes(effect: Effect) {
  return [
    ...new Set([
      ...effect.lines.map((line) => line.account),
      ...effect.schedules.flatMap((schedule) => schedule.rows.map((row) => row.counterAccount)),
      ...(effect.stockMoves ?? []).map((move) => move.account),
    ]),
  ];
}

/** A re-evaluation of a proposal's latest version against the books as of audit `checkedSeq`. */
export interface ProposalCheck {
  proposalId: string;
  version: number;
  checkedSeq: number;
  /** The effect hash differs: posting the version would be refused as STALE. */
  stale: boolean;
  changed: ProposalChange[];
}

/** A version the engine evaluates otherwise now, for whichever reason: the step a person has. */
export const staleEvaluation =
  'Propunerea nu mai corespunde evaluării actuale. Retrageți-o și pregătiți-o din nou.';

/** What differs between a stored version and its re-evaluation (see `proposalChange`). */
function changesOf(
  row: typeof proposalVersions.$inferSelect,
  treatment: Treatment,
  evaluated: Evaluated,
): ProposalChange[] {
  const key = (entry: ReadSetEntry) => `${entry.kind}/${entry.id}`;
  const before = new Map(
    (JSON.parse(row.readSet) as ReadSetEntry[]).map((entry) => [key(entry), entry]),
  );
  const after = new Map(evaluated.readSet.map((entry) => [key(entry), entry]));
  const changes: ProposalChange[] = [];
  for (const [id, entry] of after) {
    const previous = before.get(id);
    if (previous?.version !== entry.version)
      changes.push({
        kind: entry.kind,
        id: entry.id,
        before: previous?.version ?? null,
        after: entry.version,
      });
  }
  for (const [id, entry] of before)
    if (!after.has(id))
      changes.push({ kind: entry.kind, id: entry.id, before: entry.version, after: null });
  if (row.treatmentVersion !== treatment.version)
    changes.push({
      kind: 'treatment',
      id: treatment.id,
      before: String(row.treatmentVersion),
      after: String(treatment.version),
    });
  if (row.rules !== canonical(evaluated.rules))
    changes.push({
      kind: 'rules',
      id: evaluated.rules.mode,
      before: hashOf(JSON.parse(row.rules)),
      after: hashOf(evaluated.rules),
    });
  const codes = (issues: Issue[]) =>
    issues
      .map((issue) => `${issue.severity}:${issue.code}`)
      .sort()
      .join(',') || null;
  const issuesBefore = codes(JSON.parse(row.issues) as Issue[]);
  const issuesAfter = codes(evaluated.issues);
  if (issuesBefore !== issuesAfter)
    changes.push({ kind: 'issues', id: 'codes', before: issuesBefore, after: issuesAfter });
  if (changes.length === 0)
    changes.push({
      kind: 'effect',
      id: row.proposalId,
      before: row.effectHash,
      after: evaluated.effectHash,
    });
  return changes;
}

/** Caches a check, unless one of a later version, or of the same version at a later `seq`, is
 * already cached. */
export async function saveCheck(tx: Transaction, companyId: string, check: ProposalCheck) {
  const values = {
    version: check.version,
    checkedSeq: check.checkedSeq,
    stale: check.stale,
    changed: canonical(check.changed),
  };
  await tx
    .insert(proposalChecks)
    .values({ companyId, proposalId: check.proposalId, ...values })
    .onConflictDoUpdate({
      target: [proposalChecks.companyId, proposalChecks.proposalId],
      set: { ...values, checkedAt: sql`(strftime('%Y-%m-%dT%H:%M:%fZ','now'))` },
      setWhere: sql`${proposalChecks.version} < excluded.version or (${proposalChecks.version} = excluded.version and ${proposalChecks.checkedSeq} <= excluded.checked_seq)`,
    });
}

/** The basis a stored version was evaluated with. */
const storedBasis = (row: typeof proposalVersions.$inferSelect) =>
  row.basis ? (JSON.parse(row.basis) as Basis) : null;

const block = (code: string, message: string, details?: Issue['details']): Issue => ({
  code,
  severity: 'block',
  message,
  ...(details === undefined ? {} : { details }),
});

/** The VAT periods whose return, filed outside, differs from the books, and by how much. */
export type DifferingPeriods = (
  tx: Transaction,
  companyId: string,
) => Promise<ReadonlyMap<string, bigint>>;

export class Proposals {
  private readonly treatments = new Map<string, Treatment>();
  private templates: TemplateSource | undefined;
  private differing: DifferingPeriods = async () => new Map();

  constructor(
    private readonly commands: Commands,
    private readonly register: ParameterRegister,
    private readonly policies: PostingPolicies,
    /** The engine's time: the date on which the company's controls are read. */
    private readonly clock: () => number = Date.now,
  ) {}

  private today() {
    return bucharestDate(this.clock());
  }

  /** Reads which returns filed outside differ from the books. */
  useDifferingPeriods(differing: DifferingPeriods) {
    this.differing = differing;
  }

  /** Lets a basis cite templates. */
  useTemplates(templates: TemplateSource) {
    this.templates = templates;
  }

  /**
   * The template a version cites, if its input is what the template makes: named in the basis
   * (refused unless it conforms), or kept from the previous version while the input still
   * conforms (a person's correction drops it).
   */
  private async templateBasis(
    tx: Transaction,
    companyId: string,
    treatmentId: string,
    input: unknown,
    named: string | undefined,
    previous: TemplateRef | undefined,
  ): Promise<TemplateRef | null> {
    if (named === undefined && !previous) return null;
    requireCondition(this.templates, 'TEMPLATE', 'Șabloanele nu sunt disponibile.', 404);
    if (named === undefined)
      return (await this.templates.conforms(tx, companyId, previous!, treatmentId, input))
        ? previous!
        : null;
    const current = await this.templates.current(tx, companyId, named);
    requireCondition(current, 'TEMPLATE_NOT_FOUND', 'Șablonul nu este disponibil.', 404, {
      templateId: named,
    });
    requireCondition(
      await this.templates.conforms(tx, companyId, current, treatmentId, input),
      'TEMPLATE_CONFORMANCE',
      'Datele propunerii nu sunt cele pe care șablonul le produce pentru acest document sau această mișcare.',
      409,
      { template: current },
    );
    return current;
  }

  /** The document a proposal recognizes: the one its input names (`documentId`), else its
   * declared subject's (`document:<id>`), when the company has it. */
  private async documentOf(tx: Transaction, companyId: string, subjectKey: string, input: unknown) {
    const named =
      typeof input === 'object' &&
      input !== null &&
      'documentId' in input &&
      typeof input.documentId === 'string'
        ? input.documentId
        : subjectKey.startsWith('document:')
          ? subjectKey.slice('document:'.length)
          : undefined;
    if (!named) return null;
    const [document] = await tx
      .select({ id: documents.id })
      .from(documents)
      .where(and(eq(documents.companyId, companyId), eq(documents.id, named)));
    return document?.id ?? null;
  }

  addTreatment(...treatments: Treatment[]) {
    for (const treatment of treatments) this.treatments.set(treatment.id, treatment);
  }

  treatment(id: string) {
    const treatment = this.treatments.get(id);
    requireCondition(treatment, 'TREATMENT', 'Tratamentul contabil nu este disponibil.', 404);
    return treatment;
  }

  allTreatments() {
    return [...this.treatments.values()];
  }

  /** The rules as the company's assurance mode admits them, for checks outside a treatment. */
  async ruleContext(tx: Transaction, companyId: string) {
    return new RuleContext(this.register, await this.mode(tx, companyId));
  }

  private async mode(tx: Transaction, companyId: string): Promise<UseMode> {
    const [fact] = await tx
      .select({ value: profileFacts.value })
      .from(profileFacts)
      .where(and(eq(profileFacts.companyId, companyId), eq(profileFacts.axis, 'books.assurance')))
      .orderBy(desc(profileFacts.effectiveFrom), desc(profileFacts.createdAt))
      .limit(1);
    return assurance[fact?.value ?? 'preview'] ?? 'preview';
  }

  /** The subject of the proposal that posted an entry. */
  private async subjectOf(tx: Transaction, companyId: string, entryId: string) {
    const [row] = await tx
      .select({ subject: proposals.subjectKey })
      .from(entries)
      .innerJoin(
        proposals,
        and(eq(proposals.companyId, entries.companyId), eq(proposals.id, entries.proposalId)),
      )
      .where(and(eq(entries.companyId, companyId), eq(entries.id, entryId)));
    return row!.subject;
  }

  /**
   * The storno of an operation whose VAT is in a period of before the opening, while nobody
   * recorded the return filed for it: whether that return held the operation decides which period
   * the storno changes, and once posted it can no longer be moved.
   */
  private async unstatedReturnIssues(
    tx: Transaction,
    companyId: string,
    entry: PostedEntry,
    filings: VatFilings,
  ): Promise<Issue[]> {
    const periods = [
      ...new Set(
        entry.taxEntries.flatMap(({ tax, taxPeriod, exigibility, ledgerBani }) =>
          tax === 'VAT' && taxPeriod !== null && exigibility !== null && ledgerBani !== 0n
            ? [taxPeriod]
            : [],
        ),
      ),
    ].filter((period) => !filings.has(period));
    if (!periods.length) return [];
    const opened = await booksOpened(tx, companyId);
    return periods
      .filter((period) => opened !== null && vatPeriodEnd(period) < opened)
      .map((period) => {
        const name = periodName(period);
        return block(
          'VAT_RETURN_UNSTATED',
          `Operațiunea are TVA din ${name}, de dinaintea preluării, iar decontul acelei perioade nu este înregistrat ca depus. Stornată acum, ar scădea TVA dintr-un decont care nu a cuprins-o.\nCompletați întâi, mai jos, depunerea decontului pentru ${name}. La „Toate operațiunile din decont sunt deja înregistrate în xFactura” răspundeți „Nu” dacă operațiunea nu era în acel decont. Dacă decontul nu este încă depus, stornați operațiunea după depunere.`,
          { period, question: filedReturnQuestion(period) },
        );
      });
  }

  /** Issues about where the entry would land, found before anyone approves it. */
  private async placement(
    tx: Transaction,
    companyId: string,
    effect: Effect,
    loaded: Loaded,
    filings: VatFilings,
  ) {
    const issues: Issue[] = [];
    if (!financialYearOf(loaded, effect.date))
      issues.push(block('FINANCIAL_YEAR', 'Data nu aparține unui exercițiu financiar configurat.'));
    const [period] = await tx
      .select({ kind: periodEvents.kind })
      .from(periodEvents)
      .where(
        and(eq(periodEvents.companyId, companyId), eq(periodEvents.month, effect.date.slice(0, 7))),
      )
      .orderBy(desc(periodEvents.seq))
      .limit(1);
    if (period?.kind === 'close') issues.push(block('PERIOD_CLOSED', 'Luna este închisă.'));
    else {
      // A close covers every earlier month: its balances, and every later close's built on them,
      // would miss an entry dated before it.
      const month = effect.date.slice(0, 7);
      const later = await closedMonths(tx, companyId, { after: month });
      const last = later.at(-1)?.month;
      if (last)
        issues.push(
          block(
            'LATER_CLOSED',
            `O lună ulterioară este închisă (${last}) și acoperă lunile dinaintea ei: redeschideți întâi lunile închise de după ${month} sau datați înregistrarea după ${last}.`,
            { months: later.map((item) => item.month) },
          ),
        );
    }
    const chargeable = effect.taxEntries.filter((entry) => entry.exigibility !== null);
    // The special return is the month's of the tax point, whatever the company's VAT period.
    const months = new Set(
      chargeable.filter(inSpecialReturn).map(({ taxPoint }) => taxPoint.slice(0, 7)),
    );
    for (const month of months) {
      const of = { tax: 'VAT', period: month, kind: 'D301' };
      if ((await taxPeriodLock(tx, companyId, of)).locked)
        issues.push(block('TAX_PERIOD_LOCKED', lockedSpecialMessage(month), of));
    }
    const periods = [
      // Tax not chargeable yet is in no return: a filed period does not stop it.
      ...new Set(
        chargeable
          .filter((entry) => !inSpecialReturn(entry))
          .map((entry) => `${entry.tax}/${entry.taxPeriod}`),
      ),
    ];
    for (const key of periods) {
      const [tax, taxPeriod] = key.split('/') as [string, string];
      // A return filed outside holds what its operations say it does, whatever was authorized here.
      if (taxPeriod === 'null' || (tax === 'VAT' && filings.get(taxPeriod) === 'open')) continue;
      const of = { tax, period: taxPeriod, not: 'D301' };
      if ((await taxPeriodLock(tx, companyId, of)).locked)
        issues.push(
          block('TAX_PERIOD_LOCKED', lockedPeriodMessage(taxPeriod), { tax, period: taxPeriod }),
        );
    }
    return issues;
  }

  private async openingIssue(tx: Transaction, companyId: string, documentId: string) {
    const [booking] = await tx.all<{
      entryId: string;
      number: number;
      date: string;
      documentNumber: string | null;
      documentDate: string;
    }>(
      sql`select booking.entryId, booking.number, booking.date,
        d.number as documentNumber, d.doc_date as documentDate
        from (${documentBookingRows(companyId, documentId, { openingOnly: true })}) booking
        join acc_documents d on d.company_id = ${companyId} and d.id = ${documentId}
        limit 1`,
    );
    return booking
      ? block(
          'DOCUMENT_IN_OPENING',
          `Documentul${booking.documentNumber ? ` nr. ${booking.documentNumber}` : ''} din ${booking.documentDate} a fost preluat prin nota de deschidere nr. ${booking.number} din ${booking.date}. Nu îl contabilizați din nou.`,
          { documentId, entryId: booking.entryId },
        )
      : null;
  }

  private async openingReversalIssues(
    tx: Transaction,
    companyId: string,
    entry: PostedEntry,
    date: string,
  ): Promise<Issue[]> {
    const subject = `opening:${entry.date}`;
    const general = (await standingOpening(tx, companyId, subject))?.id === entry.id;
    const takeover = await standingOpening(tx, companyId, `${subject}:assets`);
    const carry = await standingOpening(tx, companyId, `${subject}:vat`);
    const ordinary = takeover || carry ? await firstOrdinaryEntry(tx, companyId) : undefined;
    const issues: Issue[] = [];
    // The tax obligations itemized from this opening's balances: their items would keep what the
    // storno takes back.
    const itemized = general ? await standingTaxOpenings(tx, companyId, entry.date) : [];
    if (itemized.length)
      issues.push(
        block(
          'TAX_OPENING_DEPENDENCY',
          `Stornați întâi preluarea obligațiilor fiscale: ${itemized.map((item) => `nota nr. ${item.number} din ${item.date}`).join(', ')}.`,
          { entryIds: itemized.map((item) => item.id) },
        ),
      );
    // An itemization is taken back on the day the books open: dated later, the opening would hold
    // each of its obligations and the balance again until that day.
    if (
      entry.date !== date &&
      (await standingTaxOpenings(tx, companyId, entry.date)).some((item) => item.id === entry.id)
    )
      issues.push(
        block(
          'TAX_OPENING_REVERSAL_DATE',
          `Stornați preluarea obligațiilor fiscale la data deschiderii (${entry.date}).`,
        ),
      );
    if (takeover && (general || takeover.id === entry.id)) {
      // On the general opening both late refusals name the same remedy, a correcting entry.
      if (ordinary)
        issues.push(
          block(
            'ASSET_TAKEOVER_LATE',
            general
              ? `Nota generală de deschidere nu mai poate fi stornată: de ea depinde nota de preluare a mijloacelor fixe nr. ${takeover.number} din ${takeover.date}, care nu se mai poate storna după nota nr. ${ordinary.number} din jurnalul ${ordinary.journalCode}, din data de ${ordinary.date}. Corectați soldurile preluate printr-o înregistrare curentă.`
              : `Preluarea mijloacelor fixe nu mai poate fi stornată după nota nr. ${ordinary.number} din jurnalul ${ordinary.journalCode}, din data de ${ordinary.date}. Reconstituiți registrele de la deschidere într-o companie nouă, cu toate fișele incluse în preluare.`,
          ),
        );
      else if (general)
        issues.push(
          block(
            'ASSET_TAKEOVER_DEPENDENCY',
            'Stornați întâi preluarea mijloacelor fixe din această balanță.',
          ),
        );
      else if (date !== entry.date)
        issues.push(
          block(
            'ASSET_TAKEOVER_REVERSAL_DATE',
            'Stornați preluarea mijloacelor fixe la data deschiderii.',
          ),
        );
    }
    // Once the first ordinary entry exists the carry can no longer be reversed, so neither can
    // the general opening it depends on: what remains is a correcting entry.
    if (carry && general)
      issues.push(
        block(
          'VAT_CARRY_DEPENDENCY',
          ordinary
            ? `Nota generală de deschidere nu mai poate fi stornată: de ea depinde nota de preluare a TVA nr. ${carry.number} din ${carry.date}, care nu se mai poate storna după nota nr. ${ordinary.number} din jurnalul ${ordinary.journalCode}, din data de ${ordinary.date}. Corectați soldurile preluate printr-o înregistrare curentă.`
            : `Stornați întâi nota de preluare a TVA nr. ${carry.number} din ${carry.date}.`,
        ),
      );
    if (carry?.id === entry.id) {
      if (ordinary)
        issues.push(
          block(
            'VAT_CARRY_REVERSAL_LATE',
            `Preluarea TVA nu mai poate fi stornată după nota nr. ${ordinary.number} din jurnalul ${ordinary.journalCode}, din data de ${ordinary.date}. Pentru a corecta preluarea, reconstituiți registrele de la deschidere într-o companie nouă.`,
          ),
        );
      else if (date !== entry.date)
        issues.push(
          block('VAT_CARRY_REVERSAL_DATE', 'Stornați preluarea TVA la data deschiderii.'),
        );
      // The replacement is refused after the first ordinary entry, like the storno itself.
      else
        issues.push({
          code: 'VAT_CARRY_REPLACEMENT',
          severity: 'ack',
          message:
            'După stornare, contabilizați noua preluare a TVA înaintea oricărei înregistrări curente: după prima înregistrare curentă, preluarea TVA nu mai poate fi contabilizată.',
        });
    }
    return issues;
  }

  /**
   * A retail opening is an ordinary entry: after it neither the VAT carry nor the fixed-asset
   * takeover can be posted. Before the first ordinary entry it warns while the standing general
   * opening of the first financial year holds a balance one of them takes over and that part does
   * not stand: 473, where the handover nets the balances the carry opens (MIGRATION.md), for the
   * carry; 21x and 28x, which the takeover reads (`assetOpening`), for the fixed assets. After
   * that entry both parts are refused anyway and the warning would only change the hash.
   */
  private async retailOpeningIssue(
    tx: Transaction,
    companyId: string,
    loaded: Loaded,
  ): Promise<Issue | null> {
    const year = loaded.years.find((item) => item.kind === 'financial');
    if (!year) return null;
    const subject = `opening:${year.from}`;
    const general = await standingOpening(tx, companyId, subject);
    if (!general) return null;
    const held = (
      await tx
        .select({
          account: lines.account,
          bani: sql<bigint>`sum(case ${lines.side} when 'D' then ${lines.bani} else -${lines.bani} end)`.mapWith(
            BigInt,
          ),
        })
        .from(lines)
        .where(and(eq(lines.companyId, companyId), eq(lines.entryId, general.id)))
        .groupBy(lines.account)
        .orderBy(asc(lines.account))
    )
      .filter((row) => row.bani !== 0n)
      .map((row) => row.account);
    const named = (accounts: string[]) =>
      accounts.length === 1
        ? `contul ${accounts[0]}`
        : `conturile ${accounts.slice(0, -1).join(', ')} și ${accounts.at(-1)}`;
    const parts: { name: string; accounts: string[] }[] = [];
    const vat = held.filter((account) => account === '473' || account.startsWith('473.'));
    if (vat.length && !(await standingOpening(tx, companyId, `${subject}:vat`)))
      parts.push({ name: 'TVA la încasare de preluat', accounts: vat });
    const assets = held.filter((account) => /^2[18]/.test(account));
    if (assets.length && !(await standingOpening(tx, companyId, `${subject}:assets`)))
      parts.push({ name: 'mijloace fixe', accounts: assets });
    if (!parts.length || (await firstOrdinaryEntry(tx, companyId))) return null;
    const one = parts.length === 1;
    return {
      code: 'RETAIL_OPENING_ORDER',
      severity: 'ack',
      message: `Dacă nota generală de deschidere cuprinde ${parts.map((part) => `${part.name} (${named(part.accounts)})`).join(' sau ')}, contabilizați întâi ${one ? 'această preluare' : 'aceste preluări'}: după preluarea mărfurilor la preț cu amănuntul nu mai ${one ? 'poate fi contabilizată' : 'pot fi contabilizate'}.`,
      details: { accounts: parts.flatMap((part) => part.accounts) },
    };
  }

  /** Evaluates a treatment for a proposal: deterministic for the same input and state. A preview
   * of a subject no proposal holds evaluates for none (`proposalId` null): what the effect would
   * create carries provisional references. */
  async evaluate(
    tx: Transaction,
    companyId: string,
    proposalId: string | null,
    treatment: Treatment,
    input: unknown,
    basis: Basis | null = null,
  ): Promise<Evaluated> {
    let state = await loadState(tx, companyId, treatment.plan(input), this.commands.sealer);
    // The answers the basis cites, as the person gave them: a treatment that needs a fact reads
    // only those, and a later answer makes the version stale.
    const cited = await basisAnswers(tx, companyId, basis, this.commands.sealer);
    const followUp = treatment.followUp?.(input, { ...state.loaded, answers: cited.answers });
    if (followUp) state = mergeStates(state, await loadState(tx, companyId, followUp));
    const filings = await vatFilings(tx, companyId, () => this.differing(tx, companyId));
    const loaded: Loaded = {
      ...state.loaded,
      answers: cited.answers,
      today: this.today(),
      vatFiled: new Set(
        [...filings].flatMap(([period, state]) =>
          state === 'final' || state === 'open' || state === 'differs' ? [period] : [],
        ),
      ),
    };
    let readSet = state.readSet;
    const mode = await this.mode(tx, companyId);
    const rules = new RuleContext(this.register, mode);
    let effect: Effect | null = null;
    const issues: Issue[] = [];
    const subject = treatment.subject(input);
    if (subject.startsWith('document:')) {
      const issue = await this.openingIssue(tx, companyId, subject.slice('document:'.length));
      if (issue) issues.push(issue);
    }
    if (treatment.id === 'ledger.reverse') {
      const entry = loaded.entries.get(subject.slice('reverse:'.length));
      if (entry?.journalCode === 'DESCHIDERE' && !entry.reverses)
        issues.push(
          ...(await this.openingReversalIssues(
            tx,
            companyId,
            entry,
            (input as { date: string }).date,
          )),
        );
    }
    if (treatment.id === 'ledger.reverse') {
      const entry = loaded.entries.get(subject.slice('reverse:'.length));
      if (entry)
        issues.push(
          ...(await this.unstatedReturnIssues(tx, companyId, entry, filings)),
          ...(entry.reverses
            ? []
            : await reversalOrderIssues(tx, companyId, {
                entry,
                subject: await this.subjectOf(tx, companyId, entry.id),
                date: (input as { date: string }).date,
                loaded,
              })),
        );
    }
    if (treatment.id === 'retail.opening') {
      const issue = await this.retailOpeningIssue(tx, companyId, loaded);
      if (issue) issues.push(issue);
    }
    try {
      const evaluation = treatment.evaluate(input, loaded, rules);
      const asked =
        treatment.id === 'invoices.credit' && !(input as CreditInput).originalDocumentId
          ? await originalIssue(tx, companyId, (input as CreditInput).documentId)
          : null;
      issues.push(...(asked ? [asked] : evaluation.issues));
      effect = evaluation.effect && resolveRefs(evaluation.effect, proposalId);
    } catch (error) {
      if (!(error instanceof RuleGapError)) throw error;
      issues.push(block('RULE_GAP', error.message, { ...error.gap }));
    }
    // A note whose closing to 121 nobody can tell apart leaves the revenue and expenses unknown:
    // nothing is computed from them.
    if (loaded.mixedClosings?.length) {
      issues.push(...loaded.mixedClosings.map(closingIssue));
      effect = null;
    }
    if (effect) issues.push(...specialStornoIssues(effect, loaded));
    const reversed =
      treatment.id === 'ledger.reverse'
        ? loaded.entries.get(subject.slice('reverse:'.length))
        : undefined;
    const registered = (day: LocalDate) => profileAt(loaded, 'vat.status', day) === 'normal_vat';
    const filed = (period: string) => filings.has(period);
    if (effect) issues.push(...undeclaredStornoIssues(reversed, effect, registered, filed));
    if (effect && filings.size) {
      // What a filed period's return left out, or declared wrong, goes in the first one not filed.
      const operation = {
        subject: reversed ? await this.subjectOf(tx, companyId, reversed.id) : subject,
        description: (reversed ?? effect).description,
      };
      const content = await filedContents(
        tx,
        companyId,
        operation.subject,
        reversed !== undefined,
        filings,
      );
      readSet = [...readSet, ...content.readSet];
      const placed = regularizeVat(
        effect,
        loaded,
        filings,
        (period) => content.said.get(period) ?? null,
      );
      effect = placed.effect;
      issues.push(...regularizationIssues(placed, operation, registered, filed));
      if (reversed && placed.moved.some(({ from }) => filings.get(from) === 'open'))
        issues.push(...doubtfulStorno(placed.moved, filings, await this.differing(tx, companyId)));
    }
    // Treatments of a company's double-entry books are refused on single-entry books (a PFA, II
    // or IF): at the entry's date, or under the latest regime when nothing would be posted.
    const excluded = singleEntryExcluded[treatment.id];
    if (excluded) {
      const facts = (await loadState(tx, companyId, { profile: true })).loaded.profile;
      const at = (effect?.date ?? '9999-12-31') as LocalDate;
      if (booksSystemOf(facts, at) === 'single')
        issues.push(
          block(
            'SINGLE_ENTRY_EXCLUDED',
            `Tratamentul ${treatment.id} nu se aplică în contabilitatea în partidă simplă: ${excluded}.`,
            { treatment: treatment.id },
          ),
        );
    }
    if (effect) {
      const accounts = await loadAccounts(tx, companyId, accountCodes(effect));
      const layers = new Map(
        [...loaded.stock.values()].flatMap((position) =>
          position.layers.map((layer) => [layer.id, layer] as const),
        ),
      );
      issues.push(
        ...validateEffect(effect, {
          account: (code) => accounts.get(code),
          openItem: (id) => loaded.openItems.get(id),
          stockLayer: (id) => layers.get(id),
          stockItem: (id) => loaded.stockItems.get(id),
          warehouse: (id) => loaded.warehouses.has(id),
        }).map((issue) =>
          treatment.id === 'ledger.reverse' && issue.code === 'OPEN_ITEM_REVERSED'
            ? { ...issue, message: settledSince }
            : issue,
        ),
        ...(await this.placement(tx, companyId, effect, loaded, filings)),
      );
      // The opening's VAT as an authorized return already declared it, whichever entry about the
      // itemization changes it: the itemization, its correction or a reversal of either.
      const declared = await contradictedReturns(tx, companyId, treatment.id, input, effect);
      const filed = declared.filter((row) => row.filed);
      const locked = declared.filter((row) => !row.filed && row.locked).map((row) => row.period);
      const reopened = declared.filter((row) => !row.filed && !row.locked).map((row) => row.period);
      if (filed.length)
        issues.push(
          block(
            'OPENING_VAT_FILED',
            `Înregistrarea schimbă soldurile de TVA preluate la deschidere, așa cum au fost cuprinse într-un decont depus. ${filedVatReturnMessage(filed)}`,
            { periods: filed.map((row) => row.period) },
          ),
        );
      else if (locked.length)
        issues.push(
          block(
            'OPENING_VAT_DECLARED',
            `Soldurile de TVA preluate la deschidere sunt deja cuprinse, așa cum au fost defalcate, în decontul autorizat pentru ${locked.join(', ')}, iar înregistrarea le schimbă. Dacă decontul nu a fost depus la ANAF, redeschideți întâi perioada lui pentru corectare, faceți înregistrarea, apoi pregătiți și autorizați decontul care îl înlocuiește. Dacă a fost depus, înregistrați întâi depunerea.`,
            { periods: locked },
          ),
        );
      else if (reopened.length)
        issues.push({
          code: 'OPENING_VAT_UNFILED',
          severity: 'ack',
          message: `Decontul de TVA pentru ${reopened.join(', ')} nu mai corespunde după această înregistrare și trebuie înlocuit. Confirmați că nu a fost depus la ANAF în afara xFactura sau că ANAF l-a respins: după ce decontul unei perioade a fost depus, nu se mai depune altul pentru ea.`,
          details: { periods: reopened },
        });
    }
    // Where the documents read come from: an extraction, a superseded copy, a better copy.
    const sources = await sourceReview(tx, companyId, [...loaded.documents.keys()]);
    issues.push(...sources.issues);
    // The answers the basis cites: a later answer makes the version stale. The person approving
    // sees them beside the input.
    readSet = [...readSet, ...sources.readSet, ...cited.readSet];
    const used = [...rules.used]
      .map(([id, use]) => ({
        id,
        status: use.status,
        ...(use.attestationId ? { attestationId: use.attestationId } : {}),
      }))
      .sort((a, b) => (a.id < b.id ? -1 : 1));
    const rulesRecord = { mode, used };
    // Policies bind to the treatment version and the parameter versions it relied on.
    const rulesHash = hashOf({
      treatment: treatment.id,
      version: treatment.version,
      parameters: used.map((use) => use.id),
    });
    // The basis enters the hash only when there is one, so earlier versions keep theirs.
    const effectHash = hashOf({
      treatment: treatment.id,
      version: treatment.version,
      input,
      readSet,
      rules: rulesRecord,
      effect,
      issues,
      ...(basis ? { basis } : {}),
    });
    return {
      effect,
      issues,
      readSet,
      rules: rulesRecord,
      rulesHash,
      effectHash,
      blocking: issues.some((issue) => issue.severity === 'block'),
    };
  }

  /** The input as it is recorded: a credit note's with the invoice it corrects, found from its
   * reference or from an answer the version cites (`withOriginal`); any other as given. */
  private async completed(
    tx: Transaction,
    companyId: string,
    treatment: Treatment,
    input: unknown,
    basisInput: BasisInput | undefined,
    revision?: { proposalId: string },
  ): Promise<unknown> {
    if (treatment.id !== 'invoices.credit') return input;
    const previous =
      revision && !basisInput
        ? await this.latestVersion(tx, companyId, revision.proposalId)
        : undefined;
    const basis = basisInput
      ? basisOf(basisInput)
      : previous?.basis
        ? (JSON.parse(previous.basis) as Basis)
        : null;
    const { answers } = await basisAnswers(tx, companyId, basis, this.commands.sealer);
    return withOriginal(tx, companyId, input as CreditInput, answers.values());
  }

  /**
   * What proposing checks before it writes anything, `proposals.preview` too, so that a preview
   * is refused wherever proposing is. Copies of one document (a PDF read, then e-Factura) share
   * their group's root as subject, so that one of them only is ever recognized. A payment of pay
   * is proposed by a caller who may read pay (`PAY_DATA`); a document a standing opening carries
   * is not recognized again (`DOCUMENT_IN_OPENING`). The proposal holding the subject, open or
   * posted by an entry that stands, if any (a withdrawal frees the subject, and so does the
   * reversal of its posted entry): a revision keeps it at its latest version (`SUBJECT_MISMATCH`,
   * `STALE`); a new proposal of a held subject is refused unless its input is the holder's
   * (`SUBJECT_EXISTS`), which is then returned as it stands. A proposal stored under a subject the
   * treatment gave before (`formerSubjects`) holds the subject its stored input gives today.
   */
  private async admit(
    tx: Transaction,
    actor: Actor,
    role: Role,
    treatment: Treatment,
    input: unknown,
    revision?: { proposalId: string; version: number },
  ) {
    // An input holding a masked CNP was read by a caller who may not read personal data
    // (`proposals.get`, the worklist's step) and given back: proposing it would write the mask in
    // the books, and a reference holding one would name another subject. A role that may propose
    // reads personal data (`Commands.disclosable`): only an agent's grant stops such a caller.
    if (canonical(input).includes(cnpMask))
      requireCondition(
        (await this.commands.disclosable(tx, actor, role))(['personal']),
        'MASKED_CNP',
        'Propunerea conține un CNP mascat, pe care nu îl puteți vedea. Doar cineva cu acces la datele personale o poate propune sau revizui.',
        403,
        { missing: ['personal'], reason: 'grant' },
      );
    const declared = treatment.subject(input);
    // A subject may hold a typed reference: whether another proposal holds the same one would tell
    // a caller who may not read personal data that the CNP it tried is in the books.
    if (asksAboutCnp(declared))
      requirePersonal(
        (await this.commands.disclosable(tx, actor, role))(['personal']),
        actor,
        'Referința sau numărul indicat conține 13 cifre care pot fi un CNP. Doar cineva cu acces la datele personale poate propune o înregistrare cu o asemenea referință; folosiți o altă referință.',
      );
    const subjectKey = declared.startsWith('document:')
      ? `document:${await rootOf(tx, actor.companyId, declared.slice('document:'.length))}`
      : declared;
    const pay = await this.payReader(tx, actor, role);
    if (!pay) await this.requirePay(subjectKey, salarySubjects(tx, actor.companyId, [subjectKey]));
    if (declared.startsWith('document:')) {
      const issue = await this.openingIssue(
        tx,
        actor.companyId,
        declared.slice('document:'.length),
      );
      if (issue) throw new DomainError(issue.code, issue.message, 409, issue.details);
    }
    const holders = (key: string) =>
      tx
        .select()
        .from(proposals)
        .where(
          and(
            eq(proposals.companyId, actor.companyId),
            eq(proposals.subjectKey, key),
            holdsSubject('"acc_proposals"'),
          ),
        );
    let [existing] = await holders(subjectKey);
    // A proposal stored under a subject an earlier version of the treatment gave holds today's
    // when the input it stores gives it today (a cash payment to the same party).
    for (const former of existing ? [] : (treatment.formerSubjects?.(input) ?? [])) {
      for (const holder of await holders(former)) {
        const stored = await this.latestVersion(tx, actor.companyId, holder.id);
        const parsed = stored && treatment.input.safeParse(JSON.parse(stored.input));
        if (parsed?.success && treatment.subject(parsed.data) === subjectKey) existing = holder;
      }
      if (existing) break;
    }
    const latest = existing
      ? await this.latestVersion(tx, actor.companyId, existing.id)
      : undefined;
    if (revision) {
      requireCondition(
        existing && existing.id === revision.proposalId,
        'SUBJECT_MISMATCH',
        'Revizuirea trebuie să păstreze obiectul propunerii.',
        409,
      );
      requireCondition(
        latest?.version === revision.version,
        'STALE',
        'Propunerea s-a schimbat. Reîncărcați datele.',
        409,
      );
    } else if (existing && latest?.input !== canonical(input)) {
      let message = 'Există deja o propunere pentru acest obiect. Revizuiți propunerea existentă.';
      const takeover =
        treatment.id === 'assets.takeover'
          ? await standingOpening(tx, actor.companyId, subjectKey)
          : undefined;
      if (takeover)
        message = (await firstOrdinaryEntry(tx, actor.companyId))
          ? 'Preluarea este închisă. Reconstituiți registrele de la deschidere într-o companie nouă, cu toate fișele preluate înainte de prima înregistrare curentă.'
          : 'Stornați preluarea la data deschiderii și refaceți-o cu toate fișele înainte de prima înregistrare curentă.';
      throw new DomainError('SUBJECT_EXISTS', message, 409, {
        proposalId: existing.id,
        version: latest?.version ?? 0,
      });
    }
    return { declared, subjectKey, pay, existing, latest };
  }

  /**
   * The basis a version relies on: the answers named (or, on a revision without them, the
   * previous version's), and the template its input conforms to, with the answer about a
   * vehicle's use the template follows (the same answer an agent would reuse). Named answers
   * must be the company's questions, answered.
   */
  private async basisFor(
    tx: Transaction,
    companyId: string,
    treatment: Treatment,
    input: unknown,
    basisInput: BasisInput | undefined,
    previous: Basis | null,
  ) {
    const template = await this.templateBasis(
      tx,
      companyId,
      treatment.id,
      input,
      basisInput?.template,
      basisInput === undefined ? previous?.template : undefined,
    );
    const held = template ? await this.templates!.answers(tx, companyId, template) : [];
    const cited = basisInput ?? previous;
    const basis = basisOf(
      { answers: [...(cited?.answers ?? []), ...held], reasons: basisInput?.reasons },
      template,
    );
    if (basisInput !== undefined) await this.requireAnswered(tx, companyId, basis);
    return basis;
  }

  /** An effect paying pay is proposed by a caller who may read pay only (`PAY_DATA`). */
  private async requirePayEffect(pay: boolean, subjectKey: string, evaluated: Evaluated) {
    if (!pay && evaluated.effect && payPayment(evaluated.effect.lines))
      await this.requirePay(subjectKey, Promise.resolve(new Set([subjectKey])));
  }

  /** Proposes a treatment, or revises an open proposal of the same subject. */
  async propose(
    actor: Actor,
    key: string,
    treatmentId: string,
    rawInput: unknown,
    revision?: { proposalId: string; version: number },
    /** The answers it relies on; on a revision, omitted keeps the previous version's. */
    basisInput?: BasisInput,
  ) {
    const treatment = this.treatment(treatmentId);
    const given = treatment.input.parse(rawInput);
    const operation = `${treatment.id}.${revision ? 'revise' : 'propose'}`;
    return this.commands.run(
      actor,
      key,
      operation,
      {
        input: given,
        revision: revision ?? null,
        ...(basisInput === undefined ? {} : { basis: basisOf(basisInput) }),
      },
      'write',
      async (tx, access) => {
        const input = await this.completed(
          tx,
          actor.companyId,
          treatment,
          given,
          basisInput,
          revision,
        );
        const { declared, subjectKey, pay, existing, latest } = await this.admit(
          tx,
          actor,
          access.role,
          treatment,
          input,
          revision,
        );
        let proposalId: string;
        if (revision) proposalId = existing!.id;
        else if (existing) return this.view(tx, actor.companyId, existing.id);
        else {
          proposalId = this.commands.ids();
          await tx.insert(proposals).values({
            id: proposalId,
            companyId: actor.companyId,
            treatmentId: treatment.id,
            subjectKey,
            documentId: await this.documentOf(tx, actor.companyId, declared, input),
            createdBy: actor.actorId,
          });
        }
        const version = (latest?.version ?? 0) + 1;
        const previous = revision && latest?.basis ? (JSON.parse(latest.basis) as Basis) : null;
        const basis = await this.basisFor(
          tx,
          actor.companyId,
          treatment,
          input,
          basisInput,
          previous,
        );
        const evaluated = await this.evaluate(
          tx,
          actor.companyId,
          proposalId,
          treatment,
          input,
          basis,
        );
        await this.requirePayEffect(pay, subjectKey, evaluated);
        await tx.insert(proposalVersions).values({
          companyId: actor.companyId,
          proposalId,
          version,
          treatmentVersion: treatment.version,
          input: canonical(input),
          readSet: canonical(evaluated.readSet),
          rules: canonical(evaluated.rules),
          rulesHash: evaluated.rulesHash,
          effect: evaluated.effect ? canonical(evaluated.effect) : null,
          issues: canonical(evaluated.issues),
          blocking: evaluated.blocking,
          effectHash: evaluated.effectHash,
          entryDate: evaluated.effect?.date ?? null,
          basis: basis ? canonical(basis) : null,
          fingerprint: evaluated.effect ? effectFingerprint(evaluated.effect) : null,
          createdBy: actor.actorId,
          agentId: actor.agentId ?? null,
          engineAt: this.clock(),
        });
        if (!evaluated.blocking) {
          const policy = await this.policies.match(
            tx,
            actor.companyId,
            {
              treatmentId: treatment.id,
              input,
              evaluated,
              work: await this.workOf(
                tx,
                actor.companyId,
                { createdBy: actor.actorId, agentId: actor.agentId ?? null },
                evaluated.readSet,
              ),
              reasons: basis?.reasons ?? [],
            },
            await segregationOn(tx, actor.companyId, this.today()),
          );
          if (policy) {
            const entry = await this.write(tx, actor, proposalId, version, evaluated, {
              policyId: policy.id,
            });
            // The posting is the policy's, not the proposer's: it gets its own audit row.
            await appendAudit(tx, {
              companyId: actor.companyId,
              actorId: actor.actorId,
              ...(actor.agentId ? { agentId: actor.agentId } : {}),
              action: 'policies.applied',
              body: { policyId: policy.id, proposalId, entryId: entry.id },
            });
          }
        }
        return this.view(tx, actor.companyId, proposalId);
      },
      this.present(actor),
    );
  }

  /**
   * What proposing a treatment would evaluate against the books now, recording nothing (no
   * proposal, command, event or evidence, and no identifier drawn): the effect and issues
   * `proposals.propose` would store for the same input and basis, and the totals of its lines,
   * debit and credit per currency in minor units with their difference (`effectTotals`). It is
   * refused wherever proposing is, with the same checks (`admit`, `basisFor`, the pay of the
   * effect), and the credential names the treatment's own `.propose` too. What the effect of a
   * subject no proposal holds would create (open items, stock layers, schedules) carries
   * provisional references (`provisional:<kind>:<ref>`, marked `provisional: true`). The holder's
   * own input previews as proposing it returns the holder: its stored effect and issues, before
   * any basis is checked or anything evaluated. The effect is shown as `proposals.get` shows it to
   * this caller.
   */
  async preview(
    actor: Actor,
    request: { treatment: string; input: unknown; basis?: BasisInput | undefined },
  ) {
    const treatment = this.treatment(request.treatment);
    const given = treatment.input.parse(request.input);
    return this.commands.read(actor, 'proposals.preview', async (tx, access) => {
      await this.commands.authorize(tx, actor, 'write', `${treatment.id}.propose`);
      const input = await this.completed(tx, actor.companyId, treatment, given, request.basis);
      const { subjectKey, pay, existing, latest } = await this.admit(
        tx,
        actor,
        access.role,
        treatment,
        input,
      );
      if (existing) {
        // Proposing the holder's own input returns the holder as it stands, before any basis is
        // checked or anything evaluated: so does its preview, the stored effect and issues as
        // `proposals.get` shows them, with their totals.
        const [held] = await this.readViews(
          tx,
          actor,
          [await this.view(tx, actor.companyId, existing.id)],
          false,
          access.role,
        );
        const stored = latest!.effect ? (JSON.parse(latest!.effect) as StoredEffect) : null;
        return {
          treatment: treatment.id,
          // A holder stored under a former subject previews as proposing returns it: its own.
          subject: existing.subjectKey,
          held: { id: held!.id, status: held!.status },
          effect: held!.effect && markProvisional(held!.effect),
          issues: held!.issues,
          blocking: latest!.blocking,
          totals:
            stored && held!.effect
              ? totalsView(
                  stored.lines.map((line) => ({
                    account: line.account,
                    side: line.side,
                    bani: BigInt(line.bani),
                    ...(line.currency
                      ? { currency: { ...line.currency, minor: BigInt(line.currency.minor) } }
                      : {}),
                  })),
                )
              : null,
        };
      }
      const basis = await this.basisFor(tx, actor.companyId, treatment, input, request.basis, null);
      const evaluated = await this.evaluate(tx, actor.companyId, null, treatment, input, basis);
      await this.requirePayEffect(pay, subjectKey, evaluated);
      // Shown through the reads' own disclosure, as a version with this effect would be.
      const [shown] = await this.readViews(
        tx,
        actor,
        [
          {
            id: 'preview',
            treatment: treatment.id,
            subject: subjectKey,
            status: evaluated.blocking ? 'blocked' : 'proposed',
            version: 0,
            effectHash: evaluated.effectHash,
            rulesHash: evaluated.rulesHash,
            rules: evaluated.rules as ProposalView['rules'],
            issues: evaluated.issues.map((issue) => ({ ...issue })),
            effect: evaluated.effect
              ? viewEffect(JSON.parse(canonical(evaluated.effect)) as StoredEffect)
              : null,
            approval: null,
            entry: null,
            createdBy: actor.actorId,
            agentId: actor.agentId ?? null,
            check: null,
            basis: null,
          },
        ],
        false,
        access.role,
        input,
      );
      return {
        treatment: treatment.id,
        subject: subjectKey,
        held: null,
        effect: shown!.effect && markProvisional(shown!.effect),
        issues: shown!.issues,
        blocking: evaluated.blocking,
        totals: evaluated.effect ? totalsView(evaluated.effect.lines) : null,
      };
    });
  }

  /** Whether this caller may read pay (`Commands.disclosable` on `payroll` and `personal`). */
  private async payReader(tx: Transaction, actor: Actor, role: Role) {
    return (await this.commands.disclosable(tx, actor, role))(payClasses);
  }

  /**
   * A payment of pay is proposed by someone who may read it: a caller who may not (an agent whose
   * reads do not cover `payroll` and `personal`) is refused with the reason, before anything is
   * recorded, and the worklist leaves the movement to a person (`bank.unexplained`'s `needs`).
   */
  private async requirePay(subjectKey: string, salaries: Promise<Set<string>>) {
    requireCondition(
      !(await salaries).has(subjectKey),
      'PAY_DATA',
      'Mișcarea plătește salarii (date salariale): o explică un proprietar, un revizor sau un agent a cărui permisiune acoperă datele salariale (payroll, personal).',
      403,
      { missing: [...payClasses], reason: 'grant' },
    );
  }

  /** What a command's caller reads of the proposal it returns, stored or new: the view
   * `proposals.get` would show it, without the input it gave (`disclosed`). */
  private present(actor: Actor) {
    return async (tx: Transaction, access: Access, view: ProposalView) =>
      (await this.disclosed(tx, actor, [view], false, access.role))[0]!;
  }

  /** Every question a basis cites is the company's and answered. */
  private async requireAnswered(tx: Transaction, companyId: string, basis: Basis | null) {
    if (!basis?.answers.length) return;
    const asked = new Set(
      (
        await tx
          .select({ id: questions.id })
          .from(questions)
          .where(and(eq(questions.companyId, companyId), inArray(questions.id, basis.answers)))
      ).map((row) => row.id),
    );
    const missing = basis.answers.filter((id) => !asked.has(id));
    requireCondition(!missing.length, 'QUESTION_NOT_FOUND', 'Întrebarea citată nu există.', 404, {
      questions: missing,
    });
    const unanswered = (await answerReads(tx, companyId, basis))
      .filter((read) => !read.version)
      .map((read) => read.id);
    requireCondition(
      !unanswered.length,
      'QUESTION_UNANSWERED',
      'Propunerea poate cita doar întrebări la care s-a răspuns.',
      409,
      { questions: unanswered },
    );
  }

  /** Revises an open proposal through its own treatment (`proposals.revise`). */
  async revise(
    actor: Actor,
    key: string,
    input: { proposalId: string; version: number; input: unknown; basis?: BasisInput },
  ) {
    const [proposal] = await this.commands.db.read((tx) =>
      tx
        .select({ treatmentId: proposals.treatmentId })
        .from(proposals)
        .where(and(eq(proposals.companyId, actor.companyId), eq(proposals.id, input.proposalId))),
    );
    requireCondition(proposal, 'NOT_FOUND', 'Propunerea nu este disponibilă.', 404);
    return this.propose(
      actor,
      key,
      proposal.treatmentId,
      input.input,
      { proposalId: input.proposalId, version: input.version },
      input.basis,
    );
  }

  /** The effect hash a caller names of this version: its own when given in either form. */
  private namedHash(row: typeof proposalVersions.$inferSelect, given: string) {
    const { companyId, proposalId, version, effectHash } = row;
    const { hashes } = this.commands;
    const keyed = hashes.ofProposal(companyId, proposalId, version, effectHash);
    return hashes.named(effectHash, keyed, given);
  }

  /** A batch's members as it records them: with the effect hash itself, given in either form. */
  async namedMembers(tx: Transaction, companyId: string, members: readonly BatchMember[]) {
    const named: BatchMember[] = [];
    for (const member of members) {
      const [row] = await tx
        .select()
        .from(proposalVersions)
        .where(
          and(
            eq(proposalVersions.companyId, companyId),
            eq(proposalVersions.proposalId, member.proposalId),
            eq(proposalVersions.version, member.version),
          ),
        );
      named.push(row ? { ...member, effectHash: this.namedHash(row, member.effectHash) } : member);
    }
    return named;
  }

  /** Human approval of one exact version, including every warning it carries. */
  async approve(
    actor: Actor,
    key: string,
    input: { proposalId: string; version: number; effectHash: string; acknowledge: string[] },
  ) {
    requireCondition(!actor.agentId, 'AGENT_SCOPE', 'Aprobarea aparține unei persoane.', 403);
    return this.commands.run(
      actor,
      key,
      'proposals.approve',
      input,
      'review',
      async (tx, access) => {
        const row = await this.current(tx, actor.companyId, input.proposalId, input.version);
        requireCondition(
          row.effectHash === this.namedHash(row, input.effectHash),
          'STALE',
          'Versiunea verificată nu mai este actuală.',
          409,
        );
        requireCondition(
          !row.blocking,
          'BLOCKING_ISSUES',
          'Propunerea are probleme care împiedică aprobarea.',
          409,
        );
        requireSegregated(
          await segregationOn(tx, actor.companyId, this.today()),
          actor.actorId,
          await this.workOf(tx, actor.companyId, row, JSON.parse(row.readSet) as ReadSetEntry[]),
          'proposal',
        );
        const required = (JSON.parse(row.issues) as Issue[])
          .filter((issue) => issue.severity === 'ack')
          .map((issue) => issue.code);
        requireCondition(
          required.every((code) => input.acknowledge.includes(code)),
          'ACKNOWLEDGEMENT_REQUIRED',
          'Confirmați fiecare avertisment al propunerii înainte de aprobare.',
          409,
          { required },
        );
        const [existing] = await tx
          .select()
          .from(approvals)
          .where(
            and(
              eq(approvals.companyId, actor.companyId),
              eq(approvals.proposalId, input.proposalId),
              eq(approvals.version, input.version),
            ),
          );
        if (!existing)
          await tx.insert(approvals).values({
            id: this.commands.ids(),
            companyId: actor.companyId,
            proposalId: input.proposalId,
            version: input.version,
            effectHash: row.effectHash,
            approverId: actor.actorId,
            approverEpoch: access.epoch,
            // None, as agents never approve; the database refuses one (`inv:approval_person`).
            agentId: actor.agentId ?? null,
            acknowledgements: canonical([...new Set(input.acknowledge)].sort()),
            engineAt: this.clock(),
          });
        return this.view(tx, actor.companyId, input.proposalId);
      },
      this.present(actor),
    );
  }

  /** Posts an approved version after re-evaluating it against the current books. */
  async post(
    actor: Actor,
    key: string,
    input: { proposalId: string; version: number; effectHash: string },
  ) {
    return this.commands.run(
      actor,
      key,
      'ledger.post',
      input,
      'review',
      async (tx, access) => {
        const [posted] = await tx
          .select({ id: entries.id })
          .from(entries)
          .where(
            and(eq(entries.companyId, actor.companyId), eq(entries.proposalId, input.proposalId)),
          );
        if (posted) return this.view(tx, actor.companyId, input.proposalId);
        const row = await this.current(tx, actor.companyId, input.proposalId, input.version);
        requireCondition(
          row.effectHash === this.namedHash(row, input.effectHash),
          'STALE',
          'Versiunea verificată nu mai este actuală.',
          409,
        );
        const [approval] = await tx
          .select()
          .from(approvals)
          .where(
            and(
              eq(approvals.companyId, actor.companyId),
              eq(approvals.proposalId, input.proposalId),
              eq(approvals.version, input.version),
              eq(approvals.effectHash, row.effectHash),
            ),
          );
        requireCondition(
          approval,
          'APPROVAL_REQUIRED',
          'Aprobați versiunea exactă înainte de contabilizare.',
          409,
        );
        await requireActiveApprover(
          tx,
          actor.companyId,
          { userId: approval.approverId, epoch: approval.approverEpoch },
          'Persoana care a aprobat versiunea nu mai este proprietar sau revizor activ. Revizuiți propunerea și cereți o aprobare nouă.',
        );
        const [proposal] = await tx
          .select()
          .from(proposals)
          .where(and(eq(proposals.companyId, actor.companyId), eq(proposals.id, input.proposalId)));
        const treatment = this.treatment(proposal!.treatmentId);
        // Re-parsing must reproduce the stored input exactly; a non-idempotent schema shows up as STALE.
        const stored = storedInput(treatment, row);
        const evaluated = await this.evaluate(
          tx,
          actor.companyId,
          input.proposalId,
          treatment,
          stored,
          storedBasis(row),
        );
        // The refusal's issues are the proposal's, shown as its view shows them.
        const disclosable = await this.commands.disclosable(tx, actor, access.role);
        const cnps = disclosable(['personal']);
        const issues = disclosable(payClasses)
          ? evaluated.issues
          : mismatchesWithoutPay(evaluated.issues);
        requireCondition(
          evaluated.effectHash === row.effectHash,
          'STALE',
          // The books may be as they were, and only what the engine says of them new (an upgrade).
          changesOf(row, treatment, evaluated).some(
            ({ kind }) => !['treatment', 'rules', 'issues', 'effect'].includes(kind),
          )
            ? 'Registrele s-au schimbat de la aprobare. Retrageți propunerea și pregătiți-o din nou.'
            : staleEvaluation,
          409,
          { issues: cnps ? issues : maskCnps(issues) },
        );
        await this.write(tx, actor, input.proposalId, input.version, evaluated, {
          approvalId: approval.id,
        });
        return this.view(tx, actor.companyId, input.proposalId);
      },
      this.present(actor),
    );
  }

  /**
   * Where a version a batch names stands now: `ready` when it is the proposal's latest, unposted
   * and not withdrawn, with the effect hash named, without blocking issues or warnings to
   * acknowledge, and a re-evaluation against the current books gives the same effect hash.
   */
  async batchMember(tx: Transaction, companyId: string, member: BatchMember) {
    const [proposal] = await tx
      .select()
      .from(proposals)
      .where(and(eq(proposals.companyId, companyId), eq(proposals.id, member.proposalId)));
    if (!proposal) return { state: 'missing' as MemberState, proposal: null, row: null };
    const row = (await this.latestVersion(tx, companyId, member.proposalId))!;
    const [posted] = await tx
      .select({ id: entries.id })
      .from(entries)
      .where(and(eq(entries.companyId, companyId), eq(entries.proposalId, member.proposalId)));
    const [withdrawn] = await tx
      .select({ id: withdrawals.proposalId })
      .from(withdrawals)
      .where(
        and(eq(withdrawals.companyId, companyId), eq(withdrawals.proposalId, member.proposalId)),
      );
    const state: MemberState = posted
      ? 'posted'
      : withdrawn
        ? 'withdrawn'
        : row.version !== member.version
          ? 'superseded'
          : row.effectHash !== member.effectHash
            ? 'changed'
            : row.blocking
              ? 'blocked'
              : (JSON.parse(row.issues) as Issue[]).some((issue) => issue.severity === 'ack')
                ? 'acknowledgement'
                : 'ready';
    if (state !== 'ready') return { state, proposal, row };
    const check = await this.recheck(tx, companyId, member.proposalId);
    return { state: check?.stale ? ('stale' as const) : state, proposal, row };
  }

  /** Who a version was created in the name of, and through which grant. */
  async authorOf(tx: Transaction, companyId: string, member: BatchMember) {
    const [row] = await tx
      .select({
        createdBy: proposalVersions.createdBy,
        agentId: proposalVersions.agentId,
        readSet: proposalVersions.readSet,
      })
      .from(proposalVersions)
      .where(
        and(
          eq(proposalVersions.companyId, companyId),
          eq(proposalVersions.proposalId, member.proposalId),
          eq(proposalVersions.version, member.version),
        ),
      );
    return row && this.workOf(tx, companyId, row, JSON.parse(row.readSet) as ReadSetEntry[]);
  }

  /** The work a version is, for segregation of duties: its author's, and that of whoever gave the
   * `choice` answers it read. */
  async workOf(
    tx: Transaction,
    companyId: string,
    author: { createdBy: string; agentId: string | null },
    readSet: readonly ReadSetEntry[],
  ): Promise<Work> {
    const work = { createdBy: author.createdBy, agentId: author.agentId };
    const cited = readSet.flatMap((entry) =>
      entry.kind === 'answer' && entry.version ? [entry.version] : [],
    );
    if (!cited.length) return work;
    const rows = await tx
      .selectDistinct({ person: questionAnswers.answeredBy })
      .from(questionAnswers)
      .innerJoin(
        questions,
        and(
          eq(questions.companyId, questionAnswers.companyId),
          eq(questions.id, questionAnswers.questionId),
        ),
      )
      .where(
        and(
          eq(questionAnswers.companyId, companyId),
          inArray(questionAnswers.id, cited),
          eq(questions.kind, 'choice'),
        ),
      );
    return { ...work, answeredBy: rows.map((row) => row.person) };
  }

  /**
   * Approves and posts one member of an approved batch in the caller's transaction: the approval
   * is the batch decider's (`inv:batch_member`), under segregation of duties for this version.
   * Refused when posting the members before it changed what this one reads.
   */
  async postBatchMember(
    tx: Transaction,
    actor: Actor,
    member: BatchMember,
    batch: { requestId: string; decidedBy: string; decidedEpoch: number; segregation: Segregation },
  ) {
    const row = await this.current(tx, actor.companyId, member.proposalId, member.version);
    requireCondition(
      row.effectHash === member.effectHash,
      'STALE',
      'Versiunea din lot nu mai este actuală.',
      409,
      { members: [member.proposalId] },
    );
    requireSegregated(
      batch.segregation,
      batch.decidedBy,
      await this.workOf(tx, actor.companyId, row, JSON.parse(row.readSet) as ReadSetEntry[]),
      'proposal',
    );
    const [proposal] = await tx
      .select()
      .from(proposals)
      .where(and(eq(proposals.companyId, actor.companyId), eq(proposals.id, member.proposalId)));
    const treatment = this.treatment(proposal!.treatmentId);
    const evaluated = await this.evaluate(
      tx,
      actor.companyId,
      member.proposalId,
      treatment,
      storedInput(treatment, row),
      storedBasis(row),
    );
    requireCondition(
      evaluated.effectHash === row.effectHash,
      'BATCH_CONFLICT',
      'Contabilizarea propunerilor dinaintea ei din lot schimbă ce citește această propunere: scoateți-o din lot și aprobați-o separat.',
      409,
      { proposalId: member.proposalId },
    );
    const approvalId = this.commands.ids();
    await tx.insert(approvals).values({
      id: approvalId,
      companyId: actor.companyId,
      proposalId: member.proposalId,
      version: member.version,
      effectHash: member.effectHash,
      approverId: batch.decidedBy,
      approverEpoch: batch.decidedEpoch,
      // The decider's approval, given in `actions.approve`; whoever executes the batch acted on it.
      agentId: null,
      acknowledgements: canonical([]),
      batchRequestId: batch.requestId,
      engineAt: this.clock(),
    });
    const entry = await this.write(tx, actor, member.proposalId, member.version, evaluated, {
      approvalId,
    });
    return { proposalId: member.proposalId, entryId: entry.id, number: entry.number };
  }

  /**
   * Posts, under one policy, an open proposal whose latest version the policy now covers: in its
   * own transaction, in the name of `actor` (the system principal, for the worker's sweep), and
   * only when a re-evaluation against the current books gives the version's effect hash. Returns
   * the entry, or why it was left.
   */
  async sweepOne(actor: Actor, policyId: string, proposalId: string) {
    return this.commands.db.write(async (tx) => {
      const [proposal] = await tx
        .select()
        .from(proposals)
        .where(and(eq(proposals.companyId, actor.companyId), eq(proposals.id, proposalId)));
      const row = await this.latestVersion(tx, actor.companyId, proposalId);
      const [posted] = await tx
        .select({ id: entries.id })
        .from(entries)
        .where(and(eq(entries.companyId, actor.companyId), eq(entries.proposalId, proposalId)));
      const [withdrawn] = await tx
        .select({ id: withdrawals.proposalId })
        .from(withdrawals)
        .where(
          and(eq(withdrawals.companyId, actor.companyId), eq(withdrawals.proposalId, proposalId)),
        );
      const treatment = proposal && this.treatments.get(proposal.treatmentId);
      if (!proposal || !row || posted || withdrawn || row.blocking || !treatment)
        return { posted: false as const, reason: 'closed' };
      let evaluated: Evaluated;
      let input: unknown;
      try {
        input = storedInput(treatment, row);
        evaluated = await this.evaluate(
          tx,
          actor.companyId,
          proposalId,
          treatment,
          input,
          storedBasis(row),
        );
      } catch (error) {
        if (error instanceof DomainError || error instanceof ZodError)
          return { posted: false as const, reason: 'stale' };
        throw error;
      }
      if (evaluated.effectHash !== row.effectHash)
        return { posted: false as const, reason: 'stale' };
      const policy = await this.policies.match(
        tx,
        actor.companyId,
        {
          treatmentId: treatment.id,
          input,
          evaluated,
          work: await this.workOf(tx, actor.companyId, row, evaluated.readSet),
          reasons: storedBasis(row)?.reasons ?? [],
        },
        await segregationOn(tx, actor.companyId, this.today()),
        policyId,
      );
      if (!policy) return { posted: false as const, reason: 'conditions' };
      const entry = await this.write(tx, actor, proposalId, row.version, evaluated, { policyId });
      await appendAudit(tx, {
        companyId: actor.companyId,
        actorId: actor.actorId,
        action: 'policies.applied',
        body: { policyId, proposalId, entryId: entry.id, swept: true },
      });
      return { posted: true as const, entryId: entry.id };
    });
  }

  /** Open proposals whose latest version is not blocked and is one of these treatments, in
   * creation order: what a new policy may sweep. */
  async openOf(tx: Transaction, companyId: string, treatmentIds: string[], limit: number) {
    if (!treatmentIds.length) return [];
    const rows = await tx
      .select({ id: proposals.id })
      .from(proposals)
      .where(
        and(
          eq(proposals.companyId, companyId),
          inArray(proposals.treatmentId, treatmentIds),
          // Qualified by hand: a single-table select leaves its columns unqualified, and inside
          // a subquery they would bind to the subquery's own table.
          sql.raw(`not exists (select 1 from acc_entries e
            where e.company_id = "acc_proposals"."company_id" and e.proposal_id = "acc_proposals"."id")`),
          sql.raw(`not exists (select 1 from acc_withdrawals w
            where w.company_id = "acc_proposals"."company_id" and w.proposal_id = "acc_proposals"."id")`),
        ),
      )
      .orderBy(asc(proposals.createdAt), asc(proposals.id))
      .limit(limit);
    return rows.map((row) => row.id);
  }

  async withdraw(actor: Actor, key: string, input: { proposalId: string; reason: string }) {
    return this.commands.run(
      actor,
      key,
      'proposals.withdraw',
      input,
      'write',
      async (tx) => {
        const row = await this.current(tx, actor.companyId, input.proposalId);
        // The engine takes back only what it wrote itself.
        requireCondition(
          actor.actorId !== SYSTEM_PRINCIPAL || row.createdBy === SYSTEM_PRINCIPAL,
          'FORBIDDEN',
          'Nu aveți permisiunea necesară pentru această acțiune.',
          403,
        );
        await tx.insert(withdrawals).values({
          companyId: actor.companyId,
          proposalId: input.proposalId,
          reason: input.reason,
          createdBy: actor.actorId,
        });
        return this.view(tx, actor.companyId, input.proposalId);
      },
      this.present(actor),
    );
  }

  /** Writes the evaluated effect; the database invariants verify it once more. */
  private async write(
    tx: Transaction,
    actor: Actor,
    proposalId: string,
    version: number,
    evaluated: Evaluated,
    binding: { approvalId: string } | { policyId: string },
  ) {
    const effect = evaluated.effect!;
    const { loaded } = await loadState(tx, actor.companyId, {});
    const year = financialYearOf(loaded, effect.date);
    requireCondition(
      year,
      'FINANCIAL_YEAR',
      'Data nu aparține unui exercițiu financiar configurat.',
    );
    return writeEntry(
      tx,
      {
        companyId: actor.companyId,
        id: derivedId(proposalId, 'entry'),
        fiscalYearId: year.id,
        proposalId,
        version,
        ...binding,
        postedBy: actor.actorId,
        ...(actor.agentId ? { agentId: actor.agentId } : {}),
        engineAt: this.clock(),
      },
      effect,
    );
  }

  private async latestVersion(tx: Transaction, companyId: string, proposalId: string) {
    const [row] = await tx
      .select()
      .from(proposalVersions)
      .where(
        and(eq(proposalVersions.companyId, companyId), eq(proposalVersions.proposalId, proposalId)),
      )
      .orderBy(desc(proposalVersions.version))
      .limit(1);
    return row;
  }

  /** The latest version of an open proposal; optionally it must be `version`. */
  private async current(tx: Transaction, companyId: string, proposalId: string, version?: number) {
    const row = await this.latestVersion(tx, companyId, proposalId);
    requireCondition(row, 'NOT_FOUND', 'Propunerea nu este disponibilă.', 404);
    requireCondition(
      version === undefined || row.version === version,
      'STALE',
      'Propunerea s-a schimbat. Reîncărcați datele.',
      409,
    );
    const [withdrawn] = await tx
      .select()
      .from(withdrawals)
      .where(and(eq(withdrawals.companyId, companyId), eq(withdrawals.proposalId, proposalId)));
    requireCondition(!withdrawn, 'WITHDRAWN', 'Propunerea a fost retrasă.', 409);
    const [posted] = await tx
      .select({ id: entries.id })
      .from(entries)
      .where(and(eq(entries.companyId, companyId), eq(entries.proposalId, proposalId)));
    requireCondition(!posted, 'ALREADY_POSTED', 'Propunerea este deja contabilizată.', 409);
    return row;
  }

  /**
   * Re-evaluates the latest version of an open proposal against the current books, as posting
   * would, and writes nothing; null for a posted or withdrawn proposal. A version that can no
   * longer be evaluated (its treatment or input refused) is stale too.
   */
  async recheck(
    tx: Transaction,
    companyId: string,
    proposalId: string,
  ): Promise<ProposalCheck | null> {
    const [proposal] = await tx
      .select()
      .from(proposals)
      .where(and(eq(proposals.companyId, companyId), eq(proposals.id, proposalId)));
    requireCondition(proposal, 'NOT_FOUND', 'Propunerea nu este disponibilă.', 404);
    const [posted] = await tx
      .select({ id: entries.id })
      .from(entries)
      .where(and(eq(entries.companyId, companyId), eq(entries.proposalId, proposalId)));
    const [withdrawn] = await tx
      .select({ id: withdrawals.proposalId })
      .from(withdrawals)
      .where(and(eq(withdrawals.companyId, companyId), eq(withdrawals.proposalId, proposalId)));
    const row = await this.latestVersion(tx, companyId, proposalId);
    if (posted || withdrawn || !row) return null;
    const checkedSeq = await auditHead(tx, companyId);
    const found = { proposalId, version: row.version, checkedSeq };
    const treatment = this.treatments.get(proposal.treatmentId);
    try {
      requireCondition(treatment, 'TREATMENT', 'Tratamentul contabil nu este disponibil.', 404);
      const input = storedInput(treatment, row);
      const evaluated = await this.evaluate(
        tx,
        companyId,
        proposalId,
        treatment,
        input,
        storedBasis(row),
      );
      const stale = evaluated.effectHash !== row.effectHash;
      return { ...found, stale, changed: stale ? changesOf(row, treatment, evaluated) : [] };
    } catch (error) {
      if (!(error instanceof DomainError || error instanceof ZodError)) throw error;
      const code = error instanceof DomainError ? error.code : 'VALIDATION';
      return {
        ...found,
        stale: true,
        changed: [{ kind: 'error', id: code, before: null, after: error.message.slice(0, 500) }],
      };
    }
  }

  /** Rechecks a proposal and caches the result, in two transactions; the cache keeps the latest. */
  async refreshCheck(companyId: string, proposalId: string) {
    const check = await this.commands.db.read((tx) => this.recheck(tx, companyId, proposalId));
    if (check) await this.commands.db.write((tx) => saveCheck(tx, companyId, check));
    return check;
  }

  /** Open proposals whose latest version has no cached check as of audit `since` or later, in
   * creation order. */
  async unchecked(tx: Transaction, companyId: string, since: number, limit: number) {
    const latest = tx
      .select({
        proposalId: proposalVersions.proposalId,
        version: sql<number>`max(${proposalVersions.version})`.as('latest_version'),
      })
      .from(proposalVersions)
      .where(eq(proposalVersions.companyId, companyId))
      .groupBy(proposalVersions.proposalId)
      .as('latest');
    const rows = await tx
      .select({ id: proposals.id })
      .from(proposals)
      .innerJoin(latest, eq(latest.proposalId, proposals.id))
      .leftJoin(
        proposalChecks,
        and(
          eq(proposalChecks.companyId, proposals.companyId),
          eq(proposalChecks.proposalId, proposals.id),
          eq(proposalChecks.version, latest.version),
          gte(proposalChecks.checkedSeq, since),
        ),
      )
      .where(
        and(
          eq(proposals.companyId, companyId),
          isNull(proposalChecks.proposalId),
          notExists(
            tx
              .select({ id: entries.id })
              .from(entries)
              .where(
                and(
                  eq(entries.companyId, proposals.companyId),
                  eq(entries.proposalId, proposals.id),
                ),
              ),
          ),
          notExists(
            tx
              .select({ id: withdrawals.proposalId })
              .from(withdrawals)
              .where(
                and(
                  eq(withdrawals.companyId, proposals.companyId),
                  eq(withdrawals.proposalId, proposals.id),
                ),
              ),
          ),
        ),
      )
      .orderBy(asc(proposals.createdAt), asc(proposals.id))
      .limit(limit);
    return rows.map((row) => row.id);
  }

  /** A proposal; with `recheck`, after re-evaluating it against the books and caching that. */
  async get(actor: Actor, proposalId: string, recheck = false) {
    if (recheck) {
      const check = await this.commands.read(actor, 'proposals.get', (tx) =>
        this.recheck(tx, actor.companyId, proposalId),
      );
      if (check) await this.commands.db.write((tx) => saveCheck(tx, actor.companyId, check));
    }
    return this.commands.read(actor, 'proposals.get', async (tx, access) => {
      const [view] = await this.readViews(
        tx,
        actor,
        [await this.view(tx, actor.companyId, proposalId)],
        true,
        access.role,
      );
      return view!;
    });
  }

  /** Proposals in creation order, optionally only those in one status or whose subject starts with
   * `subject`, which the operation's schema keeps to forms that hold no personal data; with
   * `withInput`, each with its version's input. */
  list(
    actor: Actor,
    input: {
      status?: ProposalView['status'];
      subject?: string;
      after?: string;
      limit: number;
      withInput?: boolean;
    },
  ) {
    return this.commands.read(actor, 'proposals.list', async (tx, access) => {
      const rows = await tx
        .select()
        .from(proposals)
        .where(
          and(
            eq(proposals.companyId, actor.companyId),
            input.subject === undefined
              ? undefined
              : sql`substr(${proposals.subjectKey}, 1, ${input.subject.length}) = ${input.subject}`,
          ),
        )
        .orderBy(asc(proposals.createdAt), asc(proposals.id));
      const start = input.after ? rows.findIndex((row) => row.id === input.after) + 1 : 0;
      const views = (await this.views(tx, actor.companyId, rows.slice(start))).filter(
        (view) => !input.status || view.status === input.status,
      );
      const page = views.slice(0, input.limit);
      return {
        items: await this.readViews(tx, actor, page, input.withInput ?? false, access.role),
        next: views.length > input.limit ? page.at(-1)!.id : null,
      };
    });
  }

  /** Enrich only reads, after applying the same disclosure as the original effect. */
  private async readViews(
    tx: Transaction,
    actor: Actor,
    views: ProposalView[],
    withInput: boolean,
    role: Role,
    previewInput?: unknown,
  ): Promise<ProposalRead[]> {
    const { views: shown, known } = await this.disclose(tx, actor, views, withInput, role);
    const journalInputs = await this.positionJournalInputs(tx, actor.companyId, shown);
    const named = shown.map((view) => {
      const { effect } = view;
      const created = new Map((effect?.openItems ?? []).map((item) => [item.id, item]));
      const input =
        view.treatment === 'ledger.general' && view.version === 0
          ? (previewInput as GeneralJournalInput)
          : journalInputs.get(view.id);
      // A blocked journal line may still have its raw new-item ref, even one shaped like a UUID.
      const newRefs = new Set(input?.lines?.flatMap((line) => line.newItem ?? []));
      const existingIds = new Set(input?.lines?.flatMap((line) => line.openItem ?? []));
      const touched = [
        ...(effect?.lines.flatMap((line) => line.openItem ?? []) ?? []),
        ...(effect?.schedules.map((schedule) => schedule.openItem) ?? []),
      ];
      const ids = new Set([
        ...created.keys(),
        ...touched.filter(
          (id) => positionId.safeParse(id).success && (!newRefs.has(id) || existingIds.has(id)),
        ),
      ]);
      const refs = new Map(
        (journalInputs.get(view.id)?.newItems ?? []).map(({ ref }) => [
          derivedId(view.id, 'openItem', ref),
          ref,
        ]),
      );
      return { view, created, ids, refs };
    });
    const canReadPositions =
      named.some(({ ids }) => ids.size > 0) &&
      (await this.commands.usable(tx, actor, role))('openItems.get');
    const disclosable = canReadPositions
      ? await this.commands.disclosable(tx, actor, role)
      : undefined;
    const access = disclosable && positionAccess(disclosable);
    const booked =
      access &&
      (await bookedPositionsById(
        tx,
        actor,
        access,
        named.flatMap(({ view, created, ids }) =>
          [...ids].filter((id) => view.entry || !created.has(id)),
        ),
        // A position the effect only settles or schedules is named by the ref typed for it in
        // the general entry that opened it, as one the effect creates is by its own.
        new Set(named.flatMap(({ created, ids }) => [...ids].filter((id) => !created.has(id)))),
      ));
    const pending =
      access &&
      (await createdPositions(
        tx,
        actor,
        access,
        named.flatMap(({ view, created }) => (view.entry ? [] : [...created.values()])),
      ));
    const previewPrefix = `${provisionalPrefix}openItem:`;
    const rawRefOf = (id: string, refs: ReadonlyMap<string, string>) =>
      id.startsWith(previewPrefix) ? id.slice(previewPrefix.length) : (refs.get(id) ?? null);
    return named.map(({ view, created, ids, refs }) => {
      const { effect } = view;
      if (!effect) return { ...view, effect: null };
      const positions = Object.fromEntries(
        [...ids].map((id) => {
          const isCreated = created.has(id);
          const position = (isCreated && !view.entry ? pending : booked)?.get(id);
          if (!position) return [id, unavailablePosition(id)];
          if (!isCreated) return [id, position];
          const rawRef = rawRefOf(id, refs);
          // Its ref is one of the proposal's texts: masked as they are (`disclose`).
          const ref =
            rawRef === null || access?.personal
              ? rawRef
              : maskCnpText(rawRef, false, known(view.id), true);
          return [id, { ...position, created: true as const, ref }];
        }),
      );
      return { ...view, effect: { ...effect, positions } };
    });
  }

  /** General entries keep their treatment refs in the version's input. */
  private async positionJournalInputs(tx: Transaction, companyId: string, views: ProposalView[]) {
    const general = views.filter(
      (view) =>
        view.version > 0 &&
        view.treatment === 'ledger.general' &&
        view.effect &&
        (view.effect.openItems.length || view.issues.some((issue) => issue.severity === 'block')),
    );
    const inputs = new Map<string, GeneralJournalInput>();
    if (!general.length) return inputs;
    const versions = await tx
      .select({
        proposalId: proposalVersions.proposalId,
        input: proposalVersions.input,
      })
      .from(proposalVersions)
      .where(
        and(
          eq(proposalVersions.companyId, companyId),
          sql`(${proposalVersions.proposalId}, ${proposalVersions.version}) in (values ${sql.join(
            general.map(({ id, version }) => sql`(${id}, ${version})`),
            sql`, `,
          )})`,
        ),
      );
    for (const row of versions)
      inputs.set(row.proposalId, JSON.parse(row.input) as GeneralJournalInput);
    return inputs;
  }

  /**
   * What a read discloses beyond the view: with `withInput`, each version's input, what
   * `proposals.revise` starts from. The input and the basis go only to a caller who may read
   * every data class of the treatment, as `events.since` decides (`Commands.readable`): a person,
   * or an agent whose grant's reads cover them; otherwise both are null and the view `redacted`.
   * The effect shows no one's pay to a caller who may not read `payroll` and `personal`
   * (`Commands.disclosable`: an agent whose reads do not cover them, or a viewer): the lines on
   * personnel accounts summed, without the person, and their open items left out
   * (`withoutPersons`); a payment of pay (`payPayment`, or a movement `salarySubjects` finds) is
   * withheld whole, its effect and input null and its issues saying only that they concern
   * salaries. A payroll of one person shows a caller who may not read health data its sick pay
   * claimed (4382) folded into 641 (`sickClaimWithoutHealth`). No CNP (a B2C buyer's in a tax
   * entry's attributes) to a caller who may not read personal data in clear; an answer of the
   * basis whose kind's classes the caller may not read (sick leave: `health`) without its value,
   * and opened from its seal for one who may. Every view that leaves the engine goes through it:
   * the reads', and what a command returns (`present`).
   */
  private async disclosed(
    tx: Transaction,
    actor: Actor,
    views: ProposalView[],
    withInput: boolean,
    role: Role,
  ): Promise<ProposalView[]> {
    return (await this.disclose(tx, actor, views, withInput, role)).views;
  }

  /** What `disclosed` shows, and the CNPs it masks in each proposal wherever they stand (`known`,
   * by proposal id), for the refs of the positions it creates (`withPositions`). */
  private async disclose(
    tx: Transaction,
    actor: Actor,
    views: ProposalView[],
    withInput: boolean,
    role: Role,
  ): Promise<{ views: ProposalView[]; known: (id: string) => readonly string[] }> {
    if (!views.length) return { views, known: () => [] };
    const readable = await this.commands.readable(tx, actor);
    const disclosable = await this.commands.disclosable(tx, actor, role);
    const pay = disclosable(payClasses);
    const cnps = disclosable(['personal']);
    const health = disclosable(healthClasses);
    // An answer the basis cites holding data the caller may not read (a month's sick leave,
    // `health`) keeps its place without its value, as `questions.list` shows it; one it may read
    // is opened from its seal.
    const basisOf = (basis: ProposalView['basis']): ProposalView['basis'] =>
      basis && {
        ...basis,
        answers: basis.answers.map((answer) =>
          answer.kind && !disclosable(questionKind(answer.kind)?.dataClasses ?? [])
            ? { ...answer, value: null, redacted: true as const }
            : answer.kind
              ? {
                  ...answer,
                  value: openAnswer(
                    this.commands.sealer,
                    actor.companyId,
                    answer.kind,
                    answer.value,
                  ),
                }
              : answer,
        ),
      };
    const salaries = pay
      ? new Set<string>()
      : await salarySubjects(
          tx,
          actor.companyId,
          views.map((view) => view.subject),
        );
    const paysPay = (view: ProposalView) =>
      !pay && (salaries.has(view.subject) || !!(view.effect && payPayment(view.effect.lines)));
    const shown = (stored: ProposalView): ProposalView => {
      const view = pay ? stored : { ...stored, issues: mismatchesWithoutPay(stored.issues) };
      if (paysPay(view))
        return {
          ...view,
          subject: salarySubject(view.subject, view.id),
          effect: null,
          issues: view.issues.map((issue) => ({
            code: issue.code,
            severity: issue.severity,
            message: `O problemă a unei plăți de salarii (${salaryPayment}): o vede cine poate citi datele salariale.`,
            ...(issue.path === undefined ? {} : { path: issue.path }),
          })),
          basis: basisOf(view.basis),
          redacted: true,
        };
      let effect = view.effect;
      const single = !!effect && singlePayroll(effect.lines);
      if (effect && !pay)
        effect = {
          ...effect,
          lines: withoutPersons(effect.lines),
          openItems: effect.openItems.filter((item) => !personnelAccount(item.controlAccount)),
        };
      if (effect && single && !health)
        effect = { ...effect, lines: sickClaimWithoutHealth(effect.lines) };
      const basis = basisOf(view.basis);
      if (cnps) return { ...view, effect, basis };
      const known = knownOf(view);
      return {
        ...view,
        // A general entry's subject holds its reference (`journal:general:<reference>`).
        subject: maskCnpText(view.subject, false, known),
        effect: maskCnps(effect, known, entryTextKeys),
        issues: maskCnps(view.issues, known),
        basis,
      };
    };
    // The input is read for a reader without personal data even when not shown: its texts count
    // as the proposal's (`proposalTexts`), whichever read shows it.
    const inputs = new Map<string, string>();
    if (withInput || !cnps)
      for (const row of await tx
        .select({
          proposalId: proposalVersions.proposalId,
          version: proposalVersions.version,
          input: proposalVersions.input,
        })
        .from(proposalVersions)
        .where(
          and(
            eq(proposalVersions.companyId, actor.companyId),
            inArray(
              proposalVersions.proposalId,
              views.map((view) => view.id),
            ),
          ),
        ))
        inputs.set(`${row.proposalId}/${row.version}`, row.input);
    // To a reader without personal data, the CNPs of the individuals a proposal names that its
    // subject, effect, issues or input prints, glued to other digits included: masked wherever
    // they stand (`cnpsOfProposals`).
    const parsed = new Map<string, unknown>();
    const inputOf = (view: ProposalView) => {
      const key = `${view.id}/${view.version}`;
      if (!parsed.has(key)) {
        const stored = inputs.get(key);
        parsed.set(key, stored ? JSON.parse(stored) : null);
      }
      return parsed.get(key);
    };
    const glued = cnps
      ? new Map<string, string[]>()
      : await cnpsOfProposals(
          tx,
          actor.companyId,
          views.map((view) => ({
            id: view.id,
            effect: view.effect,
            texts: proposalTexts(view, inputOf(view)),
            input: inputOf(view),
          })),
        );
    // The CNPs the effect's codes are read as, however its subject, an issue or its input prints
    // them, and those of the individuals it names.
    const knowns = new Map<string, string[]>();
    const knownOf = (view: ProposalView) => {
      let known = knowns.get(view.id);
      if (!known)
        knowns.set(view.id, (known = [...cnpsIn(view.effect), ...(glued.get(view.id) ?? [])]));
      return known;
    };
    const byId = new Map(views.map((view) => [view.id, view]));
    const known = (id: string) => (cnps || !byId.has(id) ? [] : knownOf(byId.get(id)!));
    // The hashes a version and its check hold cover all of it, withheld or not.
    const hashed = disclosable(hashedClasses);
    const withHashes = (view: ProposalView): ProposalView => {
      if (hashed) return view;
      const { hashes } = this.commands;
      return {
        ...view,
        effectHash: hashes.ofProposal(actor.companyId, view.id, view.version, view.effectHash),
        check: hashes.within(actor.companyId, view.check),
      };
    };
    const disclosedViews = views.map((view): ProposalView => {
      // The data classes of the treatment's own operation; an unknown treatment's are unknown.
      const classes = this.commands.dataClassesOf(`${view.treatment}.propose`);
      if ((actor.agentId && !(classes && readable(classes))) || paysPay(view))
        return {
          ...shown(view),
          basis: null,
          ...(withInput ? { input: null } : {}),
          redacted: true,
        };
      const input = withInput ? (inputOf(view) as Record<string, unknown> | null) : null;
      if (!input) return shown(view);
      return {
        ...shown(view),
        input: cnps ? input : maskCnps(input, knownOf(view), entryTextKeys),
      };
    });
    return { views: disclosedViews.map(withHashes), known };
  }

  async view(tx: Transaction, companyId: string, proposalId: string): Promise<ProposalView> {
    const [proposal] = await tx
      .select()
      .from(proposals)
      .where(and(eq(proposals.companyId, companyId), eq(proposals.id, proposalId)));
    requireCondition(proposal, 'NOT_FOUND', 'Propunerea nu este disponibilă.', 404);
    return (await this.views(tx, companyId, [proposal]))[0]!;
  }

  async views(tx: Transaction, companyId: string, rows: (typeof proposals.$inferSelect)[]) {
    if (rows.length === 0) return [];
    const ids = rows.map((row) => row.id);
    const versions = await tx
      .select()
      .from(proposalVersions)
      .where(
        and(eq(proposalVersions.companyId, companyId), inArray(proposalVersions.proposalId, ids)),
      );
    const latest = new Map<string, (typeof versions)[number]>();
    for (const version of versions)
      if ((latest.get(version.proposalId)?.version ?? 0) < version.version)
        latest.set(version.proposalId, version);
    const approvalRows = await tx
      .select()
      .from(approvals)
      .where(and(eq(approvals.companyId, companyId), inArray(approvals.proposalId, ids)));
    const entryRows = await tx
      .select({
        id: entries.id,
        proposalId: entries.proposalId,
        number: entries.number,
        seq: entries.seq,
        policyId: entries.policyId,
        postedBy: entries.postedBy,
        agentId: entries.agentId,
      })
      .from(entries)
      .where(and(eq(entries.companyId, companyId), inArray(entries.proposalId, ids)));
    const withdrawn = new Set(
      (
        await tx
          .select({ proposalId: withdrawals.proposalId })
          .from(withdrawals)
          .where(and(eq(withdrawals.companyId, companyId), inArray(withdrawals.proposalId, ids)))
      ).map((row) => row.proposalId),
    );
    // The answers the latest versions cite, as each version read them.
    const cited = new Map<string, { questionId: string; answerId: string | null }[]>();
    for (const version of latest.values())
      if (version.basis)
        cited.set(
          version.proposalId,
          (JSON.parse(version.readSet) as ReadSetEntry[])
            .filter((entry) => entry.kind === 'answer')
            .map((entry) => ({ questionId: entry.id, answerId: entry.version || null })),
        );
    const answerIds = [...cited.values()].flatMap((items) =>
      items.flatMap((item) => (item.answerId ? [item.answerId] : [])),
    );
    const answerRows = new Map(
      (answerIds.length
        ? await tx
            .select({
              id: questionAnswers.id,
              value: questionAnswers.value,
              kind: questions.kind,
            })
            .from(questionAnswers)
            .innerJoin(
              questions,
              and(
                eq(questions.companyId, questionAnswers.companyId),
                eq(questions.id, questionAnswers.questionId),
              ),
            )
            .where(
              and(eq(questionAnswers.companyId, companyId), inArray(questionAnswers.id, answerIds)),
            )
        : []
      ).map((row) => [row.id, row]),
    );
    const checks = new Map(
      (
        await tx
          .select()
          .from(proposalChecks)
          .where(
            and(eq(proposalChecks.companyId, companyId), inArray(proposalChecks.proposalId, ids)),
          )
      ).map((row) => [row.proposalId, row]),
    );
    return rows.map((proposal): ProposalView => {
      const version = latest.get(proposal.id)!;
      const cached = checks.get(proposal.id);
      const approval = approvalRows.find(
        (row) =>
          row.proposalId === proposal.id &&
          row.version === version.version &&
          row.effectHash === version.effectHash,
      );
      const entry = entryRows.find((row) => row.proposalId === proposal.id);
      const rules = JSON.parse(version.rules) as ProposalView['rules'];
      // Only a check of the current version of an open proposal says anything.
      const check =
        cached && cached.version === version.version && !entry && !withdrawn.has(proposal.id)
          ? {
              seq: cached.checkedSeq,
              stale: cached.stale,
              changed: JSON.parse(cached.changed) as ProposalChange[],
            }
          : null;
      return {
        id: proposal.id,
        treatment: proposal.treatmentId,
        subject: proposal.subjectKey,
        status: entry
          ? 'posted'
          : withdrawn.has(proposal.id)
            ? 'withdrawn'
            : check?.stale
              ? 'stale'
              : version.blocking
                ? 'blocked'
                : approval
                  ? 'approved'
                  : 'proposed',
        version: version.version,
        effectHash: version.effectHash,
        rulesHash: version.rulesHash,
        rules: { mode: rules.mode, used: rules.used.map(({ id, status }) => ({ id, status })) },
        issues: JSON.parse(version.issues),
        effect: version.effect ? viewEffect(JSON.parse(version.effect) as StoredEffect) : null,
        approval: approval
          ? {
              id: approval.id,
              approverId: approval.approverId,
              at: approval.createdAt,
              ...(approval.batchRequestId ? { batchId: approval.batchRequestId } : {}),
            }
          : null,
        entry: entry
          ? {
              id: entry.id,
              number: entry.number,
              seq: entry.seq,
              policyId: entry.policyId,
              postedBy: entry.postedBy,
              agentId: entry.agentId,
            }
          : null,
        createdBy: version.createdBy,
        agentId: version.agentId,
        check,
        basis: cited.has(proposal.id)
          ? {
              answers: cited.get(proposal.id)!.map((item) => {
                const answer = item.answerId ? answerRows.get(item.answerId) : undefined;
                return {
                  questionId: item.questionId,
                  answerId: item.answerId,
                  kind: answer?.kind ?? null,
                  value: answer ? (JSON.parse(answer.value) as unknown) : null,
                };
              }),
              ...(storedBasis(version)?.template
                ? { template: storedBasis(version)!.template! }
                : {}),
              ...(storedBasis(version)?.reasons ? { reasons: storedBasis(version)!.reasons! } : {}),
            }
          : null,
      };
    });
  }
}
