import { derivedId } from 'xfactura-core/hash';
import { syntheticOf } from 'xfactura-core/ro/saft/accounts';
import type { D406FiledTransaction } from 'xfactura-core/ro/saft/read';
import { isImportPaidCode } from 'xfactura-core/ro/trade';
import { addDays, parseLocalDate, type LocalDate } from 'xfactura-core/time';
import type { Actor } from '../../../xfactura-api/source/engine/kernel/commands';
import { wireError } from '../../../xfactura-api/source/engine/kernel/errors';
import type { ProposalView } from '../../../xfactura-api/source/engine/kernel/views';
import type { Mapping } from '../mapping/schema';
import type { CompanyFiling } from '../mapping/corpus';
import { compareBalances, separateZeroPresence } from '../compare/balances';
import type { Cause } from '../compare/causes';
import {
  classes,
  difference,
  kinds,
  order,
  type Difference,
  type DifferenceClass,
  type Observation,
} from '../compare/differences';
import { readEngineBalances, readEngineJournals, type EngineTaxView } from '../compare/engine';
import { filedPeriod } from '../compare/filed';
import {
  compareJournals,
  migrationSubject,
  type SourceJournalTransaction,
} from '../compare/journals';
import { checkSourceChain } from '../compare/source-chain';
import type { DifferenceStore } from '../compare/store';
import { MappingError, type PartyCreation, type PartySource } from '../mapping/schema';
import { normalizeFiscalCode } from '../mapping/partners';
import { readSagaDump } from '../mapping/saga';
import type { SagaDump } from '../mapping/sources';
import { readSagaDocuments, type SagaInvoice } from '../read/saga-documents';
import { divRound } from 'xfactura-core/money';
import { d406CodeReadings } from 'xfactura-core/ro/saft/tax-code-readings';
import { fromBani, money, toBani } from './amounts';
import {
  applyLabAssumptions,
  checkProfileAgainstFiled,
  type AppliedAssumption,
  type LabAssumptions,
} from './assumptions';
import { factStatements } from './facts';
import type { FiledReturn } from './filed-returns';
import {
  bookingDeduction,
  carriedOpening,
  carryCounterAccount,
  DeferredLinks,
  invoiceDocument,
  nativeAttributes,
  releaseDeduction,
  SagaInvoiceIndex,
  type DeferredCause,
  type DeferredKind,
  type InvoiceRecorder,
  type LeftOpen,
  type RecordedInvoice,
} from './deferred';
import type { ReplayEngine } from './engine';
import { openingBalances, openingInputs, outsideDoubleEntry } from './opening';
import { blockRole, comparedTaxes, type ReadingTable } from './taxes';
import {
  invoiceIndex,
  itemKey,
  ItemIndex,
  linkedDocuments,
  postingKey,
  transactionMonth,
  translateTransaction,
  type ReusedKey,
  type SettlementNote,
} from './translate';
import { ReplayMapping } from './view';
import { BalanceAttribution } from './attribution';
import { prepareTransactionReadings } from './transaction-readings';
import {
  refusalQuestions,
  privateQuestion,
  summarizeQuestions,
  synthetics,
  type QuestionOccurrence,
} from './questions';

export class ReplayError extends Error {
  constructor(readonly code: string) {
    super(`${code}: Reluarea nu poate continua.`);
  }
}

type Refusal = NonNullable<NonNullable<Observation['context']>['refusal']>;
type Stage = Refusal['stage'];

/** A selected filing of one reporting interval. */
export type ReplayPeriod = { period: string; start: string; end: string; filing: CompanyFiling };

/** The facts of a filing that books are made of; generation metadata and the TaxTable's wording
 * do not change them. */
const booksOf = (filing: CompanyFiling) => {
  const { filed } = filing;
  return JSON.stringify([
    filed.header.selection,
    filed.header.defaultCurrency,
    filed.masterFiles.accounts,
    filed.masterFiles.customers,
    filed.masterFiles.suppliers,
    filed.generalLedgerEntries,
    filed.sourceDocuments,
  ]);
};

/**
 * One filing per reporting interval. Re-filings of an interval that state the same books
 * collapse to the latest created (then the greatest payload hash); re-filings that differ in
 * their books stop the run, since choosing between them is the owner's decision. `from` and `to`
 * (YYYY-MM) keep the intervals inside them.
 */
export function selectPeriods(
  filings: readonly CompanyFiling[],
  range: { from?: string; to?: string } = {},
): { periods: ReplayPeriod[]; collapsed: { period: string; sha256: string }[] } {
  const groups = new Map<string, CompanyFiling[]>();
  for (const filing of filings) {
    const { start, end } = filing.filed.header.selection;
    if (!start || !end) throw new ReplayError('FILING_SELECTION_MISSING');
    const key = `${start}/${end}`;
    groups.set(key, [...(groups.get(key) ?? []), filing]);
  }
  const periods: ReplayPeriod[] = [];
  const collapsed: { period: string; sha256: string }[] = [];
  for (const group of groups.values()) {
    if (new Set(group.map(booksOf)).size > 1) throw new ReplayError('PERIOD_REFILINGS_DIFFER');
    const [chosen, ...rest] = [...group].sort(
      (a, b) =>
        order(b.filed.header.created ?? '', a.filed.header.created ?? '') ||
        order(b.sha256, a.sha256),
    );
    const { period, from, to } = filedPeriod(chosen!.filed);
    if ((range.from && from.slice(0, 7) < range.from) || (range.to && to.slice(0, 7) > range.to))
      continue;
    periods.push({ period, start: from, end: to, filing: chosen! });
    for (const item of rest) collapsed.push({ period, sha256: item.sha256 });
  }
  periods.sort((a, b) => order(a.start, b.start));
  for (let i = 1; i < periods.length; i++)
    if (periods[i - 1]!.end >= periods[i]!.start) throw new ReplayError('PERIOD_OVERLAP');
  return { periods, collapsed: collapsed.sort((a, b) => order(a.period, b.period)) };
}

/** The run's private record: its filings, the assumptions it applied and how it used them. */
export type RunManifest = {
  alias: string;
  source: string;
  periods: { period: string; sha256: string }[];
  collapsed: { period: string; sha256: string }[];
  assumptions: { statedBy: string; applied: AppliedAssumption[] } | null;
};

/** A transaction the translation or the engine refused, as the return replay attributes it. */
export type RefusedTransaction = {
  /** The transaction's month (its Period and PeriodYear), else its filing's period. */
  month: string;
  subject: string;
  /** `<stage>:<code>`, as the summary counts it. */
  reason: string;
  /** Engine accounts of its mapped lines. */
  accounts: string[];
  /** The filed TaxInformation blocks of its lines. */
  taxes: { type: string; code: string }[];
};

/** The new books before their opening: the company, its parties and its filings as evidence. */
export type ReplayBooks = {
  books: ReplayEngine;
  companyId: string;
  owner: Actor;
  invoke: <T>(operation: string, body: unknown) => Promise<T>;
  periods: readonly ReplayPeriod[];
  /** The evidence recorded for each kept filing, by its period. */
  evidence: ReadonlyMap<string, string>;
  view: ReplayMapping;
  /** The engine party of each mapping party key. */
  partyIds: ReadonlyMap<string, string>;
};

/**
 * The replayed books, still open, for work that reads them after the journal: the return replay
 * prepares the company's returns from them. The engine closes when `after` returns.
 */
export type ReplaySession = ReplayBooks & {
  /** Which treatment took the opening (`migration.journal` carries VAT balances as `CARRIED`),
   * null when it was refused. */
  opening: { date: string; treatment: string | null; carriedVatAccounts: string[] };
  refused: readonly RefusedTransaction[];
  /**
   * The VAT markers without a base whose code a return reports, on posted transactions, by
   * month, with the base the filing states with them, in lei: off the VAT accounts, the line's
   * amount (an exempt purchase's 308302 on its expense line); for an import's VAT paid at customs
   * (`IMP-<rate>`, such as 301204), the VAT it books divided by its rate, to the ban; null when
   * neither gives it. The engine holds no base for them.
   */
  baselessMarkers: readonly { month: string; code: string; base: string | null }[];
  /**
   * Every filed transaction as the journal replay ended it: its month, its TransactionID, the
   * engine entry it posted (none when refused) and whether it was posted, kept as a memo or
   * refused.
   */
  replayed: readonly ReplayedTransaction[];
  /** With a SAGA dump: the deferred VAT the replayed books hold without its invoice. */
  deferred?: DeferredVat;
};

/** An import's base from the VAT paid at customs and its code's rate (`IMP-<rate>`), to the ban;
 * null when the code states no rate. */
const importBase = (code: string, amount: string): string | null => {
  const rate = /^IMP-(\d+)$/.exec(code)?.[1];
  const vat = toBani(amount);
  if (!rate || Number(rate) === 0 || vat === null) return null;
  return fromBani(divRound(vat * 100n, BigInt(rate), 'halfAwayFromZero'));
};

/** A legal parameter the rules register has no version of: its key, date axis and date. */
type RuleGapNamed = { key: string; axis: string; date: string };
/** The same in the summary, by month: the date is an invoice's own tax point. */
type RuleGapMonth = { key: string; axis: string; month: string };

/** A filed transaction as the journal replay ended it. */
export type ReplayedTransaction = {
  month: string;
  id: string;
  entryId: string | null;
  outcome: 'posted' | 'memo' | 'refused';
  /** The store's subject of the transaction, as its refusal names it (`RefusedTransaction`). */
  subject: string;
  transaction: D406FiledTransaction;
  /**
   * The synthetic account of each AccountID its lines use, by the account mapping (the D406's
   * own standard account of an analytic), whatever the AccountID's spelling: an analytic of 4428
   * written as 4428 followed by digits is 4428. An AccountID the mapping does not resolve has
   * none.
   */
  accounts: Readonly<Record<string, string>>;
};

/** The deferred VAT of the replayed books that names no invoice, and why. */
export type DeferredVat = {
  /**
   * Posted transactions whose deferred VAT names no invoice, by VAT period and effect:
   * `deferred` for a deferred entry naming no invoice (D300_DEFERRED in every later return),
   * `deducted` for a release left as filed, whose 4426 marker deducts VAT that is no VAT of the
   * period (D300_DEDUCTED in its own return).
   */
  unattributed: {
    month: string;
    subject: string;
    /** The journal entry the transaction posted. */
    entryId: string | null;
    cause: DeferredCause;
    effect: 'deferred' | 'deducted';
  }[];
  /** The journal entries of the posted transactions whose deferred VAT the replay left under a
   * cause: a booking without its invoice, or a release left as filed. */
  unlinked: string[];
  /** The opening's 4428 carried as `CARRIED`, why, the directions of the invoices it holds
   * (purchases for rows B, sales for rows A) and the last day one of them stays unpaid (null: one
   * is still unpaid in the dump), and each invoice's direction, tax point (its date, else its
   * booking date), the day it is paid in full (null: still unpaid in the dump), the base and VAT
   * it defers by SAGA's lines (those with VAT) and each settlement's date and TVAINC (private);
   * null when the carry posted or nothing was deferred. */
  carried: {
    reason: string;
    directions: ('purchase' | 'sale')[];
    openUntil: string | null;
    invoices: {
      direction: 'purchase' | 'sale';
      taxPoint: string | null;
      paidOn: string | null;
      base: string | null;
      vat: string | null;
      /** Whether SAGA's lines with VAT all state one rate (TVA_ART). */
      oneRate: boolean;
      releases: { date: string | null; vat: string | null }[];
    }[];
  } | null;
  /**
   * Invoices whose deferral the replay booked but whose release a note left under a cause: the
   * engine keeps deferring what SAGA released. By direction, tax point, the release's month and
   * its cause.
   */
  leftOpen: (LeftOpen & { cause: DeferredCause })[];
  /**
   * SAGA's invoices under VAT on collection, as the dump states them (private): direction, key,
   * booking date, VAT, each settlement's date and the VAT it releases (TVAINC), a settlement by
   * storno with the key of the storno invoice its note books (`storno`, null when it books
   * none), and the document the replay recorded for the invoice's deferral (null when none). The
   * filed side of rows A and B.
   */
  invoices: {
    key: string;
    direction: 'purchase' | 'sale';
    bookingDate: string | null;
    vat: string | null;
    releases: { date: string | null; vat: string | null; storno?: string | null }[];
    documentId: string | null;
  }[];
};

/**
 * An invoice the opening carries as a balance, as the return replay reads what it still defers:
 * its direction and tax point (its date, else its booking date), the day it is paid in full, the
 * base and VAT by SAGA's lines with VAT (as the carried origin reads them; null when a line does
 * not state one), whether those lines all state one rate, and each settlement's date and TVAINC.
 */
export function carriedInvoice(
  invoice: SagaInvoice,
  paidOn: string | null,
): NonNullable<DeferredVat['carried']>['invoices'][number] {
  const lines = invoice.lines.filter((line) => toBani(line.vat) !== 0n);
  const sum = (field: 'net' | 'vat') =>
    lines.some((line) => toBani(line[field]) === null)
      ? null
      : fromBani(lines.reduce((total, line) => total + toBani(line[field])!, 0n));
  const rates = new Set(lines.map((line) => toBani(line.rate)));
  return {
    direction: invoice.direction,
    taxPoint: invoice.documentDate ?? invoice.bookingDate,
    paidOn,
    base: sum('net'),
    vat: sum('vat'),
    oneRate: rates.size === 1 && !rates.has(null),
    releases: [...invoice.settlements, ...invoice.settlementsAfterAsOf].map((settlement) => ({
      date: settlement.date,
      vat: settlement.tvainc,
    })),
  };
}

export type ReplayInput = {
  alias: string;
  filings: readonly CompanyFiling[];
  mapping: Mapping;
  assumptions?: LabAssumptions;
  from?: string;
  to?: string;
  /** Opens the empty private engine, at the clock the run gives it. */
  open: (clock: number) => Promise<ReplayEngine>;
  store: DifferenceStore;
  causes?: readonly Cause[];
  readings?: ReadingTable;
  /**
   * The company's SAGA dump folder: its invoices, booking notes and settlements, read with
   * `readSagaDocuments` as of the day before the opening, link the deferred VAT of the replayed
   * notes to the invoices' documents and carry the opening's 4428 by invoice.
   */
  saga?: string;
  /** Work on the new books before their opening, such as the profile facts a person states. */
  before?: (books: ReplayBooks) => Promise<void>;
  /** The filed returns, whose statements a lab profile fact may not override. */
  returns?: readonly FiledReturn[];
  /** Work on the replayed books before the engine closes, once the journal is compared. */
  after?: (session: ReplaySession) => Promise<void>;
};

/** A SAGA dump as the replay reads it: its invoices and, when the dump has them, its partners. */
type SagaInputs = { index: SagaInvoiceIndex; partners: SagaDump['partners'] | null };

async function readSaga(folder: string, asOf: string): Promise<SagaInputs> {
  const index = new SagaInvoiceIndex(await readSagaDocuments(folder, { asOf }));
  let partners: SagaDump['partners'] | null = null;
  try {
    partners = (await readSagaDump(folder)).partners;
  } catch (error) {
    if (!(error instanceof MappingError)) throw error;
  }
  return { index, partners };
}

const count = (map: Record<string, number>, key: string, by = 1) => {
  map[key] = (map[key] ?? 0) + by;
};
const sorted = <T>(record: Record<string, T>): Record<string, T> =>
  Object.fromEntries(Object.entries(record).sort(([a], [b]) => order(a, b)));

const balanceKinds = new Set<string>([
  'balance-field',
  'balance-only-source',
  'balance-only-engine',
  'balance-period-only-source',
  'balance-period-only-engine',
  'mapping-account',
]);
const sourceKinds = new Set<string>([
  'source-balance-both-sides',
  'source-tax-supplement',
  'source-chain-balance',
  'source-chain-evidence',
  'source-chain-only-previous',
  'source-chain-only-next',
  'source-chain-gap',
]);
/** Refusals that come from the mapping rather than from what the treatment can express. */
const mappingRefusals = new Set([
  'ACCOUNT_UNMAPPED',
  'PARTNER_UNMAPPED',
  'LINE_PARTNER_MISSING',
  'LINE_PARTNER_AMBIGUOUS',
  'PARTY_UNAVAILABLE',
]);

/** Only the tax entries that stand for a filed operation are compared, under the filed code. */
const taxView: EngineTaxView = (tax) =>
  tax.attributes.role === 'operation'
    ? {
        code: tax.attributes.saftTaxCode,
        base: tax.base,
        tax: tax.amount,
        deductible: tax.deductible,
        period: tax.taxPeriod,
      }
    : null;

/**
 * Replays a company's filed D406 journals through `migration.journal`, period by period, as the
 * company's owner: a new company from the D406 header, its analytic accounts, parties and source
 * files as evidence, the first period's opening, then every filed transaction proposed, approved
 * on its exact effect hash and posted, or refused with its reason. After each period the engine's
 * balances and journal are compared with the filed ones and every difference is reconciled in the
 * private store. A blocked mapping stops before the engine is opened.
 */
export async function replayCompany(input: ReplayInput) {
  const { periods, collapsed } = selectPeriods(input.filings, input);
  if (!periods.length) throw new ReplayError('NO_PERIODS');
  const first = periods[0]!;
  if (!first.start.endsWith('-01-01')) throw new ReplayError('FIRST_PERIOD_NOT_YEAR_START');
  for (const { filing } of periods)
    if (filing.filed.header.defaultCurrency !== 'RON') throw new ReplayError('CURRENCY_NOT_RON');
  const filed = periods.map((item) => item.filing.filed);
  const assumed = applyLabAssumptions(input.mapping, filed, input.assumptions);
  // A lab profile fact covers only the dates before the filed files state its axis.
  const replayedMonths = { from: first.start.slice(0, 7), to: periods.at(-1)!.end.slice(0, 7) };
  checkProfileAgainstFiled(
    input.assumptions?.profile,
    factStatements(
      periods,
      (input.returns ?? []).filter(
        (item) => item.months.from >= replayedMonths.from && item.months.to <= replayedMonths.to,
      ),
    ),
  );
  const transactionReadings = prepareTransactionReadings(
    filed,
    new ReplayMapping(assumed.mapping),
    input.assumptions,
    input.readings,
    input.filings.map((item) => item.filed),
  );
  assumed.applied.push(...transactionReadings.applied);
  const byCode = (problems: { code: string }[]) => {
    const counts: Record<string, number> = {};
    for (const problem of problems) count(counts, problem.code);
    return sorted(counts);
  };
  const labAssumptions = {
    stated: input.assumptions !== undefined,
    applied: assumed.applied.length,
    outOfRange: transactionReadings.outOfRange,
    byKind: sorted(
      assumed.applied.reduce<Record<string, number>>((counts, item) => {
        count(counts, item.kind);
        return counts;
      }, {}),
    ),
  };
  const manifest: RunManifest = {
    alias: input.alias,
    source: input.mapping.source,
    periods: periods.map((item) => ({ period: item.period, sha256: item.filing.sha256 })),
    collapsed,
    assumptions: input.assumptions
      ? { statedBy: input.assumptions.statedBy, applied: assumed.applied }
      : null,
  };
  if (assumed.blockers.length)
    return {
      status: 'blocked' as const,
      summary: {
        company: input.alias,
        status: 'blocked',
        periods: { selected: periods.length, refilingsCollapsed: collapsed.length },
        mapping: { blockers: byCode(assumed.blockers), waived: byCode(assumed.waived) },
        labAssumptions,
      },
      manifest: { ...manifest, blockers: assumed.blockers },
    };

  const view = new ReplayMapping(assumed.mapping, assumed.applied);
  const last = periods.at(-1)!;
  // The invoices as SAGA held them the day before the opening, and every settlement since.
  const saga = input.saga
    ? await readSaga(input.saga, addDays(parseLocalDate(first.start), -1))
    : null;
  const books = await input.open(Date.parse(`${addDays(parseLocalDate(last.end), 1)}T12:00:00Z`));
  try {
    return await run(input, periods, collapsed, view, books, {
      manifest,
      transactionReadings: transactionReadings.readings,
      mapping: { blockers: {}, waived: byCode(assumed.waived) },
      labAssumptions,
      saga,
    });
  } finally {
    await books.close();
  }
}

async function run(
  input: ReplayInput,
  periods: ReplayPeriod[],
  collapsed: { period: string; sha256: string }[],
  view: ReplayMapping,
  books: ReplayEngine,
  base: {
    manifest: RunManifest;
    transactionReadings: ReturnType<typeof prepareTransactionReadings>['readings'];
    mapping: { blockers: Record<string, number>; waived: Record<string, number> };
    labAssumptions: Record<string, unknown>;
    saga: SagaInputs | null;
  },
) {
  const first = periods[0]!;
  const header = first.filing.filed.header.company;
  const cui = header.registrationNumber?.replace(/\s+/g, '').replace(/^RO/i, '') ?? '';
  const name = header.name?.trim().slice(0, 200) ?? '';
  if (!/^\d{2,10}$/.test(cui) || name.length < 2) throw new ReplayError('COMPANY_IDENTITY');
  const company = await books.engine.companies.create(books.person, books.ids(), {
    name,
    cui,
    year: Number(first.start.slice(0, 4)),
  });
  const owner: Actor = { actorId: books.person, companyId: company.id };
  const invoke = async <T>(operation: string, body: unknown): Promise<T> =>
    (await books.engine.invoke(owner, operation, books.ids(), body)) as T;
  /** Only an assumption about an account's mapping makes a finding the mapping's. */
  const accountAssumed = (ids: readonly string[]) => ids.some((id) => view.isAccountAssumption(id));
  /** A rule gap's key, date axis and date, as the engine states it in a RULE_GAP's details. */
  const ruleGapOf = (details: unknown): RuleGapNamed | undefined => {
    const gap = details as { key?: unknown; axis?: unknown; date?: unknown } | undefined;
    return typeof gap?.key === 'string' &&
      typeof gap.axis === 'string' &&
      typeof gap.date === 'string'
      ? { key: gap.key, axis: gap.axis, date: gap.date }
      : undefined;
  };
  const refusalOf = (stage: Stage, error: unknown): Refusal => {
    const wire = wireError(error).error;
    const details = wire.details as { invariant?: unknown } | undefined;
    // Every database invariant's code is kept, also those surfacing as one public code.
    const code =
      typeof details?.invariant === 'string' ? `${wire.code}:${details.invariant}` : wire.code;
    return { stage, code, message: wire.message };
  };

  // Years, analytic accounts, parties and the source files as evidence.
  const years = new Map<number, string>();
  const listed = await invoke<{ items: { id: string; kind: string; from: string }[] }>(
    'years.list',
    {},
  );
  for (const year of listed.items)
    if (year.kind === 'financial') years.set(Number(year.from.slice(0, 4)), year.id);
  const ensureYear = async (year: number) => {
    if (years.has(year)) return years.get(year)!;
    let created: { id: string } | undefined;
    for (const kind of ['financial', 'fiscal'] as const) {
      const result = await invoke<{ id: string }>('years.create', {
        kind,
        label: String(year),
        from: `${year}-01-01`,
        to: `${year}-12-31`,
      });
      if (kind === 'financial') created = result;
    }
    years.set(year, created!.id);
    return created!.id;
  };
  const setup = {
    analyticsCreated: 0,
    analyticsRefused: {} as Record<string, number>,
    partiesCreated: 0,
    partiesRefused: {} as Record<string, number>,
    evidence: 0,
  };
  for (const account of view.analytics())
    try {
      await invoke('accounts.create', {
        code: account.code,
        name: account.name.slice(0, 300),
        validFrom: first.start,
      });
      setup.analyticsCreated++;
    } catch (error) {
      count(setup.analyticsRefused, refusalOf('propose', error).code);
    }
  const partyIds = new Map<string, string>();
  for (const { key, party } of view.parties)
    try {
      const created = await invoke<{ id: string }>('parties.create', {
        kind: party.kind,
        country: party.country,
        ...(party.taxId ? { taxId: party.taxId } : {}),
        name: party.name,
      });
      partyIds.set(key, created.id);
      setup.partiesCreated++;
    } catch (error) {
      count(setup.partiesRefused, refusalOf('propose', error).code);
    }
  const evidence = new Map<ReplayPeriod, string>();
  for (const period of periods) {
    const recorded = await invoke<{ id: string }>('evidence.record', {
      filename: `d406-${period.start}-${period.end}.xml`,
      mediaType: 'application/xml',
      base64: Buffer.from(period.filing.xml).toString('base64'),
    });
    evidence.set(period, recorded.id);
    setup.evidence++;
  }
  const newBooks: ReplayBooks = {
    books,
    companyId: company.id,
    owner,
    invoke,
    periods,
    evidence: new Map(periods.map((item) => [item.period, evidence.get(item)!])),
    view,
    partyIds,
  };
  if (input.before) await input.before(newBooks);
  // The profile facts the lab states, before the journal: no filed file covers the dates before
  // the replayed months, such as the tax points of the invoices the opening carries.
  const stated = input.assumptions?.profile ?? [];
  if (stated.length) {
    const profile = { recorded: 0, refused: {} as Record<string, number> };
    for (const [i, fact] of stated.entries())
      try {
        const recorded = await invoke<{ id: string }>('evidence.record', {
          filename: `presupunere-profil-${i}.txt`,
          mediaType: 'text/plain',
          base64: Buffer.from(
            `Presupunere de laborator (profile.${i}): ${fact.axis} = ${fact.value}, în vigoare de la ${fact.effectiveFrom}.\nMotiv: ${fact.reason}\nDeclarată de: ${fact.statedBy}\n`,
          ).toString('base64'),
        });
        await invoke('profile.record', {
          axis: fact.axis,
          value: fact.value,
          effectiveFrom: fact.effectiveFrom,
          evidenceId: recorded.id,
        });
        profile.recorded++;
      } catch (error) {
        count(profile.refused, refusalOf('propose', error).code);
      }
    base.labAssumptions.profile = { recorded: profile.recorded, refused: sorted(profile.refused) };
  }

  // With a SAGA dump, the invoices behind deferred VAT, each recorded once as a document of the
  // party the replay created for its partner.
  const saga = base.saga;
  const cashVat = saga ? new DeferredLinks(saga.index) : null;
  // The filed notes by their TransactionID, SAGA's ID_NOTA, across the replayed filings.
  const filedNotes = new Map<string, D406FiledTransaction[]>();
  if (saga)
    for (const period of periods)
      for (const journal of period.filing.filed.generalLedgerEntries.journals)
        for (const transaction of journal.transactions)
          if (transaction.id)
            filedNotes.set(transaction.id, [
              ...(filedNotes.get(transaction.id) ?? []),
              transaction,
            ]);
  const parties = new Map<string, PartyCreation>();
  for (const { key, party } of view.parties) {
    const id = partyIds.get(key);
    if (id) parties.set(id, party);
  }
  const recordedInvoices = new Map<string, RecordedInvoice | { code: string }>();
  const documentsRecorded = { recorded: 0 };
  const record: InvoiceRecorder = async (invoice, partyId) => {
    const key = `${invoice.direction}:${invoice.id}`;
    const known = recordedInvoices.get(key);
    if (known) return 'code' in known || known.partyId === partyId ? known : { code: 'PARTY' };
    const party = parties.get(partyId);
    // The dump's own partner, when its partner table states a fiscal code, is the party's.
    const stated = sagaPartner(invoice)?.taxId;
    let result: RecordedInvoice | { code: string };
    if (!party?.taxId) result = { code: 'PARTY_TAX_ID' };
    else if (party.kind === 'ro_individual') result = { code: 'PARTY_INDIVIDUAL' };
    else if (
      stated &&
      normalizeFiscalCode(stated, party.country) !== normalizeFiscalCode(party.taxId, party.country)
    )
      result = { code: 'PARTNER_TAX_ID' };
    else {
      const partner = { name: party.name, taxId: party.taxId, country: party.country };
      const document = invoiceDocument(invoice, partner, { name, taxId: cui, country: 'RO' });
      if ('code' in document) result = document;
      else
        try {
          const file = await invoke<{ id: string }>('evidence.record', {
            filename: document.filename,
            mediaType: 'text/plain',
            base64: Buffer.from(document.text).toString('base64'),
          });
          const recorded = await invoke<{ id: string; partyId: string | null }>(
            'documents.record',
            {
              evidenceId: file.id,
              kind: document.kind,
              body: document.body,
              citations: document.citations,
            },
          );
          result =
            recorded.partyId === partyId
              ? {
                  documentId: recorded.id,
                  partyId,
                  attributes: nativeAttributes(invoice, recorded.id, partner),
                }
              : { code: 'DOCUMENT_PARTY' };
          documentsRecorded.recorded++;
        } catch (error) {
          result = { code: refusalOf('propose', error).code };
        }
    }
    recordedInvoices.set(key, result);
    return result;
  };
  /** A SAGA invoice's partner in the dump's partner table. */
  function sagaPartner(invoice: SagaInvoice) {
    const role = invoice.direction === 'purchase' ? 'supplier' : 'customer';
    return saga?.partners?.find(
      (item) => item.source.role === role && item.source.id === invoice.partnerCode,
    );
  }
  /** The party the mapping created for a SAGA invoice's partner, through the dump's partner
   * table: its own source, or the D406 partner its SAF-T code names. */
  const sagaParty = (invoice: SagaInvoice) => {
    const role = invoice.direction === 'purchase' ? 'supplier' : 'customer';
    const partner = sagaPartner(invoice);
    if (!partner) return undefined;
    const d406: PartySource | undefined = partner.saftId
      ? { origin: 'd406', role, id: partner.saftId }
      : undefined;
    return view.partyOf(partner.source) ?? (d406 ? view.partyOf(d406) : undefined);
  };

  const items = new ItemIndex();
  const acknowledged: Record<string, number> = {};
  /** Proposes as the owner, approves the exact effect hash with its warnings and posts. */
  const book = async (
    treatment: string,
    body: unknown,
    newItems: { ref: string; key: string }[],
  ): Promise<
    | { ok: true; proposal: ProposalView }
    | {
        ok: false;
        refusal: Refusal;
        profile?: { axis: string; from: string }[];
        ruleGaps?: RuleGapNamed[];
      }
  > => {
    let proposal: ProposalView;
    try {
      proposal = await invoke<ProposalView>(`${treatment}.propose`, body);
    } catch (error) {
      const wire = wireError(error).error;
      const gap = wire.code === 'RULE_GAP' ? ruleGapOf(wire.details) : undefined;
      return {
        ok: false,
        refusal: refusalOf('propose', error),
        ...(gap ? { ruleGaps: [gap] } : {}),
      };
    }
    if (proposal.status === 'blocked' || !proposal.effect) {
      const codes = [
        ...new Set(
          proposal.issues.filter((issue) => issue.severity === 'block').map((i) => i.code),
        ),
      ].sort(order);
      // The legal parameters the register has no version of, by key, axis and date.
      const ruleGaps = proposal.issues.flatMap((issue) => {
        const gap = issue.code === 'RULE_GAP' ? ruleGapOf(issue.details) : undefined;
        return gap ? [gap] : [];
      });
      // The profile facts a blocking issue asks for, by axis and date.
      const profile = proposal.issues.flatMap((issue) => {
        const question = (
          issue.details as
            | { question?: { kind?: string; params?: { axis?: unknown; from?: unknown } } }
            | undefined
        )?.question;
        return question?.kind === 'profile.fact' &&
          typeof question.params?.axis === 'string' &&
          typeof question.params.from === 'string'
          ? [{ axis: question.params.axis, from: question.params.from }]
          : [];
      });
      return {
        ok: false,
        refusal: {
          stage: 'proposal',
          code: codes.join('+') || 'BLOCKED',
          message: proposal.issues.map((issue) => issue.message).join(' '),
          issues: codes,
        },
        ...(profile.length ? { profile } : {}),
        ...(ruleGaps.length ? { ruleGaps } : {}),
      };
    }
    if (proposal.status !== 'posted') {
      const acknowledge = proposal.issues
        .filter((issue) => issue.severity === 'ack')
        .map((issue) => issue.code);
      try {
        proposal = await invoke<ProposalView>('proposals.approve', {
          proposalId: proposal.id,
          version: proposal.version,
          effectHash: proposal.effectHash,
          acknowledge,
        });
      } catch (error) {
        return { ok: false, refusal: refusalOf('approve', error) };
      }
      for (const code of acknowledge) count(acknowledged, code);
      try {
        proposal = await invoke<ProposalView>('ledger.post', {
          proposalId: proposal.id,
          version: proposal.version,
          effectHash: proposal.effectHash,
        });
      } catch (error) {
        return { ok: false, refusal: refusalOf('post', error) };
      }
    }
    for (const { ref, key } of newItems) {
      const id = derivedId(proposal.id, 'openItem', ref);
      if (!proposal.effect?.openItems.some((item) => item.id === id))
        throw new ReplayError('OPEN_ITEM_IDENTITY');
      items.set(key, id);
    }
    return { ok: true, proposal };
  };

  // The opening of the first period, at the start of its financial year.
  const openingDate = first.start as LocalDate;
  const opening: Record<string, unknown> = { treatment: null };
  const openingSubjects = new Set<string>();
  const extra = new Map<string, Difference[]>();
  const openingRefused = (refusal: Refusal) =>
    extra.set(first.period, [
      ...(extra.get(first.period) ?? []),
      withContext(
        difference({
          kind: 'replay-opening-refused',
          period: first.period,
          locator: { subject: `opening:${openingDate}` },
          source: null,
          engine: refusal,
        }),
        { refusal, cause: { class: 'unsupported', reason: `refused:${refusal.code}` } },
      ),
    ]);
  /** The opening's 4428 as `CARRIED`, when the carry by invoice did not post. */
  const carriedVat: { value: DeferredVat['carried'] } = { value: null };
  /**
   * The opening's deferred VAT by invoice: the invoices SAGA held unpaid the day before the
   * opening under VAT on collection are recorded as documents, the general opening takes the
   * balances without 4428 and without those invoices' outstanding, against the clearing account,
   * and `vat.carryDeferred` posts each invoice's deferral and open item against it. The engine
   * computes each invoice's remaining deferral and refuses the carry unless they close the
   * clearing account, that is, unless they explain 4428 exactly. A refused carry reverses the
   * general opening and leaves the opening to the journal, with 4428 as `CARRIED`.
   */
  const carryOpening = async (opened: Parameters<typeof carriedOpening>[0]): Promise<boolean> => {
    const { invoices: unpaid, unknown } = saga!.index.unpaidDeferred(
      addDays(parseLocalDate(openingDate), -1),
    );
    const state: Record<string, unknown> = { invoices: unpaid.length };
    opening.deferredVat = state;
    const keep = (reason: string, balance?: string) => {
      state.carry = 'carried';
      state.reason = reason;
      cashVat!.carriedAsBalance(unpaid);
      const until = saga!.index.openUntil(unpaid);
      // Without an invoice unpaid at the opening, the carried balance explains no later period.
      carriedVat.value = {
        reason,
        directions: [...new Set(unpaid.map((invoice) => invoice.direction))].sort(),
        openUntil: until === undefined ? addDays(parseLocalDate(openingDate), -1) : until,
        invoices: unpaid.map((invoice) => {
          const paid = saga!.index.openUntil([invoice]);
          return carriedInvoice(
            invoice,
            paid === undefined ? addDays(parseLocalDate(openingDate), -1) : paid,
          );
        }),
      };
      extra.set(first.period, [
        ...(extra.get(first.period) ?? []),
        withContext(
          difference({
            kind: 'replay-opening-carried',
            period: first.period,
            locator: { subject: `opening:${openingDate}`, account: '4428' },
            accounts: ['4428'],
            source: { balance: balance ?? null },
            engine: { reason, invoices: unpaid.length },
          }),
          {
            cause: {
              class: 'unsupported',
              reason: `OPENING_DEFERRED_CARRIED:${reason}`.slice(0, 100),
            },
          },
        ),
      ]);
      return false;
    };
    const vat = opened.find((item) => item.tax);
    if (unknown) return keep('CARRY_UNPAID_UNKNOWN', vat?.net);
    if (!unpaid.length) return keep('CARRY_NO_INVOICES', vat?.net);
    // A purchase's deduction: its booking note lies before the opening, outside the filings, so
    // it is read from the notes of the filings that release it, and for a purchase no note of
    // the filings releases yet, from its booking note in SAGA's own REGISTRU.
    const deductions = new Map(
      unpaid
        .filter((invoice) => invoice.direction === 'purchase')
        .map((invoice) => {
          const released = releaseDeduction(
            invoice,
            saga!.index,
            filedNotes,
            (id) => view.account(id)?.code,
          );
          return [
            invoice,
            released === 'full'
              ? ('fromRelease' as const)
              : released === 'partial'
                ? ('partial' as const)
                : (() => {
                    const booked = bookingDeduction(invoice, saga!.index);
                    return booked === 'full' ? ('fromBooking' as const) : booked;
                  })(),
          ];
        }),
    );
    const read = [...deductions.values()];
    state.deduction = {
      bookingOutsideFilings: [...deductions.keys()].filter(
        (invoice) => !(invoice.booking && filedNotes.has(invoice.booking.noteId)),
      ).length,
      ...Object.fromEntries(
        (
          [
            'fromRelease',
            'fromBooking',
            'partial',
            'bookingNoteMissing',
            'bookingNoteShared',
            'bookingNoteDiffers',
          ] as const
        ).map((reason) => [reason, read.filter((item) => item === reason).length]),
      ),
    };
    const rows = [];
    for (const invoice of unpaid) {
      const party = sagaParty(invoice);
      const partyId = party ? partyIds.get(party) : undefined;
      // The invoice's control account is its party's in the opening; SAGA's own account names
      // it otherwise, as D406 writes it (without the analytic's dot) or as SAGA does.
      const own = opened.filter((item) => !item.tax && item.party === party);
      const sagaAccount = invoice.partnerAccount ?? undefined;
      const account =
        own.length === 1
          ? own[0]!.account
          : (view.account(sagaAccount?.replace(/\./g, '')) ?? view.account(sagaAccount))?.code;
      const outstanding = money(invoice.unpaidAsOf!);
      if (!account || !party || !partyId) return keep('CARRY_INVOICE_PARTY', vat?.net);
      if (!outstanding || !invoice.number) return keep('CARRY_INVOICE_AMOUNT', vat?.net);
      // A purchase is carried with a full deduction only when the filings release its whole
      // share or its booking note defers all its VAT; any other reading stays refused.
      const reading = deductions.get(invoice);
      if (reading !== undefined && reading !== 'fromRelease' && reading !== 'fromBooking')
        return keep('CARRY_INVOICE_DEDUCTION', vat?.net);
      const deduction = reading === undefined ? undefined : ('full' as const);
      rows.push({ invoice, account, party, partyId, outstanding, deduction });
    }
    const adjusted = carriedOpening(
      opened,
      rows.map((row) => ({
        account: row.account,
        party: row.party,
        outstanding: row.outstanding,
        sale: row.invoice.direction === 'sale',
      })),
    );
    if ('code' in adjusted) return keep(adjusted.code, vat?.net);
    const general = openingInputs(adjusted.balances, {
      date: openingDate,
      evidenceId: evidence.get(first)!,
      source: view.source,
      partyId: (key) => partyIds.get(key),
    });
    if ('code' in general) return keep(`CARRY_${general.code}`, vat?.net);
    // The treatment reads the invoices' documents: they are recorded first.
    const documents: RecordedInvoice[] = [];
    for (const row of rows) {
      const recorded = await record(row.invoice, row.partyId);
      if ('code' in recorded) return keep('CARRY_INVOICE_DOCUMENT', vat?.net);
      documents.push(recorded);
    }
    const posted = await book('ledger.general', general.general, []);
    openingSubjects.add(`opening:${openingDate}`);
    if (!posted.ok) return keep(`CARRY_GENERAL:${posted.refusal.code}`, vat?.net);
    const entryId = posted.proposal.entry!.id;
    const carried = await book(
      'vat.carryDeferred',
      {
        date: openingDate,
        evidenceId: evidence.get(first)!,
        openingEntryId: entryId,
        counterAccount: carryCounterAccount,
        invoices: rows.map((row, index) => ({
          documentId: documents[index]!.documentId,
          partyId: row.partyId,
          outstanding: row.outstanding,
          controlAccount: row.account,
          ...(row.deduction ? { deduction: row.deduction } : {}),
        })),
      },
      [],
    );
    if (!carried.ok) {
      const reversal = await book(
        'ledger.reverse',
        {
          entryId,
          date: openingDate,
          evidenceId: evidence.get(first)!,
          reason:
            'Preluarea TVA neexigibile pe facturi a fost refuzată; soldurile inițiale se înregistrează din nou, cu soldul contului 4428.',
          method: 'red',
        },
        [],
      );
      if (!reversal.ok) throw new ReplayError('OPENING_CARRY_REVERSAL');
      // A legal parameter the register lacks: the first, by date, named by key and axis.
      if (carried.ruleGaps?.length) {
        const gap = [...carried.ruleGaps].sort(
          (a, b) => order(a.date, b.date) || order(a.key, b.key),
        )[0]!;
        state.ruleGap = {
          key: gap.key,
          axis: gap.axis,
          month: gap.date.slice(0, 7),
        } satisfies RuleGapMonth;
      }
      // The profile facts the carry asks for: each axis from the earliest month it needs. The
      // treatment asks one at a time (the opening's date first, then each invoice's tax point),
      // so the month of the earliest invoice it carries says how far back the facts must reach.
      if (carried.profile) {
        const needed: Record<string, string> = {};
        for (const { axis, from } of carried.profile)
          if (needed[axis] === undefined || from.slice(0, 7) < needed[axis]!)
            needed[axis] = from.slice(0, 7);
        state.profileNeeded = sorted(needed);
        const dates = rows.flatMap((row) =>
          row.invoice.bookingDate ? [row.invoice.bookingDate] : [],
        );
        if (dates.length) state.profileFrom = dates.sort(order)[0]!.slice(0, 7);
      }
      return keep(`CARRY_REFUSED:${carried.refusal.code}`, vat?.net);
    }
    for (const { ref, key } of general.newItems)
      items.set(key, derivedId(posted.proposal.id, 'openItem', ref));
    for (const [index, row] of rows.entries()) {
      const id = derivedId(carried.proposal.id, 'openItem', `vat-${index}`);
      if (!carried.proposal.effect?.openItems.some((item) => item.id === id))
        throw new ReplayError('OPEN_ITEM_IDENTITY');
      items.set(itemKey(row.account, row.party, row.invoice.number!, 'RON'), id);
      cashVat!.carriedByTreatment(
        row.invoice,
        documents[index]!,
        carried.proposal.entry!.id,
        carried.proposal.effect!.taxEntries,
      );
    }
    opening.items = general.newItems.length + rows.length;
    state.carry = 'posted';
    return true;
  };
  const balances = openingBalances(first.filing.filed, view);
  if ('code' in balances) {
    opening.refused = balances.code;
    openingRefused({ stage: 'translate', code: balances.code, message: '' });
  } else {
    opening.balances = balances.balances.length;
    opening.unknown = balances.unknown;
    opening.outsideDoubleEntry = synthetics(balances.outside.map((item) => item.account));
    // Books that open with nothing post no opening entry.
    const inputs = !balances.balances.length
      ? null
      : openingInputs(balances.balances, {
          date: openingDate,
          evidenceId: evidence.get(first)!,
          source: view.source,
          partyId: (key) => partyIds.get(key),
        });
    if (inputs === null) opening.treatment = 'none';
    else if ('code' in inputs) {
      opening.refused = inputs.code;
      openingRefused({ stage: 'translate', code: inputs.code, message: '' });
    } else if (
      saga &&
      cashVat &&
      balances.balances.some((item) => item.tax) &&
      (await carryOpening(balances.balances))
    ) {
      opening.treatment = 'ledger.general';
    } else {
      opening.items = inputs.newItems.length;
      const general = await book('ledger.general', inputs.general, inputs.newItems);
      openingSubjects.add(`opening:${openingDate}`);
      if (general.ok) opening.treatment = 'ledger.general';
      else {
        // ledger.general records no tax entries: a VAT account's balance needs the journal.
        opening.ledgerGeneral = { stage: general.refusal.stage, code: general.refusal.code };
        opening.carriedVatAccounts = synthetics(
          balances.balances.filter((item) => item.tax).map((item) => item.account),
        );
        const subject = migrationSubject(view.source, `opening/${openingDate}`);
        openingSubjects.add(subject);
        const migration = await book('migration.journal', inputs.migration, inputs.newItems);
        if (migration.ok) opening.treatment = 'migration.journal';
        else {
          opening.migrationJournal = {
            stage: migration.refusal.stage,
            code: migration.refusal.code,
          };
          openingRefused(migration.refusal);
        }
      }
    }
  }

  // Every period's transactions, then its comparison.
  const invoices = invoiceIndex(
    periods.map((item) => item.filing.filed),
    view,
  );
  const read = <T>(operation: string, body: unknown) => invoke<T>(operation, body);
  const transactions = {
    read: 0,
    posted: 0,
    memo: 0,
    refused: 0,
    refusedByReason: {} as Record<string, number>,
  };
  const settlementCounts = {
    byDocument: 0,
    unallocated: {} as Record<string, number>,
    reusedKeys: 0,
    importMarkersAttached: 0,
  };
  const refusals: { reason: string; period: number; accounts: string[] }[] = [];
  const refusedTransactions: RefusedTransaction[] = [];
  const postings = new Map<string, 'posted' | 'refused'>();
  const attribution = new BalanceAttribution();
  const questions: QuestionOccurrence[] = [];
  const privateTransactions: {
    period: string;
    reference: string;
    subject: string;
    outcome: string;
    accounts: string[];
    questions: ReturnType<typeof privateQuestion>[];
    refusal?: Refusal;
  }[] = [];
  const readingAccounts = new Map<string, Set<string>>();
  const diverged: { period: number; accounts: string[] }[] = [];
  const periodSummaries = [];
  const touched = new Map<string, number>();
  const reconciled: Difference[] = [];
  const causes = input.causes ?? [];
  const baselessMarkers: { month: string; code: string; base: string | null }[] = [];
  const replayed: ReplayedTransaction[] = [];
  /** Posted transactions whose deferred VAT names no invoice, or releases a carried one. */
  const deferredTransactions: {
    period: string;
    subject: string;
    cause: DeferredCause;
    invoices: string[];
    entryId: string | null;
    unattributed: { effect: 'deferred' | 'deducted'; month: string }[];
    leftOpen: LeftOpen[];
  }[] = [];
  /** A transaction the translation refused, as a deferred VAT candidate by its filed lines: one
   * moving 4428 against 4426 or 4427 releases, another one on 4428 books. */
  const refusedKind = (transaction: D406FiledTransaction): DeferredKind | null => {
    const families = new Set(
      transaction.lines.map((line) => view.account(line.account)?.code.split('.')[0]),
    );
    if (!families.has('4428')) return null;
    return families.has('4426') || families.has('4427') ? 'release' : 'booking';
  };
  for (const [index, period] of periods.entries()) {
    const yearId = await ensureYear(Number(period.start.slice(0, 4)));
    const filedPeriodBooks = period.filing.filed;
    const links = linkedDocuments(filedPeriodBooks);
    const context = {
      mapping: view,
      filed: filedPeriodBooks,
      periodStart: period.start,
      evidenceId: evidence.get(period)!,
      items,
      partyId: (key: string) => partyIds.get(key),
      invoices,
      postings,
      transactionReadings: base.transactionReadings,
      ...(input.readings ? { readings: input.readings } : {}),
    };
    const sources = new Map<string, SourceJournalTransaction>();
    const refused = new Map<string, Refusal>();
    const assumptionsBySubject = new Map<string, string[]>();
    const notes: {
      subject: string;
      month: string;
      note: SettlementNote;
      assumptions: string[];
      notes: string[];
    }[] = [];
    const reusedKeys: {
      subject: string;
      month: string;
      reuse: ReusedKey;
      assumptions: string[];
      notes: string[];
    }[] = [];
    const notesBySubject = new Map<string, string[]>();
    const references = new Set<string>();
    let posted = 0;
    let memo = 0;
    for (const journal of filedPeriodBooks.generalLedgerEntries.journals)
      for (const transaction of journal.transactions) {
        transactions.read++;
        const translated = translateTransaction(journal, transaction, context, links);
        if (references.has(translated.reference)) throw new ReplayError('REFERENCE_DUPLICATE');
        references.add(translated.reference);
        const subject = migrationSubject(view.source, translated.reference);
        // With a SAGA dump, the deferred VAT the transaction books or releases names its invoice.
        const linked =
          cashVat && translated.ok
            ? await cashVat.link(
                transaction.id,
                translated.input,
                links.get(transaction.id ?? '')?.invoices.length ?? 0,
                record,
                {
                  date: translated.input.date,
                  month: transactionMonth(transaction) ?? period.period,
                },
              )
            : null;
        if (cashVat && !translated.ok) {
          const kind = refusedKind(transaction);
          if (kind) cashVat.refusedBeforeLink(kind);
        }
        sources.set(subject, translated.comparison);
        assumptionsBySubject.set(subject, translated.assumptions);
        notesBySubject.set(
          subject,
          linked?.notes.length ? [...translated.notes, ...linked.notes] : translated.notes,
        );
        for (const id of translated.assumptions) touched.set(id, (touched.get(id) ?? 0) + 1);
        for (const id of translated.assumptions.filter((id) => id.startsWith('transactions.')))
          for (const account of translated.accounts) {
            const ids = readingAccounts.get(account) ?? new Set<string>();
            ids.add(id);
            readingAccounts.set(account, ids);
          }
        let refusal: Refusal | undefined;
        let isMemo = false;
        let entryId: string | null = null;
        if (!translated.ok) refusal = { stage: 'translate', ...translated.refusal };
        else {
          const result = await book(
            'migration.journal',
            linked?.input ?? translated.input,
            translated.newItems,
          );
          if (!result.ok) linked?.refuse();
          if (result.ok) {
            entryId = result.proposal.entry?.id ?? null;
            const accounts = transaction.lines.map((line) => view.account(line.account)?.code);
            const month = transactionMonth(transaction) ?? period.period;
            // An import's VAT paid at customs booked from its marker's 4426 line: its base no
            // block states, wherever the marker sits; the filing's is its VAT at its rate.
            const imports = new Set<string>();
            const importCodes = new Set<string>();
            for (const entry of (linked?.input ?? translated.input).taxEntries)
              if (
                entry.attributes?.role === 'marker' &&
                isImportPaidCode(entry.code) &&
                money(entry.amount) !== '0.00' &&
                entry.attributes.saftTaxCode
              ) {
                imports.add(`${entry.attributes.sourceLine}/${entry.attributes.sourceBlock}`);
                importCodes.add(entry.attributes.saftTaxCode);
                baselessMarkers.push({
                  month,
                  code: entry.attributes.saftTaxCode,
                  base: importBase(entry.code, entry.amount),
                });
              }
            // Off the VAT accounts, the base is the line's amount (an exempt purchase's), but
            // not an import's, whose line is the VAT a customs agent paid: unknown when the
            // transaction booked no import of its code, and none at all when it did, the marker
            // repeating on the agent's line (462) the import its 4426 line books.
            for (const [l, blocks] of comparedTaxes(
              transaction,
              accounts,
              input.readings,
            ).entries())
              for (const [b, block] of blocks.entries())
                if (blockRole(block) === 'marker' && block.code) {
                  const index = (transaction.lines[l]!.tax ?? []).indexOf(block);
                  if (imports.has(`${l}/${index < 0 ? b : index}`)) continue;
                  const imported = d406CodeReadings(block.code).some((item) =>
                    isImportPaidCode(item.code),
                  );
                  if (imported && importCodes.has(block.code)) continue;
                  baselessMarkers.push({
                    month,
                    code: block.code,
                    base: imported ? null : money(transaction.lines[l]!.amount?.amount),
                  });
                }
            if (linked) {
              linked.commit(result.proposal.entry?.id ?? '');
              if (linked.cause)
                deferredTransactions.push({
                  period: period.period,
                  subject,
                  cause: linked.cause,
                  entryId: result.proposal.entry?.id ?? null,
                  invoices: linked.invoices,
                  unattributed: linked.unattributed,
                  leftOpen: linked.leftOpen,
                });
            }
            isMemo = result.proposal.effect?.journalClass === 'memo';
            if (isMemo) {
              memo++;
              transactions.memo++;
            } else {
              posted++;
              transactions.posted++;
            }
            settlementCounts.byDocument += translated.settledByDocument;
            settlementCounts.reusedKeys += translated.reused.length;
            for (const reuse of translated.reused)
              reusedKeys.push({
                subject,
                month: transactionMonth(transaction) ?? period.period,
                reuse,
                assumptions: translated.assumptions,
                notes: translated.notes,
              });
            settlementCounts.importMarkersAttached += translated.notes.filter(
              (note) => note === 'IMPORT_MARKER_ATTACHED',
            ).length;
            for (const note of translated.settlements) {
              count(settlementCounts.unallocated, note.reason);
              notes.push({
                subject,
                month: transactionMonth(transaction) ?? period.period,
                note,
                assumptions: translated.assumptions,
                notes: translated.notes,
              });
            }
          } else refusal = result.refusal;
        }
        postings.set(postingKey(period.start, transaction.id), refusal ? 'refused' : 'posted');
        replayed.push({
          month: transactionMonth(transaction) ?? period.period,
          id: transaction.id ?? '',
          entryId,
          outcome: refusal ? 'refused' : isMemo ? 'memo' : 'posted',
          subject,
          transaction,
          accounts: Object.fromEntries(
            transaction.lines.flatMap((line) => {
              const code = view.account(line.account)?.code;
              return line.account !== undefined && code !== undefined
                ? [[line.account, syntheticOf(code)]]
                : [];
            }),
          ),
        });
        const pending = isMemo
          ? ['zero-transaction' as const]
          : refusal
            ? refusalQuestions(refusal.code)
            : [];
        for (const kind of pending)
          questions.push({ kind, period: period.period, subject, accounts: translated.accounts });
        privateTransactions.push({
          period: period.period,
          reference: translated.reference,
          subject,
          outcome: refusal ? 'refused' : isMemo ? 'memo' : 'posted',
          accounts: translated.accounts,
          questions: pending.map(privateQuestion),
          ...(refusal ? { refusal } : {}),
        });
        if (refusal) {
          attribution.refuse(index, transaction, view.engineAccount, {
            reason: 'REFUSED_TRANSACTION',
            period: period.period,
            subject,
            questions: pending,
            class: mappingRefusals.has(refusal.code) ? 'mapping' : 'unsupported',
          });
          refused.set(subject, refusal);
          transactions.refused++;
          const reason = `${refusal.stage}:${refusal.code}`;
          count(transactions.refusedByReason, reason);
          refusals.push({ reason, period: index, accounts: translated.accounts });
          refusedTransactions.push({
            month: transactionMonth(transaction) ?? period.start.slice(0, 7),
            subject,
            reason,
            accounts: translated.accounts,
            taxes: transaction.lines.flatMap((line) =>
              (line.tax ?? []).flatMap((block) =>
                block.code ? [{ type: block.type ?? '', code: block.code }] : [],
              ),
            ),
          });
        }
      }

    // Balances: the period's own comparison and the filed chain from the previous period.
    const engineBalances = await readEngineBalances(read, yearId, period.start, period.end);
    const balanceResult = compareBalances(
      [filedPeriodBooks],
      [engineBalances],
      view.engineAccount,
      {
        zeroPresence: 'separate',
      },
    );
    const previous = periods[index - 1];
    const chain = previous
      ? separateZeroPresence(
          checkSourceChain([previous.filing.filed, filedPeriodBooks]).findings.filter(
            (item) => item.kind !== 'source-balance-both-sides',
          ),
        )
      : [];
    const chainQuestions = attribution.chain(index, chain, view.engineAccount);
    if (chainQuestions.length || chain.some((item) => item.kind === 'source-chain-gap'))
      questions.push({
        kind: 'filed-chain-break',
        period: period.period,
        accounts: chainQuestions,
      });
    const balanceRows = new Map(balanceResult.rows.map((row) => [row.account, row]));
    const balanceDifferences = [...balanceResult.differences, ...chain].map((item) => {
      const assumptions = [
        ...new Set([
          ...(item.locator.account ? view.engineAccountAssumptions(item.locator.account) : []),
          ...(item.locator.account ? (readingAccounts.get(item.locator.account) ?? []) : []),
          ...(item.locator.account && balanceKinds.has(item.kind)
            ? view.placeholderAccountAssumptions(item.locator.account)
            : []),
          ...(item.locator.sourceAccount
            ? view.sourceAccountAssumptions(item.locator.sourceAccount)
            : []),
        ]),
      ].sort(order);
      return withContext(item, {
        ...(assumptions.length ? { assumptions } : {}),
        ...causeOf(
          item,
          accountAssumed(assumptions) &&
            !(item.locator.account && attribution.concerns(item.locator.account)),
        ),
        ...(!item.locator.account || outsideDoubleEntry(item.locator.account)
          ? {}
          : attribution.explain(item, balanceRows.get(item.locator.account), index)),
      });
    });
    // Journals: every posted migration entry of the period but the opening.
    const engineEntries = (
      await readEngineJournals(read, period.start, period.end, 500, taxView)
    ).filter(
      (entry) =>
        entry.subject.startsWith(`migration:${view.source}:`) &&
        !openingSubjects.has(entry.subject),
    );
    const journalDifferences = compareJournals(
      [...sources.values()],
      engineEntries,
      view.engineAccount,
    ).map((item) => {
      const subject = item.locator.subject;
      const assumptions = subject ? (assumptionsBySubject.get(subject) ?? []) : [];
      const translation = subject ? (notesBySubject.get(subject) ?? []) : [];
      const refusal = subject ? refused.get(subject) : undefined;
      if (refusal && item.kind === 'journal-only-source')
        return withContext(
          { ...item, engine: { refused: refusal } },
          {
            ...(assumptions.length ? { assumptions } : {}),
            ...(translation.length ? { notes: translation } : {}),
            refusal,
            cause: {
              class: mappingRefusals.has(refusal.code) ? 'mapping' : 'unsupported',
              reason: `refused:${refusal.code}`,
            },
          },
        );
      const source = subject ? sources.get(subject) : undefined;
      const tax = item.kind === 'journal-tax' || item.kind === 'journal-tax-evidence';
      const filed = source?.transaction.lines.flatMap((line) => line.tax ?? []) ?? [];
      // A tax withheld at source has no place in the journal treatment; a VAT marker a return
      // needs states no base, so the engine holds none for it.
      const otherTax = tax && filed.some((block) => block.type !== '300');
      const baseless = tax && filed.some((block) => blockRole(block) === 'marker');
      return withContext(item, {
        ...(assumptions.length ? { assumptions } : {}),
        ...(translation.length ? { notes: translation } : {}),
        ...(otherTax
          ? { cause: { class: 'unsupported' as const, reason: 'TAX_WITHOUT_PLACE' } }
          : baseless
            ? { cause: { class: 'missing-evidence' as const, reason: 'MARKER_WITHOUT_BASE' } }
            : causeOf(item, accountAssumed(assumptions))),
      });
    });
    const settlementDifferences = notes.map(({ subject, month, note, assumptions, notes }) =>
      withContext(
        difference({
          kind: 'replay-settlement-unallocated',
          period: month,
          locator: { subject, field: `lines.${note.line}` },
          accounts: [note.account],
          source: note.document,
          engine: { reason: note.reason },
        }),
        {
          ...(assumptions.length ? { assumptions } : {}),
          ...(notes.length ? { notes } : {}),
          cause: { class: note.class, reason: note.reason },
        },
      ),
    );
    // An invoice whose document key already names an item opens its own; the key is ambiguous
    // from then on, and payments naming it go to the party's unallocated item.
    const reuseDifferences = reusedKeys.map(({ subject, month, reuse, assumptions, notes }) =>
      withContext(
        difference({
          kind: 'replay-invoice-key-reused',
          period: month,
          locator: { subject, field: `lines.${reuse.line}` },
          accounts: [reuse.account],
          source: reuse.document,
          engine: { reason: 'INVOICE_KEY_REUSED' },
        }),
        {
          ...(assumptions.length ? { assumptions } : {}),
          ...(notes.length ? { notes } : {}),
          cause: { class: 'source-inconsistency', reason: 'INVOICE_KEY_REUSED' },
        },
      ),
    );
    reconciled.push(
      ...(
        await input.store.reconcile(`balances:${period.period}`, balanceDifferences, causes)
      ).filter((item) => item.scope === `balances:${period.period}`),
      ...(
        await input.store.reconcile(`journals:${period.period}`, journalDifferences, causes)
      ).filter((item) => item.scope === `journals:${period.period}`),
      ...(
        await input.store.reconcile(
          `replay:${period.period}`,
          [...settlementDifferences, ...reuseDifferences, ...(extra.get(period.period) ?? [])],
          causes,
        )
      ).filter((item) => item.scope === `replay:${period.period}`),
    );
    const balanceFindings = balanceDifferences.filter((item) => balanceKinds.has(item.kind));
    const outside = balanceFindings.filter(
      (item) => item.context?.cause?.reason === 'OUTSIDE_DOUBLE_ENTRY',
    );
    const relevant = balanceFindings.filter((item) => !outside.includes(item));
    const unexplained = relevant.filter((item) => !item.context?.attributions?.length);
    const unmatchedAccounts = attribution
      .unexplainedAccounts(balanceRows, index)
      .filter((account) => !outsideDoubleEntry(account));
    const unexplainedAccounts = [
      ...new Set([...unexplained.flatMap((item) => item.accounts), ...unmatchedAccounts]),
    ];
    const state =
      unexplained.length || unmatchedAccounts.length
        ? 'unexplained'
        : relevant.length
          ? 'explained'
          : 'balanced';
    const periodCauses = [
      ...new Set(
        relevant.flatMap((item) => item.context?.attributions?.map((cause) => cause.reason) ?? []),
      ),
    ]
      .sort(order)
      .map((reason) => {
        const findings = relevant.filter((item) =>
          item.context?.attributions?.some((cause) => cause.reason === reason),
        );
        const named = findings.flatMap((item) =>
          item.context!.attributions!.filter((cause) => cause.reason === reason),
        );
        return {
          reason,
          differences: findings.length,
          accounts: synthetics(findings.flatMap((item) => item.accounts)),
          questions: [...new Set(named.flatMap((item) => item.questions))].sort(order),
          transactions: new Set(named.flatMap((item) => item.subject ?? [])).size,
        };
      });
    diverged.push({ period: index, accounts: unexplainedAccounts });
    periodSummaries.push({
      period: period.period,
      transactions: references.size,
      posted,
      memo,
      refused: refused.size,
      state,
      balanced: state === 'balanced',
      causes: periodCauses,
      unexplained: {
        differences: unexplained.length,
        accounts: synthetics(unexplainedAccounts),
      },
      outsideDoubleEntry: {
        differences: outside.length,
        accounts: synthetics(outside.flatMap((item) => item.accounts)),
      },
      balanceDifferences: relevant.length,
      journalDifferences: journalDifferences.length,
    });
  }

  // Every transaction with a line on 4428 ended linked, carried or under one cause.
  if (cashVat && !cashVat.balanced()) throw new ReplayError('DEFERRED_ACCOUNTING');
  if (input.after)
    await input.after({
      ...newBooks,
      opening: {
        date: openingDate,
        treatment: typeof opening.treatment === 'string' ? opening.treatment : null,
        carriedVatAccounts: (opening.carriedVatAccounts as string[] | undefined) ?? [],
      },
      refused: refusedTransactions,
      baselessMarkers,
      replayed,
      ...(cashVat
        ? {
            deferred: {
              unattributed: deferredTransactions.flatMap(
                ({ subject, cause, entryId, unattributed }) =>
                  unattributed.map((item) => ({ ...item, subject, entryId, cause })),
              ),
              unlinked: deferredTransactions.flatMap(({ entryId }) => (entryId ? [entryId] : [])),
              carried: carriedVat.value,
              leftOpen: deferredTransactions.flatMap(({ cause, leftOpen }) =>
                leftOpen.map((item) => ({ ...item, cause })),
              ),
              invoices: saga!.index.documents.invoices
                .filter((invoice) => invoice.cashVat === true)
                .map((invoice) => ({
                  key: `${invoice.direction}:${invoice.id}`,
                  direction: invoice.direction,
                  bookingDate: invoice.bookingDate,
                  vat: invoice.vat,
                  releases: [...invoice.settlements, ...invoice.settlementsAfterAsOf].map(
                    (settlement) => ({
                      date: settlement.date,
                      vat: settlement.tvainc,
                      ...(settlement.kind === 'storno'
                        ? {
                            storno:
                              settlement.stornoInvoiceId === null
                                ? null
                                : `${invoice.direction}:${settlement.stornoInvoiceId}`,
                          }
                        : {}),
                    }),
                  ),
                  documentId: cashVat.documentOf(invoice),
                })),
            },
          }
        : {}),
    });

  const open = reconciled.filter((item) => item.status === 'open');
  const byClass = Object.fromEntries(classes.map((name) => [name, 0])) as Record<
    DifferenceClass,
    number
  >;
  const byKind: Record<string, number> = {};
  for (const item of open) {
    byClass[item.class]++;
    count(byKind, item.kind);
  }
  const summary = {
    company: input.alias,
    status: 'completed',
    periods: {
      selected: periods.length,
      refilingsCollapsed: collapsed.length,
      balanced: periodSummaries.filter((item) => item.state === 'balanced').length,
      explained: periodSummaries.filter((item) => item.state === 'explained').length,
      unexplained: periodSummaries.filter((item) => item.state === 'unexplained').length,
      list: periodSummaries,
    },
    openQuestions: summarizeQuestions(questions),
    mapping: base.mapping,
    labAssumptions: {
      ...base.labAssumptions,
      touchedTransactions: [...touched.values()].reduce((sum, value) => sum + value, 0),
      touchedDifferences: open.filter((item) => item.context?.assumptions?.length).length,
    },
    setup: {
      ...setup,
      analyticsRefused: sorted(setup.analyticsRefused),
      partiesRefused: sorted(setup.partiesRefused),
    },
    opening,
    transactions: {
      ...transactions,
      refusedByReason: sorted(transactions.refusedByReason),
      acknowledgedWarnings: sorted(acknowledged),
    },
    items: {
      created: items.size,
      settledByDocument: settlementCounts.byDocument,
      unallocatedSettlements: sorted(settlementCounts.unallocated),
      invoiceKeysReused: settlementCounts.reusedKeys,
      importMarkersAttached: settlementCounts.importMarkersAttached,
    },
    ...(cashVat
      ? {
          deferredVat: {
            documents: documentsRecorded.recorded,
            documentRefusals: sorted(cashVat.counts.documentRefusals),
            // Each candidate ends linked, carried or under one cause: candidates = linked
            // (+ carried) + the causes' sum, checked before the summary is written.
            bookings: {
              ...cashVat.counts.bookings,
              causes: sorted(cashVat.counts.bookings.causes),
            },
            releases: {
              ...cashVat.counts.releases,
              causes: sorted(cashVat.counts.releases.causes),
            },
            unattributedTransactions: deferredTransactions.filter(
              (item) => item.unattributed.length,
            ).length,
          },
        }
      : {}),
    refusalsAndBalances: sorted(
      Object.fromEntries(
        [...new Set(refusals.map((item) => item.reason))].map((reason) => {
          const own = refusedTransactions.filter((item) => item.reason === reason);
          const subjects = new Set(own.map((item) => item.subject));
          const exact = open.filter(
            (item) =>
              balanceKinds.has(item.kind) &&
              item.context?.attributions?.some(
                (cause) => cause.subject && subjects.has(cause.subject),
              ),
          );
          return [
            reason,
            {
              transactions: own.length,
              accounts: synthetics(own.flatMap((item) => item.accounts)),
              divergedAccounts: synthetics(exact.flatMap((item) => item.accounts)),
              exactlyAttributedDifferences: exact.length,
            },
          ];
        }),
      ),
    ),
    divergedAfterFiledChainBreak: synthetics(
      open
        .filter((item) =>
          item.context?.attributions?.some((cause) => cause.reason === 'AFTER_FILED_CHAIN_BREAK'),
        )
        .flatMap((item) => item.accounts),
    ),
    divergedOtherwise: synthetics(diverged.flatMap((item) => item.accounts)),
    differences: {
      total: open.length,
      byClass,
      byKind: sorted(
        Object.fromEntries(
          kinds.filter((kind) => byKind[kind]).map((kind) => [kind, byKind[kind]!]),
        ),
      ),
    },
  };
  return {
    status: 'completed' as const,
    summary,
    manifest: {
      ...base.manifest,
      transactions: privateTransactions,
      evidence: periods.map((item) => ({ period: item.period, evidenceId: evidence.get(item) })),
      assumptionsTouched: Object.fromEntries([...touched].sort(([a], [b]) => order(a, b))),
      ...(cashVat ? { deferredVat: deferredTransactions } : {}),
    },
  };
}

/** Structural causes only; numerical explanations require BalanceAttribution's exact check. */
function causeOf(item: Difference, assumed: boolean): NonNullable<Observation['context']> {
  if (sourceKinds.has(item.kind))
    return { cause: { class: 'source-inconsistency', reason: 'FILED_FILE_DISAGREES' } };
  if (item.kind === 'balance-presence-zero' || item.kind === 'source-chain-presence-zero')
    return { cause: { class: 'comparator', reason: 'ZERO_PRESENCE' } };
  if (
    balanceKinds.has(item.kind) &&
    item.locator.account !== undefined &&
    outsideDoubleEntry(item.locator.account)
  )
    return { cause: { class: 'unsupported', reason: 'OUTSIDE_DOUBLE_ENTRY' } };
  if (
    assumed &&
    (balanceKinds.has(item.kind) ||
      ['journal-lines', 'journal-only-source', 'journal-only-engine', 'journal-period'].includes(
        item.kind,
      ))
  )
    return { cause: { class: 'mapping', reason: 'LAB_ASSUMPTION' } };
  return {};
}

function withContext(item: Difference, context: NonNullable<Observation['context']>): Difference {
  return Object.keys(context).length ? { ...item, context } : item;
}
