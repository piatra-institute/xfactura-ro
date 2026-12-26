/*
 * One month of a SAGA company's invoices booked through the engine's own treatments: the books
 * open with the closing balances of the D406 the company filed for the month before, each
 * partner's balance as one item per invoice SAGA leaves unpaid at the month's start; each invoice
 * of the month is rendered as a private text file, recorded as evidence and as a document citing
 * it, proposed to its treatment, approved and posted; then the month's payments go through the
 * payment treatments, cash from a cash note rendered the same way and bank from a statement
 * rendered from SAGA's journal between the filed balances. Every invoice and settlement ends
 * `posted`, `question` or `gap` (outcomes.ts), and each posted entry is compared with the
 * accountant's note (compare.ts). Nothing is adjusted to pass a check, no identifier is
 * invented, and nothing a treatment refused goes through `ledger.general`.
 */
import { derivedId } from 'xfactura-core/hash';
import { questionOf } from 'xfactura-core/questions/kinds';
import { controlKindOf } from 'xfactura-core/ro/chart';
import {
  chartAccount,
  d406AmbiguousAccounts,
  d406StandardAccount,
} from 'xfactura-core/ro/saft/accounts';
import { cnpOfCode, isValidCnp, isValidIban } from 'xfactura-core/ro/identifiers';
import { addDays, monthEnd, monthStart, parseLocalDate, type Month } from 'xfactura-core/time';
import type { Actor } from '../../../xfactura-api/source/engine/kernel/commands';
import { wireError } from '../../../xfactura-api/source/engine/kernel/errors';
import { holdsCnp, nameWithoutCnps } from '../../../xfactura-api/source/engine/kernel/personal';
import type { ProposalView } from '../../../xfactura-api/source/engine/kernel/views';
import { add, decimal, delta, subtract } from '../compare/decimal';
import { comparePaths } from '../corpus/files';
import type { CompanyFiling } from '../mapping/corpus';
import { proposePartner } from '../mapping/partners';
import type { SagaDump } from '../mapping/sources';
import type {
  SagaDocuments,
  SagaInvoice,
  SagaInvoiceSettlement,
  SagaJournalRow,
} from '../read/saga-documents';
import { isZero, money, negate } from '../run/amounts';
import type { ReplayEngine } from '../run/engine';
import { openingInputs } from '../run/opening';
import type { ReplayMapping } from '../run/view';
import { MonthError, type MonthAssumptions } from './assumptions';
import { cnpsIn } from './redact';
import {
  balances,
  movementReference,
  renderStatement,
  statementEntries,
  type StatementEntry,
} from './bank';
import {
  compareEntry,
  noteLines,
  type EntryLine,
  type LineComparison,
  type NoteRow,
} from './compare';
import type {
  AccountOpenings,
  MonthJournalRow,
  PartnerAddress,
  Society,
  YearJournal,
} from './dump';
import {
  closingOf,
  filedBalance,
  type FiledLinks,
  openingLines,
  openingTargets,
  partnerAccountTarget,
  sagaLeaves,
  type OpeningLine,
  type SagaSplit,
  statementBalances,
  type UnpaidItem,
} from './opening';
import {
  driverGaps,
  driverQuestions,
  type ComparisonCause,
  type DriverCode,
  type LeftOutReason,
  type MonthState,
  type NotComparableReason,
  type OpeningCode,
  type BalanceCode,
  type ComparisonReading,
  type SagaBalanceCode,
  type OpeningMode,
} from './outcomes';
import {
  advanceDeductions,
  documentDate,
  isNegative,
  readInvoice,
  readReceipt,
  renderCashNote,
  type InvoiceReading,
  type OpenAdvance,
  type Rendering,
  type ShownParty,
  type Unread,
  zeroRateOf,
} from './render';

/** A code as the records and the summary name it: the engine's, or the driver's. */
export type Code =
  `engine:${string}` | `driver:${DriverCode | OpeningCode | BalanceCode | ComparisonReading}`;
const driver = (code: DriverCode | OpeningCode | BalanceCode | ComparisonReading): Code =>
  `driver:${code}`;

/** How a posted entry compares with its note; a difference the driver's own codes explain names
 * them (`known`). */
export type Comparison =
  (LineComparison & { known?: Code[] }) | { class: 'not-comparable'; reason: NotComparableReason };

/** A posted entry as the records keep it: its lines and tax entries, no identifiers. */
export type EntryView = {
  number: number | null;
  date: string;
  journal: string;
  lines: EntryLine[];
  taxEntries: {
    code: string;
    direction: string;
    base: string;
    amount: string;
    deductible: string;
    exigibility: string | null;
    taxPeriod: string | null;
  }[];
};

/** Why a record was not posted; `withdrawn` on the refusal of a proposal the run withdrew (true)
 * or could not withdraw (false), so that its subject does not stay held. */
type Refusal = {
  stage: string;
  code: Code;
  message: string;
  issues?: string[];
  withdrawn?: boolean;
};

export interface InvoiceRecord {
  /** SAGA's own key: INTRARI.ID_INTRARE or IESIRI.ID_IESIRE. */
  id: string;
  direction: 'purchase' | 'sale';
  state: MonthState;
  codes: Code[];
  /** The assumptions the reading of this invoice used, by name and value. */
  assumptions: string[];
  treatment: string | null;
  input: {
    saga: SagaInvoice;
    partner: SagaDump['partners'][number] | null;
    evidence: Rendering | null;
    document: Pick<InvoiceReading, 'kind' | 'body' | 'citations'> | null;
    proposal: unknown;
  };
  /** The document's checks, as the engine recorded them. */
  checks: { code: string; status: string }[] | null;
  acknowledged: string[];
  refusal: Refusal | null;
  /** Under `ADVANCE_BY_AMOUNT`: the partner's open advances of a negative line's amount, which
   * the line may deduct, by open item, document number and amount. */
  advances?: { openItem: string; document: string | null; amount: string }[];
  entry: EntryView | null;
  bookingNote: { noteId: string; rows: SagaJournalRow[] } | null;
  comparison: Comparison;
}

export interface SettlementRecord {
  /** SAGA's journal note (REGISTRU.ID_NOTA) the settlement is. */
  noteId: string;
  date: string;
  kind: 'cash' | 'bank' | 'other' | null;
  direction: 'receipt' | 'payment' | null;
  /** What the note does: settle invoices (NOTE_FACTURI), or move money between a bank account
   * and the cash desk through 581 (`transfer`), one side per note. */
  purpose: 'invoices' | 'transfer';
  state: MonthState;
  codes: Code[];
  treatment: string | null;
  /** The invoices it settles, by SAGA key, with what NOTE_FACTURI gives each: the month's, and
   * the earlier ones whose opening item it settles (`opening`). */
  invoices: {
    id: string;
    direction: 'purchase' | 'sale';
    amount: string | null;
    opening: boolean;
    booked: boolean;
    leftOut: Code | 'booked-with-receipt' | null;
    /** For an earlier invoice the books hold no item of: why. */
    why: Code[];
  }[];
  /** Invoices of other months the same note settles and no item carries: counted and left out. */
  leftOut: { id: string; direction: 'purchase' | 'sale'; reason: LeftOutReason }[];
  /** With `CASH_INFLOW_NOT_BOOKED`: the notes of the month up to the day that bring money into the
   * desk and that the run did not book, by kind (FEL_D and the rows' accounts), counted, with the
   * money they bring. */
  inflows:
    { kind: string | null; debit: string; credit: string; notes: number; amount: string }[] | null;
  input: { evidence: Rendering | null; proposal: unknown };
  acknowledged: string[];
  refusal: Refusal | null;
  entry: EntryView | null;
  note: { rows: readonly (SagaJournalRow | MonthJournalRow)[] } | null;
  comparison: Comparison;
}

/** An invoice booked before the month that SAGA leaves unpaid at the month's start. */
export interface OpeningInvoiceRecord {
  id: string;
  direction: 'purchase' | 'sale';
  /** What SAGA leaves unpaid at the end of the month before (`unpaidAsOf`). */
  unpaid: string | null;
  /** Whether the opening carries it as an item, and with its document. */
  item: boolean;
  document: boolean;
  codes: Code[];
  /** Why the invoice's document was not rendered: the reading's own code. */
  unread: Code | null;
  evidence: Rendering | null;
  /** The document's checks, as the engine recorded them. */
  checks: { code: string; status: string }[] | null;
  /** Why the item carries no document: the engine's refusal of it, or of the opening for it. */
  refusal: Refusal | null;
}

/** The opening of the books, as posted or as refused. */
export interface OpeningRecord {
  mode: OpeningMode;
  date: string | null;
  treatment: 'ledger.general' | 'migration.journal' | null;
  /** What did not open as the filing states it, one code per occurrence. */
  codes: Code[];
  /** Each refusal of a treatment the opening was proposed to, in order. */
  refusals: (Refusal & { treatment: string })[];
  lines: {
    account: string;
    side: 'D' | 'C';
    amount: string;
    item: { id: string; direction: 'purchase' | 'sale' } | 'unallocated' | null;
    /** SAGA's own balance of a bank or cash account the filing holds only as its synthetic. */
    saga: boolean;
    /** Present on the balance of a partner in `OPENING_PARTNER_CONFLICT`, opened as one item. */
    conflict?: true;
  }[];
  /** Each SAGA account under a bank or cash synthetic the filing holds alone: its balance opened
   * as SAGA's (`used`), or why SAGA's balances were not used. */
  treasury: { account: string; synthetic: string; outcome: 'used' | Code }[];
  entry: EntryView | null;
  /** The VAT on collection of earlier invoices carried per invoice after the general opening
   * (vat.carryDeferred): its entry, once posted. */
  carry: EntryView | null;
  /** The storno of that general opening when the carry was refused: the books then open as
   * without the carry, in `entry`. */
  reversal: EntryView | null;
  invoices: OpeningInvoiceRecord[];
}

/** A bank account of the month and the statement rendered for it. */
export interface StatementRecord {
  account: string;
  /** The SOCIET field the assumptions file names for the account's IBAN. */
  field: 'C1' | 'C2' | null;
  state: 'recorded' | 'question' | 'gap';
  codes: Code[];
  /** Where the balances come from: the filed accounts the mapping maps to the account
   * (`filed`, naming them), or SAGA's books checked against the filed synthetic (`saga`, naming
   * it). */
  balances: { source: 'filed'; accounts: string[] } | { source: 'saga'; synthetic: string } | null;
  /** Why neither gave the balances, and on which date (none when it is not one date's). */
  balanceRefusal: { code: Code; date: string | null } | null;
  opening: string | null;
  closing: string | null;
  entries: StatementEntry[];
  evidence: Rendering | null;
  refusal: Refusal | null;
}

type Counts = Record<string, number>;
type Tally = {
  total: number;
  byState: Counts;
  byCode: Counts;
  byDirection: Record<string, { total: number; byState: Counts }>;
  comparison: { byClass: Counts; byCause: Counts; notComparable: Counts };
};

export interface MonthSummary {
  schemaVersion: 1;
  assumptions: Record<string, string>;
  opening: {
    mode: OpeningMode;
    treatment: string | null;
    /** The codes of each treatment's refusal before the one that posted, or of all of them. */
    refused: Record<string, string>;
    byCode: Counts;
    /** Why earlier invoices' documents were not rendered, by the reading's code. */
    unread: Counts;
    lines: number;
    /** Lines whose balance is SAGA's, checked against the filed synthetic. */
    fromSaga: number;
    /** SAGA's accounts under the bank and cash synthetics the filing holds alone: opened at
     * SAGA's balance, or not, by code. */
    treasury: { used: number; refused: Counts };
    /** SAGA's year-start formula checked on the accounts SAGA books on that the filing of the
     * month before holds itself: how many were compared, and how many differ (any refuses every
     * SAGA balance, `SAGA_OPENING_UNVERIFIED`). */
    sagaCheck: { compared: number; disagreed: number };
    /** Items of earlier invoices, those with their document, the unallocated ones, and the
     * invoices whose deferred VAT vat.carryDeferred carries. */
    items: { invoices: number; withDocument: number; unallocated: number; carried: number };
    outsideDoubleEntry: number;
    unknown: number;
  };
  bank: {
    accounts: number;
    statements: {
      recorded: number;
      byCode: Counts;
      /** Where the statements' balances come from: the filings through the mapping, SAGA's books
       * checked against a filed synthetic, or neither, by code. */
      balances: { filed: number; saga: number; refused: Counts };
    };
    movements: { recorded: number; settled: number };
  };
  invoices: Tally;
  /** Settlements of invoices and transfers through 581; `sharedWithBooking` counts the notes that
   * are also a month invoice's booking note, whose comparisons see each other's rows. */
  settlements: Tally & {
    leftOut: Counts;
    byPurpose: Counts;
    sharedWithBooking: number;
  };
  setup: {
    profile: { recorded: number; refused: Counts };
    parties: {
      created: number;
      cnpRecorded: number;
      details: { recorded: number; missing: number };
      refused: Counts;
    };
    accounts: { created: number; refused: Counts };
    treasury: { created: number; refused: Counts };
  };
  acknowledged: Counts;
  /** Proposals the run gave up on (blocked, or refused at approval or posting), withdrawn so that
   * their subjects are free; the withdrawals refused, by code. */
  withdrawn: { proposals: number; refused: Counts };
  /** Posted records whose acknowledged warnings include a legal choice the run confirmed on its
   * own (art. 298 for a vehicle, Legea nr. 70/2015 for cash), and how often each. */
  acknowledgedLegal: { records: number; byCode: Counts };
  /** Facts the run filled in where the dump says nothing, counted: the document date read from
   * DATA, a partner or an address read as Romanian without a country, an empty CONTURI balance
   * column read as zero, a filed partner without a closing balance read as zero. */
  filled: {
    documentDate: number;
    partnerCountry: number;
    addressCountry: number;
    accountOpeningZero: number;
    filedPartnerZero: number;
  };
  sourceFindings: Counts;
}

export interface MonthRun {
  opening: OpeningRecord;
  statements: StatementRecord[];
  invoices: InvoiceRecord[];
  settlements: SettlementRecord[];
  summary: MonthSummary;
  /**
   * Never written: each partner code of the dump or the filing that holds a CNP, as it is written
   * (a tax code, a SAF-T id, a partner code), and each CNP it holds, which the records carry as
   * the marker wherever they stand (`redactCnps`).
   */
  cnpCodes?: string[];
}

const count = (counts: Counts, key: string, by = 1) => {
  counts[key] = (counts[key] ?? 0) + by;
};
const sortedCounts = (counts: Counts): Counts =>
  Object.fromEntries(Object.entries(counts).sort(([a], [b]) => comparePaths(a, b)));
/** SAGA keys in their numeric order when they are numbers. */
const byKey = (a: string, b: string) =>
  /^\d+$/.test(a) && /^\d+$/.test(b)
    ? a.length - b.length || comparePaths(a, b)
    : comparePaths(a, b);
const inMonth = (date: string | null, first: string, last: string) =>
  date !== null && date >= first && date <= last;
const positive = (value: string | null) => {
  const parsed = value === null || money(value) === null ? null : decimal(value);
  return parsed !== null && parsed.units > 0n;
};
const sameAmount = (a: string, b: string) => subtract(decimal(a)!, decimal(b)!).units === 0n;

/** The filed D406 the month opens and closes on, found as the journal replay finds a company's
 * filings (`scripts/differential/journal.ts`). */
export type MonthFilings =
  | { status: 'none'; code: 'OPENING_ALIAS_MISSING' }
  | {
      status: 'read';
      view: ReplayMapping;
      /** Whether the mapping still has decisions a person has not confirmed. */
      /** What the mapping still lacks a person's decision on, with the filed account it names
       * (`sourceId`): an unresolved bank or cash synthetic (`treasury`, its filed code) is not one
       * when SAGA's own accounts under it make up its balance. */
      blockers: { code: string; path: string; sourceId: string | null; treasury: string | null }[];
      /** The filing of the month before, whose closing balances open the books. */
      previous: CompanyFiling | null;
      /** The month's own filing, whose closing balances close the bank statements. */
      current: CompanyFiling | null;
    };

/** The month's books from a SAGA dump: what `bookSagaMonth` needs. */
export interface MonthInput {
  /** Read with `asOf` the end of the month before. */
  documents: SagaDocuments;
  dump: SagaDump;
  society: Society | null;
  /** The REGISTRU rows of the year up to the month's end. */
  journal: YearJournal;
  /** CONTURI's balances at the year's start (`readAccountOpenings`); null without them. */
  accountOpenings: AccountOpenings | null;
  /** The partners' addresses (`readPartnerAddresses`). */
  addresses: ReadonlyMap<string, PartnerAddress>;
  filings: MonthFilings;
  month: string;
  assumptions: MonthAssumptions;
  /** Opens the private engine on its pinned clock. */
  open: (clock: number) => Promise<ReplayEngine>;
}

/** The engine's clock for a month: noon UTC on the day after it, whatever today is. */
export function monthClock(month: string): number {
  return Date.parse(`${addDays(monthEnd(month as Month), 1)}T12:00:00Z`);
}

const folded = (text: string) =>
  text
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '');

/** The company whose books these are: SOCIET's row, which a stated company must agree with
 * (its code, and its name without case, diacritics or punctuation), or the stated company of a
 * dump without SOCIET. */
export function monthCompany(
  society: Society | null,
  assumptions: MonthAssumptions,
): { name: string; cui: string; source: 'societ' | 'stated' | 'societ+stated' } {
  const stated = assumptions.company;
  if (society) {
    if (
      stated &&
      (stated.cui !== society.cui ||
        (society.name !== null && folded(stated.name) !== folded(society.name)))
    )
      throw new MonthError('MONTH_COMPANY_MISMATCH');
    const name = society.name ?? stated?.name;
    if (!name || name.length < 2 || name.length > 200)
      throw new MonthError('MONTH_COMPANY_UNSTATED');
    return { name, cui: society.cui, source: stated ? 'societ+stated' : 'societ' };
  }
  if (!stated) throw new MonthError('MONTH_COMPANY_UNSTATED');
  return { ...stated, source: 'stated' };
}

export async function bookSagaMonth(input: MonthInput): Promise<MonthRun> {
  const { month } = input;
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new MonthError('SAGA_MONTH_USAGE');
  const company = monthCompany(input.society, input.assumptions);
  const first = monthStart(month as Month) as string;
  const last = monthEnd(month as Month) as string;
  const year = Number(month.slice(0, 4));
  const books = await input.open(monthClock(month));
  try {
    return await run(books, { ...input, company, first, last, year });
  } finally {
    await books.close();
  }
}

type Context = MonthInput & {
  company: ReturnType<typeof monthCompany>;
  first: string;
  last: string;
  year: number;
};

/** Where an invoice stands once its booking is tried. */
type Booked = {
  record: InvoiceRecord;
  documentId: string | null;
  openItem: string | null;
  partyId: string | null;
};

/** An open item a settlement allocates to: a month invoice's, or the opening's. */
type Item = { openItem: string; partyId: string | null; documentId: string | null };

type Bank =
  | {
      ready: true;
      movements: Map<string, { id: string; amount: string }[]>;
    }
  | { ready: false; state: 'question' | 'gap'; code: DriverCode };

async function run(books: ReplayEngine, context: Context): Promise<MonthRun> {
  const { documents, dump, assumptions, filings, journal, society, first, last, year } = context;
  const yearStart = `${year}-01-01`;
  const previousEnd = addDays(parseLocalDate(first), -1) as string;
  const monthRows = journal.rows.filter((row) => inMonth(row.date, first, last));

  // SAGA's own balance of an account on a date: CONTURI's at the year's start and REGISTRU's rows
  // since; or why there is none.
  const unreadableAccounts = new Set(journal.unreadable);
  const sagaBalance = (code: string, date: string): { net: string } | { why: SagaBalanceCode } => {
    const openings = context.accountOpenings;
    const refused = openings?.refused.get(code);
    if (refused) return { why: refused };
    const start = openings?.balances.get(code);
    if (start === undefined) return { why: 'SAGA_OPENING_MISSING' };
    if (unreadableAccounts.has(code)) return { why: 'SAGA_JOURNAL_UNREADABLE' };
    let net: string = start;
    for (const row of journal.rows) {
      if (row.date > date || row.debitAccount === row.creditAccount) continue;
      if (row.debitAccount === code) net = add(net, row.amount)!;
      else if (row.creditAccount === code) net = delta(net, row.amount);
    }
    return { net };
  };

  // The filings, and how a filed account is read: through the mapping, the filed accounts a
  // blocker names left unread.
  const view = filings.status === 'read' ? filings.view : null;
  const previous = filings.status === 'read' ? filings.previous : null;
  const current = filings.status === 'read' ? filings.current : null;
  const chartNames = new Map(dump.accounts.map((account) => [account.code, account.name]));
  const links: FiledLinks | null =
    filings.status === 'read'
      ? {
          view: filings.view,
          chart: chartNames,
          unsettled: new Set(
            filings.blockers.flatMap((blocker) => (blocker.sourceId ? [blocker.sourceId] : [])),
          ),
        }
      : null;

  // Whether SAGA's year-start formula holds for this dump: on every account SAGA books on that the
  // filing of the month before holds itself, SAGA's balance at its end must be the filed one. Any
  // that differs, or none to compare, and no SAGA balance is used.
  const sagaCheck = { compared: 0, disagreed: 0 };
  if (previous && links)
    for (const code of sagaLeaves(
      dump.accounts.map((account) => account.code),
      '',
    )) {
      const filed = filedBalance(previous.filed, code, links);
      const saga = sagaBalance(code, previousEnd);
      if (!filed || !('net' in filed) || !('net' in saga)) continue;
      sagaCheck.compared++;
      if (!sameAmount(filed.net, saga.net)) sagaCheck.disagreed++;
    }
  const sagaVerified = sagaCheck.compared > 0 && sagaCheck.disagreed === 0;

  /** SAGA's balances of the accounts under a filed treasury synthetic, when they add up to the
   * filed balance on the date, or why each is not used; undefined when SAGA keeps none under it. */
  const sagaSplit = (filedId: string, balance: string, date: string): SagaSplit | undefined => {
    const leaves = sagaLeaves(
      dump.accounts.map((account) => account.code),
      filedId,
    );
    if (!leaves.length) return undefined;
    if (!sagaVerified)
      return {
        ok: false,
        leaves: leaves.map((code) => ({ code, why: 'SAGA_OPENING_UNVERIFIED' })),
      };
    const read = leaves.map((code) => ({ code, ...sagaBalance(code, date) }));
    if (read.some((part) => 'why' in part))
      return {
        ok: false,
        leaves: read.map((part) => ({
          code: part.code,
          why: 'why' in part ? part.why : 'SAGA_SPLIT_INCOMPLETE',
        })),
      };
    const parts = read as { code: string; net: string }[];
    const total = parts.reduce((sum, part) => add(sum, part.net)!, '0');
    return sameAmount(total, balance)
      ? { ok: true, parts }
      : { ok: false, leaves: parts.map(({ code }) => ({ code, why: 'SAGA_SPLIT_UNEQUAL' })) };
  };
  /** The opening's split of each treasury synthetic, by its filed code. */
  const openingSplits = new Map<string, SagaSplit>();
  const openingSplit = (filedId: string, balance: string) => {
    const split = sagaSplit(filedId, balance, previousEnd);
    if (split) openingSplits.set(filedId, split);
    return split;
  };

  const created = await books.engine.companies.create(books.person, books.ids(), {
    name: context.company.name,
    cui: context.company.cui,
    year,
  });
  const owner: Actor = { actorId: books.person, companyId: created.id };
  const invoke = async <T>(operation: string, body: unknown): Promise<T> =>
    (await books.engine.invoke(owner, operation, books.ids(), body)) as T;
  const refusalOf = (stage: string, error: unknown): Refusal => {
    const wire = wireError(error);
    // An untyped failure is a defect of the driver or the engine, never an outcome.
    if (wire.status >= 500) throw error;
    const details = wire.error.details as { invariant?: unknown } | undefined;
    const code =
      typeof details?.invariant === 'string'
        ? `${wire.error.code}:${details.invariant}`
        : wire.error.code;
    return { stage, code: `engine:${code}`, message: wire.error.message };
  };

  const setup: MonthSummary['setup'] = {
    profile: { recorded: 0, refused: {} },
    parties: { created: 0, cnpRecorded: 0, details: { recorded: 0, missing: 0 }, refused: {} },
    accounts: { created: 0, refused: {} },
    treasury: { created: 0, refused: {} },
  };
  const acknowledged: Counts = {};
  const withdrawals = { proposals: 0, refused: {} as Counts };
  /** Partner rows read as Romanian without a country, and addresses recorded with one filled. */
  const countryFilled = { partners: new Set<string>(), addresses: 0 };

  // The financial and fiscal year of the month.
  const years = await invoke<{ items: { kind: string; from: string }[] }>('years.list', {});
  for (const kind of ['financial', 'fiscal'] as const)
    if (!years.items.some((item) => item.kind === kind && item.from === yearStart))
      await invoke('years.create', {
        kind,
        label: String(year),
        from: yearStart,
        to: `${year}-12-31`,
      });

  // The company's VAT registration, as stated.
  const factsFrom = assumptions.vat.from ?? yearStart;
  for (const [axis, value] of [
    ['vat.status', assumptions.vat.status],
    ['vat.period', assumptions.vat.period],
    ['vat.cash', assumptions.vat.cash],
  ] as const) {
    if (value === undefined) continue;
    try {
      await invoke('profile.record', { axis, value, effectiveFrom: factsFrom });
      setup.profile.recorded++;
    } catch (error) {
      count(setup.profile.refused, refusalOf('setup', error).code);
    }
  }

  // The month's invoices, and every settlement each note of the dump makes.
  const keyOf = (invoice: SagaInvoice) => `${invoice.direction}:${invoice.id}`;
  const monthInvoices = documents.invoices
    .filter((invoice) => inMonth(invoice.bookingDate, first, last))
    .sort(
      (a, b) =>
        comparePaths(a.bookingDate!, b.bookingDate!) ||
        comparePaths(a.direction, b.direction) ||
        byKey(a.id, b.id),
    );
  const monthKeys = new Set(monthInvoices.map(keyOf));
  /** Every settlement of an invoice, whichever side of the month's start the reader put it. */
  const settlementsOf = (invoice: SagaInvoice): SagaInvoiceSettlement[] => [
    ...invoice.settlements,
    ...invoice.settlementsAfterAsOf,
  ];
  const ownCompany: ShownParty = {
    name: context.company.name,
    taxId: context.company.cui,
    country: 'RO',
    printedTaxId: context.company.cui,
  };
  const sourceFindings: Counts = {};
  for (const finding of documents.findings)
    if (
      (finding.table === 'INTRARI' && monthKeys.has(`purchase:${finding.id}`)) ||
      (finding.table === 'IESIRI' && monthKeys.has(`sale:${finding.id}`))
    )
      count(sourceFindings, finding.code);
  const ambiguous = new Set(
    documents.findings
      .filter((finding) => finding.code === 'BOOKING_NOTE_AMBIGUOUS')
      .map((finding) => `${finding.table === 'INTRARI' ? 'purchase' : 'sale'}:${finding.id}`),
  );

  // Whether the books open, and from what: the earlier invoices left unpaid need parties then.
  const blocked =
    filings.status === 'read' &&
    filings.blockers.some((blocker) => {
      if (!blocker.treasury || !previous) return true;
      const filed = previous.filed.masterFiles.accounts.filter(
        (account) => account.id === blocker.treasury,
      );
      const net = filed.length === 1 ? closingOf(filed[0]!) : null;
      return net === null || openingSplit(blocker.treasury, net)?.ok !== true;
    });
  const opens = filings.status === 'read' && previous !== null && !blocked;
  const unpaidEarlier = opens
    ? documents.invoices
        .filter(
          (invoice) =>
            invoice.bookingDate !== null &&
            invoice.bookingDate < first &&
            (invoice.unpaidAsOf === null || !isZero(invoice.unpaidAsOf)),
        )
        .sort(
          (a, b) =>
            comparePaths(a.bookingDate!, b.bookingDate!) ||
            comparePaths(a.direction, b.direction) ||
            byKey(a.id, b.id),
        )
    : [];

  // Partners: each invoice's row of its direction's partner table, as a party of the engine.
  type PartyBody = { kind: string; country: string; taxId?: string; name: string };
  type PartnerReading =
    | {
        ok: true;
        row: SagaDump['partners'][number];
        /** The partner as the document names it. */
        party: ShownParty;
        key: string;
        /** The party as `parties.create` records it. */
        create: PartyBody;
        /** A person's CNP, which `parties.recordCnp` seals. */
        cnp: string | null;
        /** An individual without an identifier: the partner's name and address, without a code. */
        details: { name: string; address: PartnerAddress } | null;
        /** SAGA's thirteen zeros: an individual who gave no code, a party of this invoice alone. */
        unidentified: boolean;
      }
    | { ok: false; row: SagaDump['partners'][number] | null; code: DriverCode };
  /** The codes the records must not show (`MonthRun.cnpCodes`). */
  const cnpCodes = new Set<string>();
  const keepOut = (code: string | null | undefined) => {
    const held = code ? cnpsIn(code) : [];
    if (!held.length) return;
    cnpCodes.add(code!);
    for (const cnp of held) cnpCodes.add(cnp);
  };
  for (const row of dump.partners)
    for (const code of [row.taxId, row.saftId, row.source.id]) keepOut(code);
  const partnerOf = (invoice: SagaInvoice): PartnerReading => {
    const role = invoice.direction === 'purchase' ? 'supplier' : 'customer';
    const rows = dump.partners.filter(
      (row) => row.source.role === role && row.source.id === invoice.partnerCode,
    );
    if (!invoice.partnerCode || rows.length === 0)
      return { ok: false, row: null, code: 'PARTNER_UNKNOWN' };
    if (rows.length > 1) return { ok: false, row: null, code: 'PARTNER_AMBIGUOUS' };
    const row = rows[0]!;
    if (!row.taxId && !row.saftId) return { ok: false, row, code: 'PARTNER_TAX_ID_MISSING' };
    // A Romanian person: a valid CNP, written as the engine reads a document's counterparty
    // (bare, with RO, a CNP label or in groups: `cnpOfCode`), or SAGA's thirteen zeros of an
    // individual who gave no code, as the invoicer import reads them (`invoices.importInvoicer`):
    // the document names the code as the buyer's, the party is the individual without an
    // identifier, one per invoice since nothing tells two of them apart, its details the name and
    // address without the code.
    const romanian = (row.country ?? 'RO').toUpperCase() === 'RO';
    const code = row.taxId?.replace(/\s+/g, '').replace(/^RO/i, '') ?? '';
    const cnp = romanian && row.taxId ? cnpOfCode(row.taxId) : null;
    if (romanian && (cnp !== null || /^\d{13}$/.test(code))) {
      if (!row.country) countryFilled.partners.add(`${role}:${row.source.id}`);
      const name = row.name?.trim();
      if (!name || name.length > 300) return { ok: false, row, code: 'PARTNER_NAME_MISSING' };
      const unidentified = code === '0000000000000';
      if (!unidentified && cnp === null) return { ok: false, row, code: 'PARTNER_CNP_INVALID' };
      const party = { name, taxId: cnp ?? code, country: 'RO', printedTaxId: row.taxId! };
      if (unidentified) {
        const address = context.addresses.get(`${role}:${row.source.id}`);
        return {
          ok: true,
          row,
          party,
          key: `record:${keyOf(invoice)}`,
          create: { kind: 'ro_individual', country: 'RO', name },
          cnp: null,
          details: address ? { name: name.slice(0, 200), address } : null,
          unidentified: true,
        };
      }
      return {
        ok: true,
        row,
        party,
        key: `RO:${cnp}`,
        create: { kind: 'ro_individual', country: 'RO', taxId: cnp!, name },
        cnp,
        details: null,
        unidentified: false,
      };
    }
    // Any other Romanian code holding a CNP among its characters (`1800101400016/2026`), which
    // documents.record refuses rather than keep it as a company's code (COUNTERPARTY_CODE).
    if (romanian && row.taxId && holdsCnp(row.taxId))
      return { ok: false, row, code: 'PARTNER_CODE_HOLDS_CNP' };
    const proposed = proposePartner(
      row.source,
      [
        {
          id: row.saftId,
          name: row.name,
          registrationNumber: row.taxId,
          address: row.country ? { country: row.country } : undefined,
        },
      ],
      [],
    );
    if (proposed.target.status === 'unresolved') {
      const reason = proposed.target.reason;
      return {
        ok: false,
        row,
        code:
          reason in driverQuestions || reason in driverGaps
            ? (reason as DriverCode)
            : 'PARTNER_UNKNOWN',
      };
    }
    const party = proposed.target.party;
    if (party.action !== 'create' || !party.taxId)
      return { ok: false, row, code: 'PARTNER_TAX_ID_MISSING' };
    return {
      ok: true,
      row,
      party: {
        name: party.name,
        taxId: party.taxId,
        country: party.country,
        printedTaxId: row.taxId ?? party.taxId,
      },
      key: `${party.country}:${party.taxId}`,
      create: { kind: party.kind, country: party.country, taxId: party.taxId, name: party.name },
      cnp: party.kind === 'ro_individual' && isValidCnp(party.taxId) ? party.taxId : null,
      details: null,
      unidentified: false,
    };
  };
  const partners = new Map<string, PartnerReading>();
  /** Party ids by `<country>:<tax id>`, or by the mapping's key for a party without one. */
  const partyIds = new Map<string, string>();
  const partyRefusals = new Map<string, Code>();
  const createParty = async (
    key: string,
    body: PartyBody,
    cnp: string | null,
    details: { name: string; address: PartnerAddress } | null = null,
    unidentified = false,
  ) => {
    if (partyIds.has(key)) return;
    // A name that is nothing but a CNP stops no later reading of the partner that names it.
    const nameOnly = driver('PARTNER_NAME_IS_CNP');
    const refused = partyRefusals.get(key);
    if (refused && refused !== nameOnly) return;
    // The name documents.record would record a new partner under: without the CNPs SAGA wrote in
    // it, and none when it is nothing but a CNP (the engine's COUNTERPARTY_NAME), since
    // parties.create keeps a name as it is given.
    const name = nameWithoutCnps(body.name);
    if (!name) {
      if (refused) return;
      partyRefusals.set(key, nameOnly);
      count(setup.parties.refused, nameOnly);
      return;
    }
    if (refused) {
      partyRefusals.delete(key);
      count(setup.parties.refused, nameOnly, -1);
      if (setup.parties.refused[nameOnly] === 0) delete setup.parties.refused[nameOnly];
    }
    let id: string;
    try {
      id = (await invoke<{ id: string }>('parties.create', { ...body, name })).id;
      partyIds.set(key, id);
      setup.parties.created++;
    } catch (error) {
      const code = refusalOf('setup', error).code;
      partyRefusals.set(key, code);
      count(setup.parties.refused, code);
      return;
    }
    if (unidentified) {
      if (!details) setup.parties.details.missing++;
      else
        try {
          const { countryFilled: filled, ...address } = details.address;
          await invoke('parties.recordDetails', {
            partyId: id,
            details: { name: nameWithoutCnps(details.name), address },
          });
          setup.parties.details.recorded++;
          if (filled) countryFilled.addresses++;
        } catch (error) {
          count(setup.parties.refused, refusalOf('setup', error).code);
        }
    }
    if (cnp === null) return;
    try {
      await invoke('parties.recordCnp', { partyId: id, cnp });
      setup.parties.cnpRecorded++;
    } catch (error) {
      count(setup.parties.refused, refusalOf('setup', error).code);
    }
  };
  // The filing's partners first, the same party as SAGA's when they share a country and tax id;
  // one the filing names by thirteen zeros is an individual without an identifier.
  const mappingKeys = new Map<string, string>();
  if (opens && view)
    for (const { key, party } of view.parties) {
      const zeros = party.country === 'RO' && party.taxId === '0000000000000';
      const own = party.taxId && !zeros ? `${party.country}:${party.taxId}` : key;
      mappingKeys.set(key, own);
      for (const code of [key, party.taxId]) keepOut(code);
      await createParty(
        own,
        zeros
          ? { kind: 'ro_individual', country: party.country, name: party.name }
          : {
              kind: party.kind,
              country: party.country,
              ...(party.taxId ? { taxId: party.taxId } : {}),
              name: party.name,
            },
        party.kind === 'ro_individual' && party.taxId && isValidCnp(party.taxId)
          ? party.taxId
          : null,
      );
    }
  // Then SAGA's: one party for each country and tax id, whichever table and direction name it;
  // an individual who gave no code, one for each invoice.
  for (const invoice of [...monthInvoices, ...unpaidEarlier]) {
    const reading = partnerOf(invoice);
    partners.set(keyOf(invoice), reading);
    if (!reading.ok) continue;
    await createParty(
      reading.key,
      reading.create,
      reading.cnp,
      reading.details,
      reading.unidentified,
    );
  }
  const partyOfMapping = (key: string) => partyIds.get(mappingKeys.get(key) ?? key);
  /** The partner accounts SAGA books each party on: its invoices' (CONT_FUR, CONT_CLI). */
  const partyAccounts = new Map<string, Set<string>>();
  for (const invoice of [...monthInvoices, ...unpaidEarlier]) {
    const reading = partners.get(keyOf(invoice))!;
    const id = reading.ok ? partyIds.get(reading.key) : undefined;
    if (!id || !invoice.partnerAccount) continue;
    partyAccounts.set(id, (partyAccounts.get(id) ?? new Set()).add(invoice.partnerAccount));
  }
  /** The one SAGA analytic of the control account's synthetic the party is booked on, or null. */
  const partnerAnalytic = (account: string, partyId: string) => {
    const synthetic = account.split('.')[0]!;
    const found = [...(partyAccounts.get(partyId) ?? [])].filter(
      (code) => code.split('.')[0] === synthetic,
    );
    return found.length === 1 ? found[0]! : null;
  };

  // Analytic accounts, with CONTURI's names, valid from the year's start the opening is on.
  const missingAccounts = new Set<string>();
  const accountsMade = new Map<string, boolean>();
  const ensureAccount = async (
    code: string,
    name = chartNames.get(code)?.trim(),
    saftAccount?: string,
  ) => {
    if (!code.includes('.')) return true;
    const known = accountsMade.get(code);
    if (known !== undefined) return known;
    if (!name || name.length < 2) {
      missingAccounts.add(code);
      accountsMade.set(code, false);
      return false;
    }
    try {
      await invoke('accounts.create', {
        code,
        name: name.slice(0, 300),
        validFrom: yearStart,
        ...(saftAccount ? { saftAccount } : {}),
      });
      setup.accounts.created++;
      accountsMade.set(code, true);
    } catch (error) {
      count(setup.accounts.refused, refusalOf('setup', error).code);
      accountsMade.set(code, false);
    }
    return accountsMade.get(code)!;
  };
  const analytics = [
    ...new Set(
      monthInvoices.flatMap((invoice) =>
        invoice.lines
          .map((line) => line.account)
          .filter((code): code is string => !!code?.includes('.')),
      ),
    ),
  ].sort(comparePaths);
  for (const code of analytics) await ensureAccount(code);
  // Accounts SAGA's lines name that the engine's chart lacks: ANAF's standard subdivisions (6052,
  // 6123) where the chart holds only the synthetic (605, 612). Each is booked on the mapping's
  // target of it, or else on the analytic `<synthetic>.<code>` when ANAF lists the code under its
  // first three digits; either analytic is created naming SAGA's code as its standard SAF-T
  // account, as `accounts.create` takes one. With neither, its invoices are a question.
  const sagaLineAccounts = new Set(
    monthInvoices.flatMap((invoice) =>
      invoice.lines.flatMap((line) => (line.account ? [line.account] : [])),
    ),
  );
  /** The engine account of each SAGA line account the chart lacks; null when there is none. */
  const lineAccounts = new Map<string, string | null>();
  for (const code of [...sagaLineAccounts].sort(comparePaths)) {
    if (code.includes('.') || chartAccount(code)) continue;
    const target = view?.account(code);
    if (target) {
      if (target.create)
        await ensureAccount(
          target.create.code,
          target.create.name,
          d406StandardAccount(target.create.code, code) === undefined ? undefined : code,
        );
      lineAccounts.set(code, target.code);
      continue;
    }
    const synthetic = code.slice(0, 3);
    if (!d406AmbiguousAccounts[synthetic]?.includes(code)) {
      lineAccounts.set(code, null);
      continue;
    }
    const analytic = `${synthetic}.${code}`;
    await ensureAccount(analytic, chartNames.get(code)?.trim(), code);
    lineAccounts.set(code, analytic);
  }
  /** The account the engine books a SAGA line account on. */
  const accountFor = (code: string) => lineAccounts.get(code) ?? code;
  /** Every account SAGA books in the month: its invoices' lines and its notes' rows. */
  const sagaAccounts = new Set([
    ...sagaLineAccounts,
    ...monthRows.flatMap((row) =>
      [row.debitAccount, row.creditAccount].flatMap((code) => (code ? [code] : [])),
    ),
  ]);
  /** SAGA's code of each engine account that one SAGA account alone is booked on, and that SAGA
   * itself does not book on in the month: the comparison reads the engine's line at SAGA's code. */
  const sagaAccountOf = new Map<string, string>();
  for (const [code, engine] of lineAccounts)
    if (
      engine !== null &&
      !sagaAccounts.has(engine) &&
      [...lineAccounts.values()].filter((other) => other === engine).length === 1
    )
      sagaAccountOf.set(engine, code);

  /** Whether an issue is a question for a person, as the engine marks one. */
  const asks = (issue: ProposalView['issues'][number]) =>
    questionOf({ details: issue.details as Parameters<typeof questionOf>[0]['details'] }) !== null;
  /**
   * Withdraws a proposal the run gives up on, which would otherwise hold its subject: another
   * document of the month with the same subject (a receipt's number at the same desk, the opening
   * proposed again without an item's document) would be refused as SUBJECT_EXISTS. Whether it
   * was withdrawn.
   */
  const withdraw = async (proposal: ProposalView) => {
    try {
      await invoke('proposals.withdraw', {
        proposalId: proposal.id,
        reason: 'Propunere refuzată la preluarea lunii din SAGA.',
      });
      withdrawals.proposals++;
      return true;
    } catch (error) {
      count(withdrawals.refused, refusalOf('withdraw', error).code);
      return false;
    }
  };
  /** Proposes as the owner, approves the exact effect with its warnings acknowledged, posts; a
   * proposal it gives up on is withdrawn. */
  const book = async (
    treatment: string,
    body: unknown,
  ): Promise<
    | { ok: true; proposal: ProposalView; acknowledged: string[] }
    | { ok: false; state: 'question' | 'gap'; refusal: Refusal; proposal: ProposalView | null }
  > => {
    let proposal: ProposalView;
    try {
      proposal = await invoke<ProposalView>(`${treatment}.propose`, body);
    } catch (error) {
      return { ok: false, state: 'gap', refusal: refusalOf('propose', error), proposal: null };
    }
    /** The run gives the proposal up: it is withdrawn, its refusal says so. */
    const givenUp = async (state: 'question' | 'gap', refusal: Refusal, given: ProposalView) => ({
      ok: false as const,
      state,
      refusal: { ...refusal, withdrawn: await withdraw(given) },
      proposal: given,
    });
    if (proposal.status === 'blocked' || !proposal.effect) {
      const blocks = proposal.issues.filter((issue) => issue.severity === 'block');
      const codes = [...new Set(blocks.map((issue) => issue.code))].sort(comparePaths);
      // Only questions block it: answering them would let it through.
      const asked = blocks.length > 0 && blocks.every(asks);
      return givenUp(
        asked ? 'question' : 'gap',
        {
          stage: 'proposal',
          code: `engine:${codes.join('+') || 'BLOCKED'}`,
          message: blocks.map((issue) => issue.message).join(' '),
          issues: codes,
        },
        proposal,
      );
    }
    const acknowledge = [
      ...new Set(
        proposal.issues.filter((issue) => issue.severity === 'ack').map((issue) => issue.code),
      ),
    ].sort(comparePaths);
    if (proposal.status !== 'posted') {
      try {
        proposal = await invoke<ProposalView>('proposals.approve', {
          proposalId: proposal.id,
          version: proposal.version,
          effectHash: proposal.effectHash,
          acknowledge,
        });
      } catch (error) {
        return givenUp('gap', refusalOf('approve', error), proposal);
      }
      try {
        proposal = await invoke<ProposalView>('ledger.post', {
          proposalId: proposal.id,
          version: proposal.version,
          effectHash: proposal.effectHash,
        });
      } catch (error) {
        return givenUp('gap', refusalOf('post', error), proposal);
      }
    }
    for (const code of acknowledge) count(acknowledged, code);
    return { ok: true, proposal, acknowledged: acknowledge };
  };
  /** Each refusal's codes, one per issue, as the records list them. */
  const codesOf = (refusal: Refusal): Code[] =>
    refusal.issues ? refusal.issues.map((code): Code => `engine:${code}`) : [refusal.code];
  const entryOf = (proposal: ProposalView): EntryView => ({
    number: proposal.entry?.number ?? null,
    date: proposal.effect!.date,
    journal: proposal.effect!.journalCode,
    lines: proposal.effect!.lines.map((line) => {
      const kind = controlKindOf(line.account);
      const saga = sagaAccountOf.get(line.account);
      return {
        account: line.account,
        side: line.side,
        amount: line.amount,
        ...(kind && kind !== 'tax' && line.partyId
          ? { partner: partnerAnalytic(line.account, line.partyId) }
          : {}),
        ...(saga ? { saga } : {}),
      };
    }),
    taxEntries: proposal.effect!.taxEntries.map((entry) => ({
      code: entry.code,
      direction: entry.direction,
      base: entry.base,
      amount: entry.amount,
      deductible: entry.deductible,
      exigibility: entry.exigibility,
      taxPeriod: entry.taxPeriod,
    })),
  });
  /** A proposal as the records keep it: status and issues, without identifiers or hashes. */
  const proposalOf = (proposal: ProposalView | null) =>
    proposal && {
      treatment: proposal.treatment,
      status: proposal.status,
      issues: proposal.issues.map((issue) => ({
        code: issue.code,
        severity: issue.severity,
        message: issue.message,
        question: asks(issue),
      })),
    };
  const evidenceOf = async (rendering: Rendering) =>
    (
      await invoke<{ id: string }>('evidence.record', {
        filename: rendering.filename,
        mediaType: 'text/plain',
        base64: Buffer.from(rendering.text, 'utf8').toString('base64'),
      })
    ).id;
  type RecordedDocument = {
    id: string;
    partyId: string | null;
    groupId: string | null;
    checks: { code: string; status: string; blocking: boolean }[] | null;
  };
  const recordDocument = async (reading: InvoiceReading) =>
    invoke<RecordedDocument>('documents.record', {
      evidenceId: await evidenceOf(reading.evidence),
      kind: reading.kind,
      body: reading.body,
      citations: reading.citations,
    });

  /** The accountant's note of an invoice, compared with a posted entry, or why it is not. */
  const bookingOf = (invoice: SagaInvoice) => {
    const noteId = invoice.booking?.noteId ?? null;
    const note = noteId === null ? undefined : documents.notes[noteId];
    return {
      noteId,
      note: noteId !== null && note ? { noteId, rows: note.rows } : null,
      reason: ((): NotComparableReason | null => {
        if (ambiguous.has(keyOf(invoice))) return 'booking-ambiguous';
        if (noteId === null) return 'no-booking-note';
        if (!note) return 'note-rows-missing';
        return null;
      })(),
    };
  };
  // The 4428 analytics SAGA's notes of each direction use in the month: the booking notes of
  // its invoices, and the notes dated in it that settle invoices of the direction.
  const deferredVat = { purchase: new Set<string>(), sale: new Set<string>() };
  const deferredOf = (direction: SagaInvoice['direction'], rows: readonly NoteRow[]) => {
    for (const row of rows)
      for (const account of [row.debitAccount, row.creditAccount])
        if (account?.startsWith('4428.')) deferredVat[direction].add(account);
  };
  for (const invoice of monthInvoices) {
    const noteId = invoice.booking?.noteId;
    if (noteId) deferredOf(invoice.direction, documents.notes[noteId]?.rows ?? []);
  }
  for (const invoice of documents.invoices)
    for (const settlement of settlementsOf(invoice))
      if (inMonth(settlement.date, first, last))
        deferredOf(invoice.direction, documents.notes[settlement.noteId]?.rows ?? []);
  /** The one 4428 analytic SAGA's notes of a direction use in the month; null for none or
   * several. */
  const deferredAt = (direction: SagaInvoice['direction'] | null) => {
    const used = direction ? [...deferredVat[direction]] : [];
    return used.length === 1 ? used[0]! : null;
  };

  const compared = (
    entry: EntryView | null,
    rows: readonly (NoteRow & { date: string | null })[] | null,
    reason: NotComparableReason | null,
    known: Code[] = [],
    direction: SagaInvoice['direction'] | null = null,
  ): Comparison => {
    if (!entry) return { class: 'not-comparable', reason: 'not-posted' };
    if (reason) return { class: 'not-comparable', reason };
    const lines = rows && noteLines(rows);
    if (!lines) return { class: 'not-comparable', reason: 'note-unreadable' };
    const dates = rows.flatMap((row) => (row.date ? [row.date.slice(0, 10)] : []));
    // The engine's 4428 read at SAGA's analytic of it for the direction, and said so.
    const analytic = entry.lines.some((line) => line.account === '4428')
      ? deferredAt(direction)
      : null;
    const read = analytic
      ? {
          ...entry,
          lines: entry.lines.map((line) =>
            line.account === '4428' ? { ...line, saga: analytic } : line,
          ),
        }
      : entry;
    const reading = analytic ? [driver('VAT_DEFERRED_AT_SAGA_ANALYTIC')] : [];
    const result = compareEntry(read, { dates, lines }, assumptions.vat.period);
    // The codes that explain a difference name only a different comparison; the reading, any.
    const named = result.class === 'different' ? [...known, ...reading] : reading;
    return named.length ? { ...result, known: named } : result;
  };

  // Which month invoices are fiscal receipts, and how each is paid.
  const classFive = (rows: readonly SagaJournalRow[], partnerAccounts: ReadonlySet<string>) => {
    const accounts = new Set<string>();
    const numbers = new Set<string>();
    for (const row of rows) {
      const debit = row.debitAccount ?? '';
      const credit = row.creditAccount ?? '';
      if (partnerAccounts.has(debit) && credit.startsWith('5')) accounts.add(credit);
      else if (partnerAccounts.has(credit) && debit.startsWith('5')) accounts.add(debit);
      else continue;
      if (row.ndp) numbers.add(row.ndp);
    }
    return { accounts: [...accounts].sort(comparePaths), numbers: [...numbers].sort(comparePaths) };
  };
  const cashPayment = (invoice: SagaInvoice): string | null => {
    const all = settlementsOf(invoice);
    const paid = all.filter((settlement) => inMonth(settlement.date, first, last));
    if (all.length !== 1 || paid.length !== 1) return null;
    const settlement = paid[0]!;
    if (settlement.kind !== 'payment' || settlement.amount === null || invoice.total === null)
      return null;
    if (!money(settlement.amount) || !sameAmount(settlement.amount, invoice.total)) return null;
    const rows = documents.notes[settlement.noteId]?.rows ?? [];
    const { accounts } = classFive(rows, new Set([invoice.partnerAccount ?? '']));
    return accounts.length === 1 && /^531\d?$/.test(accounts[0]!) ? accounts[0]! : null;
  };
  const asReceipt = (invoice: SagaInvoice) =>
    invoice.direction === 'purchase' && invoice.tip === 'C' && assumptions.tipC === 'receipt';
  const plainType = (invoice: SagaInvoice) => invoice.tip === null || invoice.tip === '';

  // The opening: the previous month's closing balances, each partner's as its unpaid invoices.
  const opening: OpeningRecord = {
    mode: 'none',
    date: null,
    treatment: null,
    codes: [],
    refusals: [],
    lines: [],
    treasury: [],
    entry: null,
    carry: null,
    reversal: null,
    invoices: [],
  };
  let carriedInvoices = 0;
  const openingCounts = { outside: 0, unknown: 0, partnersUnstated: 0 };
  /** The earlier invoice each opening entry is of. */
  const openingInvoice = new Map<OpeningInvoiceRecord, SagaInvoice>();
  const openingItems = new Map<string, Item>();
  if (filings.status === 'none') opening.codes.push(driver(filings.code));
  else if (!previous) opening.codes.push(driver('OPENING_FILING_MISSING'));
  else if (blocked) opening.codes.push(driver('OPENING_MAPPING_BLOCKED'));
  else if (view) {
    const read = openingTargets(previous.filed, view, chartNames, (id, balance) => {
      const split = openingSplit(id, balance);
      return split === undefined ? undefined : split.ok ? split.parts : null;
    });
    if ('code' in read) opening.codes.push(driver(read.code));
    else {
      openingCounts.outside = read.outside;
      openingCounts.unknown = read.unknown;
      openingCounts.partnersUnstated = read.partnersUnstated;
      for (let index = 0; index < read.unsplit; index++)
        opening.codes.push(driver('OPENING_TREASURY_UNSPLIT'));
      for (let index = 0; index < read.conflicts; index++)
        opening.codes.push(driver('OPENING_MAPPING_DIGITS_CONFLICT'));
      for (const account of view.analytics()) await ensureAccount(account.code, account.name);
      for (const target of read.targets)
        if (target.analytic) await ensureAccount(target.analytic.code, target.analytic.name);
      const items: UnpaidItem[] = [];
      /** The entry of each item's invoice, by the item's document. */
      const entryByDocument = new Map<string, OpeningInvoiceRecord>();
      for (const invoice of unpaidEarlier) {
        const entry: OpeningInvoiceRecord = {
          id: invoice.id,
          direction: invoice.direction,
          unpaid: invoice.unpaidAsOf,
          item: false,
          document: false,
          codes: [],
          unread: null,
          evidence: null,
          checks: null,
          refusal: null,
        };
        opening.invoices.push(entry);
        openingInvoice.set(entry, invoice);
        const unpaid = invoice.unpaidAsOf === null ? null : money(invoice.unpaidAsOf);
        if (unpaid === null) {
          entry.codes.push(driver('OPENING_INVOICE_UNPAID_UNKNOWN'));
          continue;
        }
        const partner = partners.get(keyOf(invoice))!;
        const partyId = partner.ok ? partyIds.get(partner.key) : undefined;
        if (!partner.ok || !partyId) {
          entry.codes.push(driver('OPENING_INVOICE_PARTNER_UNKNOWN'));
          continue;
        }
        // The partner's account as the filing holds it, with the mapping's one target of it.
        const { filed, target } = partnerAccountTarget(
          previous.filed,
          invoice.partnerAccount,
          links!,
        );
        if (!target?.controlKind || target.controlKind === 'tax') {
          entry.codes.push(driver('OPENING_INVOICE_ACCOUNT_UNMAPPED'));
          continue;
        }
        // An individual without an identifier is a party of this invoice alone: the item lowers
        // the balance of the partner the filing holds on the account.
        let balanceParty: string | undefined;
        if (partner.unidentified) {
          const role = invoice.direction === 'sale' ? 'customer' : 'supplier';
          const records = (
            role === 'customer'
              ? previous.filed.masterFiles.customers
              : previous.filed.masterFiles.suppliers
          ).filter((record) => filed.some((account) => account.id === record.account) && record.id);
          const key =
            records.length === 1
              ? view.partyOf({ origin: 'd406', role, id: records[0]!.id! })
              : undefined;
          balanceParty = key ? partyOfMapping(key) : undefined;
        }
        // Its document, which the item carries when the engine attaches it to the same party and
        // its amounts reconcile.
        let documentId: string | undefined;
        const reading =
          isNegative(invoice) || asReceipt(invoice) || !plainType(invoice)
            ? null
            : readInvoice({
                invoice,
                company: ownCompany,
                partner: partner.party,
                zeroRate: assumptions.zeroRate[invoice.direction],
                original: null,
              });
        if (!reading || 'code' in reading) {
          entry.codes.push(driver('OPENING_DOCUMENT_UNREAD'));
          entry.unread = driver(
            reading
              ? reading.code
              : isNegative(invoice)
                ? 'OPENING_DOCUMENT_NEGATIVE'
                : 'DOCUMENT_TYPE_UNREAD',
          );
        } else {
          entry.evidence = reading.evidence;
          try {
            const document = await recordDocument(reading);
            entry.checks = document.checks?.map(({ code, status }) => ({ code, status })) ?? null;
            const failed = (document.checks ?? []).filter(
              (check) => check.blocking && check.status === 'failed',
            );
            if (document.partyId !== partyId) entry.codes.push(driver('OPENING_DOCUMENT_PARTY'));
            else if (failed.length) {
              // Its amounts do not add up: every treatment reading it would be blocked. The
              // driver's own finding, from the checks the engine recorded.
              entry.refusal = {
                stage: 'document',
                code: driver('OPENING_DOCUMENT_CHECK_FAILED'),
                message: failed.map((check) => check.code).join(', '),
              };
              entry.codes.push(driver('OPENING_DOCUMENT_CHECK_FAILED'));
            } else {
              // Another item carrying the same document is the engine's to refuse
              // (DUPLICATE_DOCUMENT, on the item's document): the proposal below takes it off.
              documentId = document.id;
              entryByDocument.set(document.id, entry);
            }
          } catch (error) {
            entry.refusal = refusalOf('document', error);
            entry.codes.push(driver('OPENING_DOCUMENT_REFUSED'));
          }
        }
        entry.item = true;
        entry.document = documentId !== undefined;
        items.push({
          key: keyOf(invoice),
          account: target.code,
          partyId,
          ...(balanceParty ? { balanceParty } : {}),
          net: invoice.direction === 'sale' ? unpaid : negate(unpaid),
          ...(invoice.dueDate ? { dueDate: invoice.dueDate } : {}),
          ...(documentId ? { documentId } : {}),
          ...(documentDate(invoice) ? { date: documentDate(invoice)!.date } : {}),
        });
      }
      const opened = openingLines(
        read.targets,
        items,
        partyOfMapping,
        (account) => {
          const kind = controlKindOf(account);
          return kind === 'receivable' ? 'D' : kind === 'payable' ? 'C' : null;
        },
        assumptions.openingImputation,
      );
      // Under `oldest-first`, a partner's older invoices its balance does not cover are read as
      // paid: each says why it has no item.
      if (!('code' in opened))
        for (const item of opened.imputed) {
          const entry = opening.invoices.find(
            (candidate) => `${candidate.direction}:${candidate.id}` === item.key,
          )!;
          entry.item = false;
          entry.document = false;
          if (item.documentId) entryByDocument.delete(item.documentId);
          entry.codes.push(driver('OPENING_INVOICE_IMPUTED_PAID'));
          opening.codes.push(driver('OPENING_INVOICE_IMPUTED_PAID'));
        }
      // A partner whose unpaid invoices exceed its filed balance opens at the balance alone: each
      // of those invoices says why it has no item.
      if (!('code' in opened)) {
        const groups = new Set<string>();
        for (const item of opened.conflicted) {
          groups.add(JSON.stringify([item.account, item.balanceParty ?? item.partyId]));
          const entry = opening.invoices.find(
            (candidate) => `${candidate.direction}:${candidate.id}` === item.key,
          )!;
          entry.item = false;
          entry.document = false;
          if (item.documentId) entryByDocument.delete(item.documentId);
          entry.codes.push(driver('OPENING_PARTNER_CONFLICT'));
        }
        for (let index = 0; index < groups.size; index++)
          opening.codes.push(driver('OPENING_PARTNER_CONFLICT'));
      }
      const lines = 'code' in opened ? opened : opened.lines;
      const date = parseLocalDate(yearStart);
      opening.date = date;
      if ('code' in lines) opening.codes.push(driver(lines.code));
      else if (!lines.length)
        opening.mode = first === yearStart ? 'month-start' : 'year-start-shortcut';
      else {
        // A conflicted partner's balance is counted once, as its conflict.
        for (const line of lines)
          if (line.item === 'unallocated' && !line.conflict)
            opening.codes.push(driver('OPENING_PARTNER_UNALLOCATED'));
        // The VAT not yet exigible of earlier invoices under VAT on collection, carried per
        // invoice by vat.carryDeferred after the general opening, which holds none of it: each
        // carried invoice's net balance and the 4428 balance open on 473 instead, and the carry
        // clears 473 with the invoice's item and its deferred VAT; what the invoices do not make
        // up of 4428 it carries unitemized. Only for an invoice whose document the engine
        // holds, dated before the opening and within the VAT registration stated (its facts are
        // read at the invoice's tax point), unpaid in full (its deferred VAT is then the VAT SAGA
        // states for it), with no filed 473 balance. A refused carry reverses the general
        // opening, which opens again as without it.
        const deferredLines = lines.filter((line) => line.tax && /^4428(\.|$)/.test(line.account));
        const invoiceOf = (key: string) => unpaidEarlier.find((invoice) => keyOf(invoice) === key);
        const carriable = (line: OpeningLine) => {
          if (!line.item || line.item === 'unallocated' || line.conflict || !line.item.documentId)
            return false;
          const invoice = invoiceOf(line.item.key);
          const dated = invoice && documentDate(invoice)?.date;
          return (
            invoice?.cashVat === true &&
            dated !== undefined &&
            dated >= factsFrom &&
            dated < yearStart &&
            invoice.unpaidAsOf !== null &&
            invoice.total !== null &&
            money(invoice.unpaidAsOf) !== null &&
            money(invoice.total) !== null &&
            sameAmount(invoice.unpaidAsOf, invoice.total) &&
            invoice.vat !== null &&
            money(invoice.vat) !== null &&
            (invoice.direction === 'purchase' || assumptions.vat.cash === 'yes')
          );
        };
        const carried =
          assumptions.vat.status === 'normal_vat' &&
          assumptions.vat.period !== undefined &&
          assumptions.vat.cash !== undefined &&
          deferredLines.length > 0 &&
          !lines.some((line) => line.account.split('.')[0] === '473')
            ? lines.filter(carriable)
            : [];
        const deferred = deferredLines.reduce((sum, line) => add(sum, line.net)!, '0');
        const counter = carried.reduce((sum, line) => add(sum, line.net)!, deferred);
        const general: OpeningLine[] = carried.length
          ? [
              ...lines.filter((line) => !deferredLines.includes(line) && !carried.includes(line)),
              ...(counter === '0'
                ? []
                : [
                    {
                      account: '473',
                      net: counter,
                      tax: false,
                      sourceAccounts: deferredLines.flatMap((line) => line.sourceAccounts),
                      item: null,
                    },
                  ]),
            ]
          : lines;
        const { start, end } = previous.filed.header.selection;
        const evidenceId = (
          await invoke<{ id: string }>('evidence.record', {
            filename: `d406-${start ?? ''}-${end ?? ''}.xml`,
            mediaType: 'application/xml',
            base64: Buffer.from(previous.xml).toString('base64'),
          })
        ).id;
        /**
         * Opens the books with `opened`: ledger.general, or migration.journal when only the VAT
         * not yet exigible stops it. The posted opening, or null when refused.
         */
        const openWith = async (opened: OpeningLine[]) => {
          const inputs = openingInputs(opened, {
            date,
            evidenceId,
            source: view.source,
            partyId: (id) => id,
          });
          if ('code' in inputs) {
            opening.codes.push(driver(inputs.code as OpeningCode));
            return null;
          }
          // The items' invoices: their documents and due dates, in the order the lines declare them;
          // a document the engine refused on an earlier proposal of the opening stays off it.
          const declared = opened.filter((line) => line.party);
          declared.forEach((line, index) => {
            if (!line.item || line.item === 'unallocated') return;
            const item = inputs.general.newItems[index]!;
            if (line.item.documentId && entryByDocument.has(line.item.documentId))
              item.documentId = line.item.documentId;
            if (line.item.dueDate) item.dueDate = parseLocalDate(line.item.dueDate);
          });
          opening.lines = opened.map((line, index) => ({
            account: line.account,
            side: inputs.general.lines[index]!.side,
            amount: inputs.general.lines[index]!.amount,
            saga: line.saga === true,
            ...(line.conflict ? { conflict: true as const } : {}),
            item:
              line.item === null || line.item === 'unallocated'
                ? line.item
                : {
                    id: line.item.key.split(':')[1]!,
                    direction: line.item.key.split(':')[0] as 'purchase' | 'sale',
                  },
          }));
          /**
           * Proposes the opening to a treatment; a block that names an item's document (its
           * amounts do not reconcile, another party, already booked or carried twice) takes the
           * document off that item, which opens without it, and the opening is proposed again.
           */
          const propose = async (treatment: 'ledger.general' | 'migration.journal') => {
            const body = treatment === 'ledger.general' ? inputs.general : inputs.migration;
            for (;;) {
              const outcome = await book(treatment, body);
              if (outcome.ok || !outcome.proposal) return outcome;
              const blocks = outcome.proposal.issues.filter((issue) => issue.severity === 'block');
              const named = new Set<string>();
              for (const issue of blocks) {
                const index = /^newItems\.(\d+)\.documentId$/.exec(issue.path ?? '')?.[1];
                const documentId =
                  index !== undefined
                    ? inputs.general.newItems[Number(index)]?.documentId
                    : (issue.details as { documentId?: unknown } | undefined)?.documentId;
                if (typeof documentId !== 'string' || !entryByDocument.has(documentId)) continue;
                named.add(documentId);
                const entry = entryByDocument.get(documentId)!;
                entry.document = false;
                entry.refusal = {
                  stage: 'opening',
                  code: `engine:${issue.code}`,
                  message: issue.message,
                };
                entry.codes.push(driver('OPENING_DOCUMENT_REFUSED'));
              }
              if (!named.size) return outcome;
              for (const item of inputs.general.newItems)
                if (item.documentId && named.has(item.documentId)) {
                  entryByDocument.delete(item.documentId);
                  delete item.documentId;
                }
            }
          };
          let posted = await propose('ledger.general');
          if (posted.ok) opening.treatment = 'ledger.general';
          else {
            opening.refusals.push({ ...posted.refusal, treatment: 'ledger.general' });
            // ledger.general records no tax entries: the VAT not yet exigible (4428) needs the
            // journal, which carries it as CARRIED. Only then: an unexplained line on another VAT
            // account (4426, 4427) would be carried as exigible on the opening's day, and any
            // other refusal is the opening's.
            const blocks = (posted.proposal?.issues ?? []).filter(
              (issue) => issue.severity === 'block',
            );
            const deferredOnly =
              blocks.length > 0 &&
              blocks.every((issue) => {
                const index = /^lines\.(\d+)$/.exec(issue.path ?? '')?.[1];
                const account =
                  index === undefined ? undefined : inputs.general.lines[Number(index)]?.account;
                return (
                  issue.code === 'TAX_LINE_UNEXPLAINED' &&
                  account !== undefined &&
                  /^4428(\.|$)/.test(account)
                );
              });
            if (deferredOnly) {
              posted = await propose('migration.journal');
              if (posted.ok) opening.treatment = 'migration.journal';
              else opening.refusals.push({ ...posted.refusal, treatment: 'migration.journal' });
            }
            if (!posted.ok) opening.codes.push(driver('OPENING_REFUSED'));
          }
          if (!posted.ok) return null;
          opening.mode = first === yearStart ? 'month-start' : 'year-start-shortcut';
          opening.entry = entryOf(posted.proposal);
          const proposal = posted.proposal;
          openingItems.clear();
          declared.forEach((line, index) => {
            if (!line.item || line.item === 'unallocated') return;
            const id = derivedId(proposal.id, 'openItem', inputs.general.newItems[index]!.ref);
            if (!proposal.effect!.openItems.some((item) => item.id === id))
              throw new MonthError('OPEN_ITEM_IDENTITY');
            openingItems.set(line.item.key, {
              openItem: id,
              partyId: line.item.partyId,
              documentId: inputs.general.newItems[index]!.documentId ?? null,
            });
          });
          return proposal;
        };
        const proposal = await openWith(general);
        if (proposal) {
          // The invoices whose deferred VAT is carried per invoice: their items are the carry's.
          const carriedKeys = new Set(carried.map((line) => (line.item as UnpaidItem).key));
          if (carried.length) {
            const items = carried.map((line) => line.item as UnpaidItem);
            const vat = (item: UnpaidItem) => invoiceOf(item.key)!.vat!;
            // What SAGA states as the invoices' VAT, input positive, against the 4428 balance.
            const itemized = items.reduce(
              (sum, item) =>
                item.key.startsWith('purchase:') ? add(sum, vat(item))! : delta(sum, vat(item))!,
              '0',
            );
            const unitemized = delta(deferred, itemized)!;
            const outcome = await book('vat.carryDeferred', {
              date,
              evidenceId,
              openingEntryId: proposal.entry!.id,
              counterAccount: '473',
              invoices: items.map((item) => ({
                documentId: item.documentId!,
                partyId: item.partyId,
                outstanding: money(item.net.startsWith('-') ? item.net.slice(1) : item.net)!,
                controlAccount: item.account,
                ...(item.dueDate ? { dueDate: parseLocalDate(item.dueDate) } : {}),
                ...(item.key.startsWith('purchase:') ? { deduction: 'full' } : {}),
              })),
              unitemized:
                unitemized === '0'
                  ? []
                  : [
                      {
                        side: unitemized.startsWith('-') ? 'C' : 'D',
                        amount: money(
                          unitemized.startsWith('-') ? unitemized.slice(1) : unitemized,
                        )!,
                      },
                    ],
            });
            if (outcome.ok) {
              opening.carry = entryOf(outcome.proposal);
              carriedInvoices = items.length;
              items.forEach((item, index) => {
                const id = derivedId(outcome.proposal.id, 'openItem', `vat-${index}`);
                if (!outcome.proposal.effect!.openItems.some((open) => open.id === id))
                  throw new MonthError('OPEN_ITEM_IDENTITY');
                openingItems.set(item.key, {
                  openItem: id,
                  partyId: item.partyId,
                  documentId: item.documentId ?? null,
                });
              });
            } else {
              opening.refusals.push({ ...outcome.refusal, treatment: 'vat.carryDeferred' });
              opening.codes.push(driver('OPENING_VAT_CARRY_REFUSED'));
              // The general opening without 4428 is reversed on its day, and the books open as
              // without the carry: 4428 and the invoices' items as the filing states them.
              const reversed = await book('ledger.reverse', {
                entryId: proposal.entry!.id,
                date,
                reason:
                  'Preluarea TVA neexigibile pe facturi a fost refuzată; deschiderea se înregistrează din nou, cu soldul contului 4428.',
                evidenceId,
                method: 'red',
              });
              if (reversed.ok) {
                opening.reversal = entryOf(reversed.proposal);
                opening.mode = 'none';
                opening.treatment = null;
                opening.entry = null;
                openingItems.clear();
                await openWith(lines);
              } else {
                // The general opening stands without the carried invoices: they have no item,
                // and the books hold their balance and 4428's on 473, so the engine holds the
                // deferred VAT of no earlier invoice, and no payment releases any.
                opening.refusals.push({ ...reversed.refusal, treatment: 'ledger.reverse' });
                for (const entry of opening.invoices) {
                  if (carriedKeys.has(`${entry.direction}:${entry.id}`)) {
                    entry.item = false;
                    entry.document = false;
                  } else if (!entry.item || openingInvoice.get(entry)?.cashVat !== true) continue;
                  entry.codes.push(driver('OPENING_VAT_CARRY_REFUSED'));
                }
              }
            }
          }
          // The journal carries 4428 as one tax entry, and the carry what its invoices do not
          // make up of it: no other earlier invoice's deferred VAT is the engine's, so none is
          // released by its payment.
          const carryPosted = opening.carry !== null;
          if (opening.treatment === 'migration.journal' || carryPosted)
            for (const entry of opening.invoices)
              if (
                entry.item &&
                openingInvoice.get(entry)?.cashVat === true &&
                !(carryPosted && carriedKeys.has(`${entry.direction}:${entry.id}`))
              )
                entry.codes.push(driver('OPENING_DEFERRED_VAT_CARRIED'));
        }
      }
    }
  }
  for (const entry of opening.invoices) entry.codes.sort(comparePaths);
  opening.codes.sort(comparePaths);
  for (const [synthetic, split] of [...openingSplits].sort(([a], [b]) => comparePaths(a, b)))
    for (const leaf of split.ok ? split.parts : split.leaves)
      opening.treasury.push({
        account: leaf.code,
        synthetic,
        outcome: 'why' in leaf ? driver(leaf.why) : 'used',
      });

  // Invoices first, each original before the credit notes of it; receipts with the cash.
  const booked = new Map<string, Booked>();
  const originals = new Map<string, SagaInvoice[]>();
  for (const invoice of documents.invoices)
    for (const settlement of settlementsOf(invoice))
      if (settlement.kind === 'storno' && settlement.stornoInvoiceId !== null) {
        const key = `${invoice.direction}:${settlement.stornoInvoiceId}`;
        const list = originals.get(key) ?? [];
        if (!list.includes(invoice)) list.push(invoice);
        originals.set(key, list);
      }

  const bookInvoice = async (invoice: SagaInvoice): Promise<Booked> => {
    const partner = partners.get(keyOf(invoice))!;
    const used: string[] = [];
    if (invoice.tip === 'C' && invoice.direction === 'purchase')
      used.push(`tipC=${assumptions.tipC}`);
    const record: InvoiceRecord = {
      id: invoice.id,
      direction: invoice.direction,
      state: 'gap',
      codes: [],
      assumptions: used,
      treatment: null,
      input: {
        saga: invoice,
        partner: partner.row,
        evidence: null,
        document: null,
        proposal: null,
      },
      checks: null,
      acknowledged: [],
      refusal: null,
      entry: null,
      bookingNote: null,
      comparison: { class: 'not-comparable', reason: 'not-posted' },
    };
    const booking = bookingOf(invoice);
    record.bookingNote = booking.note;
    const done = (state: MonthState, codes: Code[], extra: Partial<Booked> = {}): Booked => {
      record.state = state;
      record.codes = codes;
      record.comparison = compared(
        record.entry,
        booking.note?.rows ?? null,
        booking.reason,
        [],
        invoice.direction,
      );
      return { record, documentId: null, openItem: null, partyId: null, ...extra };
    };
    const unread = (outcome: Unread) => done(outcome.state, [driver(outcome.code)]);

    if (!plainType(invoice) && !(invoice.tip === 'C' && invoice.direction === 'purchase'))
      return unread({ state: 'question', code: 'DOCUMENT_TYPE_UNREAD' });
    if (!partner.ok)
      return unread({ state: partner.code in driverGaps ? 'gap' : 'question', code: partner.code });
    const refusedParty = partyRefusals.get(partner.key);
    if (refusedParty) return done('gap', [refusedParty]);
    if (invoice.lines.some((line) => line.account && lineAccounts.get(line.account) === null))
      return unread({ state: 'question', code: 'ACCOUNT_NOT_IN_ENGINE_CHART' });
    if (invoice.lines.some((line) => line.account && missingAccounts.has(accountFor(line.account))))
      return unread({ state: 'question', code: 'ACCOUNT_NOT_IN_CHART' });

    // A credit note's original: the invoice whose storno link names it, booked in the month or
    // carried by an opening item with its document.
    let original: SagaInvoice | null = null;
    let originalDocumentId: string | null = null;
    const negative = isNegative(invoice);
    if (negative && !asReceipt(invoice)) {
      const candidates = originals.get(keyOf(invoice)) ?? [];
      if (candidates.length === 0)
        return unread({ state: 'question', code: 'CREDIT_ORIGINAL_UNKNOWN' });
      if (candidates.length > 1)
        return unread({ state: 'question', code: 'CREDIT_ORIGINAL_AMBIGUOUS' });
      original = candidates[0]!;
      if (!monthKeys.has(keyOf(original))) {
        originalDocumentId = openingItems.get(keyOf(original))?.documentId ?? null;
        if (originalDocumentId === null)
          return unread({ state: 'gap', code: 'CREDIT_ORIGINAL_OUTSIDE_MONTH' });
      } else {
        const prior = booked.get(keyOf(original));
        if (!prior?.documentId || prior.record.state !== 'posted')
          return done(prior?.record.state ?? 'gap', [driver('CREDIT_ORIGINAL_NOT_POSTED')]);
        originalDocumentId = prior.documentId;
      }
      if (!original.number) return unread({ state: 'question', code: 'DOCUMENT_NUMBER_MISSING' });
    }

    const zeroRate = assumptions.zeroRate[invoice.direction];
    const cashAccount = asReceipt(invoice) ? cashPayment(invoice) : null;
    if (asReceipt(invoice) && !cashAccount)
      return unread({ state: 'question', code: 'RECEIPT_PAYMENT_UNKNOWN' });
    if (invoice.number && documentDate(invoice)?.field === 'DATA') used.push('documentDate=DATA');
    // A positive invoice deducting an advance on a revenue account (an expense account for a
    // purchase): the partner's open advance takes that part, as the engine books a deducted one.
    // A negative line deducts it when it nets its account to nothing, as the advance invoiced and
    // deducted on one account does. A line of an open advance's amount may deduct it or be a
    // discount of the same amount: a person says which. Any other (a discount, a correction)
    // stays on its account.
    let advance: { lines: number[]; item: OpenAdvance | null } | undefined;
    const deductions =
      !negative && !asReceipt(invoice) ? advanceDeductions(invoice, accountFor) : [];
    if (deductions.length) {
      const partyId = partyIds.get(partner.key);
      const held = partyId
        ? (
            await invoke<{
              items: { id: string; account: string; document: string | null; balance: string }[];
            }>('openItems.list', {
              partyId,
              kind: invoice.direction === 'sale' ? 'advance.received' : 'advance.paid',
            })
          ).items.filter((item) =>
            (invoice.direction === 'sale' ? /^419$/ : /^409[12]$/).test(item.account),
          )
        : [];
      const netting = deductions.filter((line) => line.nets);
      if (netting.length) {
        if (held.length > 1) return unread({ state: 'question', code: 'ADVANCE_AMBIGUOUS' });
        advance = {
          lines: netting.map((line) => line.index),
          item: held[0] ? { account: held[0].account, openItem: held[0].id } : null,
        };
      } else {
        const amountOf = (item: (typeof held)[number]) => item.balance.replace(/^-/, '');
        const matching = held.filter((item) =>
          deductions.some((line) => sameAmount(line.amount, amountOf(item))),
        );
        if (matching.length) {
          record.advances = matching
            .map((item) => ({ openItem: item.id, document: item.document, amount: amountOf(item) }))
            .sort(
              (x, y) =>
                comparePaths(x.document ?? '', y.document ?? '') ||
                comparePaths(x.openItem, y.openItem),
            );
          return unread({ state: 'question', code: 'ADVANCE_BY_AMOUNT' });
        }
      }
    }
    const reading = asReceipt(invoice)
      ? readReceipt({
          invoice,
          partner: partner.party,
          paid: cashAccount !== null,
          accountOf: accountFor,
        })
      : readInvoice({
          invoice,
          company: ownCompany,
          partner: partner.party,
          zeroRate,
          original: original?.number ?? null,
          accountOf: accountFor,
          ...(advance ? { advance } : {}),
        });
    // The choice of the stated category each 0% line used, once each.
    if (!asReceipt(invoice))
      for (const line of invoice.lines) {
        if (line.rate === null || decimal(line.rate)?.units !== 0n) continue;
        const chosen = zeroRateOf(zeroRate, line.account ?? '', invoice.direction)?.used;
        if (chosen && !used.includes(chosen)) used.push(chosen);
      }
    if ('code' in reading) return unread(reading);
    record.input.evidence = reading.evidence;
    record.input.document = {
      kind: reading.kind,
      body: reading.body,
      citations: reading.citations,
    };
    record.treatment = reading.treatment;

    let document: RecordedDocument;
    try {
      document = await recordDocument(reading);
    } catch (error) {
      record.refusal = refusalOf('document', error);
      return done('gap', [record.refusal.code]);
    }
    record.checks = document.checks?.map(({ code, status }) => ({ code, status })) ?? null;
    const proposal =
      reading.treatment === 'invoices.credit'
        ? {
            documentId: document.id,
            originalDocumentId,
            // An original taken from the opening has no VAT entry to read its deduction from:
            // SAGA's lines say it, whole as on any purchase line without a TIP_DED code.
            allocations:
              original && invoice.direction === 'purchase' && !monthKeys.has(keyOf(original))
                ? reading.allocations.map((part) => ({ ...part, deduction: 'full' }))
                : reading.allocations,
          }
        : reading.treatment === 'receipts.recognize'
          ? {
              documentId: document.id,
              allocations: reading.allocations,
              payment: { method: 'cash', account: cashAccount },
            }
          : { documentId: document.id, allocations: reading.allocations };
    record.input.proposal = proposal;
    const outcome = await book(reading.treatment, proposal);
    if (!outcome.ok) {
      record.refusal = outcome.refusal;
      record.input.proposal = { body: proposal, result: proposalOf(outcome.proposal) };
      return done(outcome.state, codesOf(outcome.refusal), { documentId: document.id });
    }
    record.acknowledged = outcome.acknowledged;
    record.entry = entryOf(outcome.proposal);
    const item = outcome.proposal.effect!.openItems.find((open) => open.documentId === document.id);
    return done('posted', [], {
      documentId: document.id,
      openItem: item?.id ?? null,
      partyId: item?.partyId ?? document.partyId,
    });
  };

  const invoicesFirst = monthInvoices.filter((invoice) => !asReceipt(invoice));
  for (const invoice of [
    ...invoicesFirst.filter((invoice) => !isNegative(invoice)),
    ...invoicesFirst.filter((invoice) => isNegative(invoice)),
  ])
    booked.set(keyOf(invoice), await bookInvoice(invoice));

  /** The open item a settlement of the invoice allocates to, if the books hold one. */
  const itemOf = (invoice: SagaInvoice): Item | null => {
    const month = booked.get(keyOf(invoice));
    if (month)
      return month.openItem
        ? { openItem: month.openItem, partyId: month.partyId, documentId: month.documentId }
        : null;
    return openingItems.get(keyOf(invoice)) ?? null;
  };
  const stateOf = (invoice: SagaInvoice): MonthState =>
    booked.get(keyOf(invoice))?.record.state ??
    (openingItems.has(keyOf(invoice)) ? 'posted' : 'gap');

  /** Why the books hold no item of an invoice booked before the month: the opening was not
   * posted, or carries no item of it (its own codes), or SAGA leaves it paid at the start. */
  const openingStops = new Set<Code>(
    (
      [
        'OPENING_ALIAS_MISSING',
        'OPENING_FILING_MISSING',
        'OPENING_MAPPING_BLOCKED',
        'OPENING_ACCOUNT_UNMAPPED',
        'OPENING_PARTY_UNKNOWN',
        'OPENING_PARTY_UNAVAILABLE',
        'OPENING_AMOUNT_FORMAT',
        'OPENING_REFUSED',
      ] as const
    ).map(driver),
  );
  const notOpen = (invoice: SagaInvoice): Code[] => {
    if (invoice.bookingDate === null) return [driver('OPENING_INVOICE_UNDATED')];
    const entry = opening.invoices.find(
      (item) => item.id === invoice.id && item.direction === invoice.direction,
    );
    const stops =
      opening.entry === null ? opening.codes.filter((code) => openingStops.has(code)) : [];
    // An item the opening would not have carried anyway, and the opening not posted either.
    if (entry && !entry.item) return [...new Set([...entry.codes, ...stops])];
    if (opening.entry === null) return stops;
    return [driver('OPENING_INVOICE_PAID')];
  };

  // Settlements: the month's notes settling the month's invoices and the earlier ones, by note.
  const leftOut: Counts = {};
  type Part = { invoice: SagaInvoice; settlement: SagaInvoiceSettlement };
  const groups = new Map<string, Part[]>();
  const outsideByNote = new Map<string, SettlementRecord['leftOut']>();
  for (const invoice of documents.invoices) {
    const ours = monthKeys.has(keyOf(invoice));
    const later = !ours && invoice.bookingDate !== null && invoice.bookingDate > last;
    for (const settlement of settlementsOf(invoice)) {
      const dated = inMonth(settlement.date, first, last);
      if (!ours) {
        // An earlier invoice's settlements before the month are in its opening item already.
        if (!dated) continue;
        if (later) {
          count(leftOut, 'later-invoice');
          const list = outsideByNote.get(settlement.noteId) ?? [];
          list.push({ id: invoice.id, direction: invoice.direction, reason: 'later-invoice' });
          outsideByNote.set(settlement.noteId, list);
          continue;
        }
      }
      if (settlement.date === null) count(leftOut, 'undated');
      else if (!dated) count(leftOut, 'outside-month');
      else if (settlement.kind === 'storno') count(leftOut, 'storno');
      else {
        const list = groups.get(settlement.noteId) ?? [];
        list.push({ invoice, settlement });
        groups.set(settlement.noteId, list);
      }
    }
  }

  // Transfers between a bank account and the cash desk, notes that settle no invoice: through 581
  // (a withdrawal: 581 = 5121x, then 5311 = 581; a deposit the other way), each side a note of
  // its own, every row of it between 581 and one treasury account in one direction; or direct
  // (5311 = 5121x, or the other way), every row between one cash desk and one bank account in one
  // direction, which the bank's side books whole, the desk on the line.
  type Transfer = {
    noteId: string;
    date: string;
    kind: 'cash' | 'bank';
    account: string;
    direction: 'receipt' | 'payment';
    rows: MonthJournalRow[];
    /** A direct transfer's cash desk. */
    desk: string | null;
  };
  const cashDesk = (code: string | null) => code !== null && /^531/.test(code);
  const bankAccount = (code: string | null) => code !== null && /^512/.test(code);
  const transit = (code: string | null) => code !== null && /^581(\.|$)/.test(code);
  const rowsByNote = new Map<string, MonthJournalRow[]>();
  for (const row of monthRows)
    rowsByNote.set(row.noteId, [...(rowsByNote.get(row.noteId) ?? []), row]);
  const transfers: Transfer[] = [];
  for (const [noteId, rows] of rowsByNote) {
    if (groups.has(noteId)) continue;
    const date = rows.map((row) => row.date).sort(comparePaths)[0]!;
    // Direct, seen from the bank: money out to the desk is a payment, in from it a receipt.
    const direct = rows.map((row) =>
      cashDesk(row.debitAccount) && bankAccount(row.creditAccount)
        ? { bank: row.creditAccount!, desk: row.debitAccount!, direction: 'payment' as const }
        : bankAccount(row.debitAccount) && cashDesk(row.creditAccount)
          ? { bank: row.debitAccount!, desk: row.creditAccount!, direction: 'receipt' as const }
          : null,
    );
    if (direct.every((side) => side !== null)) {
      const banks = new Set(direct.map((side) => side!.bank));
      const desks = new Set(direct.map((side) => side!.desk));
      const directions = new Set(direct.map((side) => side!.direction));
      if (banks.size === 1 && desks.size === 1 && directions.size === 1)
        transfers.push({
          noteId,
          date,
          kind: 'bank',
          account: [...banks][0]!,
          direction: [...directions][0]!,
          rows,
          desk: [...desks][0]!,
        });
      continue;
    }
    const sides = rows.map((row) =>
      transit(row.creditAccount) && !transit(row.debitAccount)
        ? { account: row.debitAccount, direction: 'receipt' as const }
        : transit(row.debitAccount) && !transit(row.creditAccount)
          ? { account: row.creditAccount, direction: 'payment' as const }
          : null,
    );
    if (sides.some((side) => !side?.account)) continue;
    const accounts = new Set(sides.map((side) => side!.account!));
    const directions = new Set(sides.map((side) => side!.direction));
    const account = [...accounts][0]!;
    const kind = /^531/.test(account) ? 'cash' : /^512/.test(account) ? 'bank' : null;
    if (accounts.size !== 1 || directions.size !== 1 || !kind) continue;
    transfers.push({
      noteId,
      date,
      kind,
      account,
      direction: [...directions][0]!,
      rows,
      desk: null,
    });
  }

  // Cash desks the month's cash notes use, from CONTURI; the D406 opened their balances.
  const cashAccounts = new Set<string>();
  for (const parts of groups.values()) {
    const rows = documents.notes[parts[0]!.settlement.noteId]?.rows ?? [];
    const partnerAccounts = new Set(parts.map((part) => part.invoice.partnerAccount ?? ''));
    for (const account of classFive(rows, partnerAccounts).accounts)
      if (/^531\d?$/.test(account)) cashAccounts.add(account);
  }
  for (const transfer of transfers) {
    const desk = transfer.desk ?? (transfer.kind === 'cash' ? transfer.account : null);
    if (desk && /^531\d?$/.test(desk)) cashAccounts.add(desk);
  }
  for (const account of [...cashAccounts].sort(comparePaths)) {
    const name = chartNames.get(account)?.trim();
    if (!name || name.length < 2) {
      count(setup.treasury.refused, driver('ACCOUNT_NOT_IN_CHART'));
      continue;
    }
    try {
      await invoke('treasury.createAccount', {
        kind: 'cash',
        name: name.slice(0, 200),
        currency: 'RON',
        ledgerAccount: account,
        openedOn: first,
      });
      setup.treasury.created++;
    } catch (error) {
      count(setup.treasury.refused, refusalOf('setup', error).code);
    }
  }

  // Bank accounts: one per bank account (5121 or an analytic of it) the month's journal moves,
  // with the IBAN SOCIET holds in the field the assumptions file names, and one statement each.
  const statements: StatementRecord[] = [];
  const banks = new Map<string, Bank>();
  let movementsRecorded = 0;
  const bankAccounts = [
    ...new Set(
      monthRows
        .flatMap((row) => [row.debitAccount, row.creditAccount])
        .filter((code): code is string => code !== null && /^5121(\.|$)/.test(code)),
    ),
  ].sort(comparePaths);
  for (const account of bankAccounts) {
    const record: StatementRecord = {
      account,
      field: assumptions.banks[account] ?? null,
      state: 'gap',
      codes: [],
      balances: null,
      balanceRefusal: null,
      opening: null,
      closing: null,
      entries: statementEntries(monthRows, account),
      evidence: null,
      refusal: null,
    };
    statements.push(record);
    const fail = (state: 'question' | 'gap', code: DriverCode, extra: Code[] = []) => {
      record.state = state;
      record.codes = [driver(code), ...extra];
      banks.set(account, { ready: false, state, code });
    };
    if (!record.field) {
      fail('question', 'BANK_STATEMENT_MISSING');
      continue;
    }
    const iban = society?.ibans[record.field]?.replace(/\s+/g, '').toUpperCase();
    if (!iban || !isValidIban(iban) || !(await ensureAccount(account))) {
      fail('gap', 'BANK_ACCOUNT_UNAVAILABLE');
      continue;
    }
    const name = chartNames.get(account)?.trim();
    let treasuryId: string;
    try {
      treasuryId = (
        await invoke<{ id: string }>('treasury.createAccount', {
          kind: 'bank',
          name: (name && name.length >= 2 ? name : `Cont bancar ${account}`).slice(0, 200),
          iban,
          currency: 'RON',
          ledgerAccount: account,
          openedOn: first,
        })
      ).id;
      setup.treasury.created++;
    } catch (error) {
      record.refusal = refusalOf('setup', error);
      count(setup.treasury.refused, record.refusal.code);
      fail('gap', 'BANK_ACCOUNT_UNAVAILABLE', [record.refusal.code]);
      continue;
    }
    if (previous && current && links) {
      // The balances the filings state for the account, read through the mapping; or SAGA's,
      // checked against the one synthetic both filings hold over it.
      const read = statementBalances({
        previous: previous.filed,
        current: current.filed,
        account,
        links,
        dates: { start: previousEnd, end: last },
        split: sagaSplit,
      });
      record.opening = read.opening;
      record.closing = read.closing;
      record.balances = read.balances;
      record.balanceRefusal = read.refusal && {
        code: driver(read.refusal.code),
        date: read.refusal.date,
      };
    } else
      // No filing to read the balances from: the month before's, whose closing opens the
      // statement, or else the month's own, which closes it.
      record.balanceRefusal = {
        code: driver('STATEMENT_BALANCE_UNFILED'),
        date: previous ? last : previousEnd,
      };
    if (
      record.opening === null ||
      record.closing === null ||
      money(record.opening) === null ||
      money(record.closing) === null
    ) {
      fail('gap', 'STATEMENT_BALANCE_UNFILED');
      continue;
    }
    if (!balances(record.opening, record.entries, record.closing)) {
      fail('gap', 'STATEMENT_UNBALANCED');
      continue;
    }
    const rendered = renderStatement({
      account,
      field: record.field,
      iban,
      bank: society?.banks[record.field === 'C1' ? 'B1' : 'B2'] ?? null,
      from: first,
      to: last,
      opening: record.opening,
      closing: record.closing,
      entries: record.entries,
      checkedAgainst: record.balances?.source === 'saga' ? record.balances.synthetic : null,
    });
    record.evidence = rendered.evidence;
    try {
      await invoke('bank.recordStatement', {
        evidenceId: await evidenceOf(rendered.evidence),
        accountId: treasuryId,
        statement: rendered.statement,
      });
    } catch (error) {
      record.refusal = refusalOf('statement', error);
      fail('gap', 'STATEMENT_NOT_RECORDED', [record.refusal.code]);
      continue;
    }
    const listed = await invoke<{
      items: { id: string; amount: string | null; reference: string | null }[];
    }>('bank.movements', { treasuryAccountId: treasuryId });
    const movements = new Map<string, { id: string; amount: string }[]>();
    for (const entry of record.entries) {
      const found = listed.items.filter((item) => item.reference === movementReference(entry));
      if (found.length !== 1 || found[0]!.amount === null) continue;
      movementsRecorded++;
      movements.set(entry.noteId, [
        ...(movements.get(entry.noteId) ?? []),
        { id: found[0]!.id, amount: found[0]!.amount },
      ]);
    }
    record.state = 'recorded';
    banks.set(account, { ready: true, movements });
  }

  let movementsSettled = 0;
  /** The notes the run booked on a cash desk. */
  const deskNotes = new Set<string>();
  /** The days a note's rows move an account on: one entry moves it on one. */
  const daysMoving = (
    rows: readonly {
      debitAccount: string | null;
      creditAccount: string | null;
      date: string | null;
    }[],
    account: string,
  ) =>
    new Set(
      rows
        .filter((row) => (row.debitAccount === account) !== (row.creditAccount === account))
        .map((row) => row.date),
    ).size;
  /** SAGA's desk on a date, from the same start as the engine's (the opening's balance of the
   * account, none without an opening) moved by the month's REGISTRU rows up to the day. */
  const sagaDesk = (account: string, date: string) => {
    let net = '0';
    if (opening.entry)
      for (const line of opening.lines)
        if (line.account === account)
          net = line.side === 'D' ? add(net, line.amount)! : delta(net, line.amount);
    for (const row of monthRows) {
      if (row.date > date || row.debitAccount === row.creditAccount) continue;
      if (row.debitAccount === account) net = add(net, row.amount)!;
      else if (row.creditAccount === account) net = delta(net, row.amount);
    }
    return net;
  };
  /** The month's notes up to the day that bring money into the desk and that the run did not
   * book, by FEL_D and the rows' accounts. */
  const inflowsUpTo = (account: string, date: string) => {
    const kinds = new Map<
      string,
      { kind: string | null; debit: string; credit: string; notes: Set<string>; amount: string }
    >();
    for (const row of monthRows) {
      if (row.date > date || row.debitAccount !== account || row.creditAccount === account)
        continue;
      if (deskNotes.has(row.noteId) || row.creditAccount === null) continue;
      const key = JSON.stringify([row.felD, row.debitAccount, row.creditAccount]);
      const kind = kinds.get(key) ?? {
        kind: row.felD,
        debit: row.debitAccount,
        credit: row.creditAccount,
        notes: new Set<string>(),
        amount: '0',
      };
      kind.notes.add(row.noteId);
      kind.amount = add(kind.amount, row.amount) ?? kind.amount;
      kinds.set(key, kind);
    }
    return [...kinds]
      .sort(([a], [b]) => comparePaths(a, b))
      .map(([, { notes, amount, ...kind }]) => ({
        ...kind,
        notes: notes.size,
        amount: money(amount) ?? amount,
      }));
  };
  /** The engine's desk at the end of a day, as cash.record reads it: every posted line on the
   * account up to the day (`cash.register`). */
  const engineDesk = async (account: string, date: string) =>
    (await invoke<{ closing: string }>('cash.register', { account, from: date, to: date })).closing;
  /**
   * A cash movement (`movement`, signed: what it brings into the desk) that leaves the engine's
   * desk below zero on its day: when SAGA's desk covers it and the month's notes up to the day that
   * brought money into the desk and that the run did not book add up to the shortfall at least,
   * the driver's code goes first, with those inflows; otherwise the codes stand alone.
   */
  const deskShort = async (
    record: SettlementRecord,
    account: string,
    movement: string,
    codes: Code[],
  ): Promise<Code[]> => {
    if (sagaDesk(account, record.date).startsWith('-')) return codes;
    const after = add(await engineDesk(account, record.date), movement)!;
    const inflows = inflowsUpTo(account, record.date);
    const brought = inflows.reduce((sum, kind) => add(sum, kind.amount)!, '0');
    if (add(brought, after)!.startsWith('-')) return codes;
    record.inflows = inflows;
    return [driver('CASH_INFLOW_NOT_BOOKED'), ...codes];
  };
  /** A cash entry the engine refused: for leaving the desk below zero, as `deskShort` says. */
  const cashRefusal = async (
    record: SettlementRecord,
    account: string,
    movement: string,
    codes: Code[],
  ): Promise<Code[]> =>
    codes.includes('engine:CASH_NEGATIVE') ? deskShort(record, account, movement, codes) : codes;
  /** The company itself, the party of a cash entry moving its own money; or the engine's
   * refusal of it. */
  let ownParty: { id: string } | { code: Code } | null = null;
  const companyParty = async () => {
    if (!ownParty)
      try {
        ownParty = {
          id: (
            await invoke<{ id: string }>('parties.create', {
              kind: 'ro_legal_entity',
              country: 'RO',
              taxId: context.company.cui,
              name: context.company.name,
            })
          ).id,
        };
        setup.parties.created++;
      } catch (error) {
        ownParty = { code: refusalOf('setup', error).code };
        count(setup.parties.refused, ownParty.code);
      }
    return ownParty;
  };

  /** One side of a transfer through 581, or a direct transfer from its bank side, booked as its
   * treatment books it. */
  const bookTransfer = async (transfer: Transfer): Promise<SettlementRecord> => {
    const { noteId, date, kind, account, direction, rows, desk } = transfer;
    const record: SettlementRecord = {
      noteId,
      date,
      kind,
      direction,
      purpose: 'transfer',
      state: 'gap',
      codes: [],
      treatment: null,
      invoices: [],
      leftOut: [],
      inflows: null,
      input: { evidence: null, proposal: null },
      acknowledged: [],
      refusal: null,
      entry: null,
      note: { rows },
      comparison: { class: 'not-comparable', reason: 'not-posted' },
    };
    const done = (state: MonthState, codes: Code[]) => {
      record.state = state;
      record.codes = codes;
      record.comparison = compared(record.entry, rows, null);
      return record;
    };
    const lines = rows.map((row) => ({
      account: (direction === 'receipt' ? row.creditAccount : row.debitAccount)!,
      amount: money(row.amount)!,
    }));
    const posted = (outcome: { proposal: ProposalView; acknowledged: string[] }) => {
      record.acknowledged = outcome.acknowledged;
      record.entry = entryOf(outcome.proposal);
      return done('posted', []);
    };
    if (kind === 'cash') {
      if (!/^531\d?$/.test(account)) return done('gap', [driver('CASH_ACCOUNT_UNSUPPORTED')]);
      const numbers = [...new Set(rows.flatMap((row) => (row.ndp ? [row.ndp] : [])))];
      if (numbers.length !== 1) return done('question', [driver('CASH_DOCUMENT_NUMBER_MISSING')]);
      if (daysMoving(rows, account) > 1) return done('gap', [driver('MOVEMENT_AMBIGUOUS')]);
      const party = await companyParty();
      if ('code' in party) return done('gap', [driver('TRANSFER_PARTY_UNAVAILABLE'), party.code]);
      const evidence = renderCashNote({
        noteId,
        date,
        number: numbers[0]!,
        direction,
        rows,
        settles: [],
      });
      record.input.evidence = evidence;
      record.treatment = 'cash.record';
      const proposal = {
        account,
        date,
        direction,
        number: numbers[0],
        partyId: party.id,
        evidenceId: await evidenceOf(evidence),
        lines,
      };
      record.input.proposal = proposal;
      const outcome = await book('cash.record', proposal);
      if (!outcome.ok) {
        record.refusal = outcome.refusal;
        record.input.proposal = { body: proposal, result: proposalOf(outcome.proposal) };
        const total = lines.reduce((sum, line) => add(sum, line.amount)!, '0');
        return done(
          outcome.state,
          await cashRefusal(
            record,
            account,
            direction === 'receipt' ? total : negate(total),
            codesOf(outcome.refusal),
          ),
        );
      }
      deskNotes.add(noteId);
      return posted(outcome);
    }
    if (!/^5121(\.|$)/.test(account)) return done('gap', [driver('BANK_ACCOUNT_UNSUPPORTED')]);
    if (desk && !/^531\d?$/.test(desk)) return done('gap', [driver('CASH_ACCOUNT_UNSUPPORTED')]);
    const bank = banks.get(account);
    if (!bank) return done('question', [driver('BANK_STATEMENT_MISSING')]);
    if (!bank.ready) return done(bank.state, [driver(bank.code)]);
    const found = bank.movements.get(noteId) ?? [];
    if (found.length !== 1) return done('gap', [driver('MOVEMENT_AMBIGUOUS')]);
    const movement = found[0]!;
    const outgoing = movement.amount.startsWith('-');
    const explained = lines.reduce<string | null>((sum, line) => add(sum, line.amount), '0');
    if (
      outgoing !== (direction === 'payment') ||
      explained === null ||
      !sameAmount(explained, outgoing ? negate(movement.amount) : movement.amount)
    )
      return done('gap', [driver('MOVEMENT_UNEXPLAINED')]);
    // A deposit takes the money out of the desk, whose balance bank.settle does not check: the
    // driver checks it as cash.record would (CASH_NEGATIVE), and books no deposit that leaves the
    // engine's desk below zero on its day.
    if (desk && direction === 'receipt') {
      const taken = negate(explained);
      if (add(await engineDesk(desk, date), taken)!.startsWith('-'))
        return done('gap', await deskShort(record, desk, taken, [driver('DEPOSIT_DESK_NEGATIVE')]));
    }
    record.treatment = 'bank.settle';
    const proposal = {
      movementId: movement.id,
      allocations: [],
      lines,
      description: `Nota contabilă SAGA ${noteId}`,
    };
    record.input.proposal = proposal;
    const outcome = await book('bank.settle', proposal);
    if (!outcome.ok) {
      record.refusal = outcome.refusal;
      record.input.proposal = { body: proposal, result: proposalOf(outcome.proposal) };
      return done(outcome.state, codesOf(outcome.refusal));
    }
    movementsSettled++;
    // The desk's line is in its turnover: the run booked the note on it.
    if (desk) deskNotes.add(noteId);
    return posted(outcome);
  };

  const bookNote = async (noteId: string, parts: Part[]): Promise<SettlementRecord> => {
    const date = parts.map((part) => part.settlement.date!).sort(comparePaths)[0]!;
    const note = documents.notes[noteId];
    const outside = outsideByNote.get(noteId) ?? [];
    const record: SettlementRecord = {
      noteId,
      date,
      kind: null,
      direction: null,
      purpose: 'invoices',
      state: 'gap',
      codes: [],
      treatment: null,
      invoices: parts.map(({ invoice, settlement }) => ({
        id: invoice.id,
        direction: invoice.direction,
        amount: settlement.amount,
        opening: !monthKeys.has(keyOf(invoice)),
        booked: false,
        leftOut: null,
        why: [],
      })),
      leftOut: outside,
      inflows: null,
      input: { evidence: null, proposal: null },
      acknowledged: [],
      refusal: null,
      entry: null,
      note: note ? { rows: note.rows } : null,
      comparison: { class: 'not-comparable', reason: 'not-posted' },
    };
    // An earlier invoice whose deferred VAT the opening did not carry: its payment releases none.
    const known = [
      ...new Set(
        opening.invoices
          .filter((entry) =>
            parts.some(
              (part) => part.invoice.id === entry.id && part.invoice.direction === entry.direction,
            ),
          )
          .flatMap((entry) => entry.codes)
          .filter(
            (code) =>
              code === driver('OPENING_DEFERRED_VAT_CARRIED') ||
              code === driver('OPENING_VAT_CARRY_REFUSED'),
          ),
      ),
    ];
    const done = (state: MonthState, codes: Code[], reason: NotComparableReason | null = null) => {
      record.state = state;
      record.codes = codes;
      record.comparison =
        reason === 'booked-with-receipt'
          ? { class: 'not-comparable', reason }
          : compared(
              record.entry,
              note?.rows ?? null,
              reason ?? (note ? null : 'note-rows-missing'),
              known,
              new Set(parts.map((part) => part.invoice.direction)).size === 1
                ? parts[0]!.invoice.direction
                : null,
            );
      return record;
    };
    const same = (part: Part, item: SettlementRecord['invoices'][number]) =>
      part.invoice.id === item.id && part.invoice.direction === item.direction;
    const directions = new Set(parts.map((part) => part.invoice.direction));
    record.direction =
      directions.size === 1 ? (directions.has('purchase') ? 'payment' : 'receipt') : null;

    // A fiscal receipt's payment is booked with it.
    const receiptOf = (invoice: SagaInvoice) => monthKeys.has(keyOf(invoice)) && asReceipt(invoice);
    const receipts = parts.filter((part) => receiptOf(part.invoice));
    if (receipts.length) {
      for (const item of record.invoices)
        if (receipts.some((part) => same(part, item))) item.leftOut = 'booked-with-receipt';
      if (receipts.length === parts.length) {
        const states = receipts.map((part) => stateOf(part.invoice));
        record.kind = 'cash';
        if (states.every((state) => state === 'posted')) {
          for (const item of record.invoices) item.booked = true;
          return done('posted', [], 'booked-with-receipt');
        }
        return done(states.includes('gap') ? 'gap' : 'question', [driver('INVOICE_NOT_POSTED')]);
      }
    }
    const paying = parts.filter((part) => !receiptOf(part.invoice));
    if (paying.some((part) => part.settlement.kind === 'other')) {
      record.kind = 'other';
      return done('gap', [driver('SETTLEMENT_OTHER_UNMAPPED')]);
    }
    if (directions.size > 1) return done('gap', [driver('SETTLEMENT_MIXED_DIRECTIONS')]);
    const rows = note?.rows ?? [];
    const partnerAccounts = new Set(paying.map((part) => part.invoice.partnerAccount ?? ''));
    const { accounts, numbers } = classFive(rows, partnerAccounts);
    if (accounts.length !== 1) return done('question', [driver('SETTLEMENT_ACCOUNT_AMBIGUOUS')]);
    const account = accounts[0]!;
    /** Why the books hold no item of a part: the month's invoice was not posted, or the opening
     * carries no item of the earlier one (and why). */
    const missing = (part: Part): Code[] =>
      monthKeys.has(keyOf(part.invoice))
        ? [driver('INVOICE_NOT_POSTED')]
        : [driver('EARLIER_INVOICE_NOT_OPEN'), ...notOpen(part.invoice)];
    const markMissing = () => {
      for (const item of record.invoices) {
        const part = paying.find((candidate) => same(candidate, item));
        if (item.leftOut !== null || !part || itemOf(part.invoice)) continue;
        const [code, ...why] = missing(part);
        item.leftOut = code!;
        item.why = why;
      }
    };
    /** Only invoices the books hold open can be settled; the others end in their own state. */
    const unposted = () => {
      markMissing();
      const absent = paying.filter((part) => !itemOf(part.invoice));
      const states = absent.map((part) => stateOf(part.invoice));
      const codes = [...new Set(absent.flatMap(missing))].sort(comparePaths);
      return done(states.includes('gap') ? 'gap' : 'question', codes);
    };
    // Whatever stops the settlement first, each invoice the books hold no item of says why.
    markMissing();

    if (account.startsWith('512')) {
      record.kind = 'bank';
      // Only 5121x has an IBAN the assumptions can name, so only it has a statement.
      if (!/^5121(\.|$)/.test(account)) return done('gap', [driver('BANK_ACCOUNT_UNSUPPORTED')]);
      const bank = banks.get(account);
      if (!bank) return done('question', [driver('BANK_STATEMENT_MISSING')]);
      if (!bank.ready) return done(bank.state, [driver(bank.code)]);
      if (paying.some((part) => isNegative(part.invoice) || !positive(part.settlement.amount)))
        return done('gap', [driver('SETTLEMENT_NEGATIVE')]);
      // bank.settle explains the whole movement: every invoice it pays must be open.
      if (paying.some((part) => !itemOf(part.invoice))) return unposted();
      const found = bank.movements.get(noteId) ?? [];
      if (found.length !== 1) return done('gap', [driver('MOVEMENT_AMBIGUOUS')]);
      const movement = found[0]!;
      const outgoing = movement.amount.startsWith('-');
      if (outgoing !== (record.direction === 'payment'))
        return done('gap', [driver('MOVEMENT_UNEXPLAINED')]);
      // The note's other rows on the bank account: a fee, interest or a transfer, on accounts
      // without partners.
      const lines: { account: string; amount: string }[] = [];
      let unexplained = false;
      for (const row of rows) {
        const onDebit = row.debitAccount === account;
        if (onDebit === (row.creditAccount === account)) continue;
        const other = onDebit ? row.creditAccount : row.debitAccount;
        if (other !== null && partnerAccounts.has(other)) continue;
        const amount = row.amount === null ? null : money(row.amount);
        if (other === null || controlKindOf(other) || onDebit === outgoing || amount === null) {
          unexplained = true;
          continue;
        }
        await ensureAccount(other);
        lines.push({ account: other, amount });
      }
      const allocations = paying.map((part) => ({
        openItem: itemOf(part.invoice)!.openItem,
        amount: money(part.settlement.amount!)!,
      }));
      const explained = [...allocations, ...lines].reduce<string | null>(
        (sum, part) => add(sum, part.amount),
        '0',
      );
      const magnitude = outgoing ? negate(movement.amount) : movement.amount;
      if (unexplained || explained === null || !sameAmount(explained, magnitude))
        return done('gap', [driver('MOVEMENT_UNEXPLAINED')]);
      record.treatment = 'bank.settle';
      const proposal = {
        movementId: movement.id,
        allocations,
        lines,
        description: `Nota contabilă SAGA ${noteId}`,
      };
      record.input.proposal = proposal;
      const outcome = await book('bank.settle', proposal);
      if (!outcome.ok) {
        record.refusal = outcome.refusal;
        record.input.proposal = { body: proposal, result: proposalOf(outcome.proposal) };
        return done(outcome.state, codesOf(outcome.refusal));
      }
      movementsSettled++;
      for (const item of record.invoices) item.booked = true;
      record.acknowledged = outcome.acknowledged;
      record.entry = entryOf(outcome.proposal);
      return done('posted', [], outside.length === 0 ? null : 'note-shared-outside');
    }

    if (!account.startsWith('531')) return done('gap', [driver('SETTLEMENT_ACCOUNT_UNMAPPED')]);
    record.kind = 'cash';
    if (!/^531\d?$/.test(account)) return done('gap', [driver('CASH_ACCOUNT_UNSUPPORTED')]);
    if (paying.some((part) => isNegative(part.invoice) || !positive(part.settlement.amount)))
      return done('gap', [driver('SETTLEMENT_NEGATIVE')]);
    if (new Set(paying.map((part) => part.invoice.partnerCode)).size > 1)
      return done('gap', [driver('SETTLEMENT_SEVERAL_PARTIES')]);
    if (numbers.length !== 1) return done('question', [driver('CASH_DOCUMENT_NUMBER_MISSING')]);
    // One entry moves the desk on one day: a note moving it on several would leave the engine's
    // desk apart from SAGA's between them, as on a bank account.
    if (daysMoving(rows, account) > 1) return done('gap', [driver('MOVEMENT_AMBIGUOUS')]);

    // cash.record moves the desk by what it settles: every invoice the note pays must be open, or
    // the desk would drift from SAGA's.
    if (paying.some((part) => !itemOf(part.invoice))) return unposted();
    const party = itemOf(paying[0]!.invoice)!.partyId;
    // As for a bank movement: the note's rows on the desk are the invoices it pays and rows on
    // accounts without partners, in the note's direction, and nothing else.
    const receipt = record.direction === 'receipt';
    const lines: { account: string; amount: string }[] = [];
    let unexplained = false;
    let movement = '0';
    for (const row of rows) {
      const onDebit = row.debitAccount === account;
      if (onDebit === (row.creditAccount === account)) continue;
      const amount = row.amount === null ? null : money(row.amount);
      if (amount === null) {
        unexplained = true;
        continue;
      }
      movement = onDebit ? add(movement, amount)! : delta(movement, amount);
      const other = onDebit ? row.creditAccount : row.debitAccount;
      if (other !== null && partnerAccounts.has(other)) continue;
      if (other === null || controlKindOf(other) || onDebit !== receipt) {
        unexplained = true;
        continue;
      }
      await ensureAccount(other);
      lines.push({ account: other, amount });
    }
    const allocations = paying.map((part) => ({
      openItem: itemOf(part.invoice)!.openItem,
      amount: money(part.settlement.amount!)!,
    }));
    const explained = [...allocations, ...lines].reduce<string | null>(
      (sum, part) => add(sum, part.amount),
      '0',
    );
    if (
      unexplained ||
      explained === null ||
      movement.startsWith('-') === receipt ||
      !sameAmount(explained, receipt ? movement : negate(movement))
    )
      return done('gap', [driver('MOVEMENT_UNEXPLAINED')]);
    const evidence = renderCashNote({
      noteId,
      date,
      number: numbers[0]!,
      direction: record.direction!,
      rows,
      settles: paying.map((part) => ({ invoice: part.invoice, amount: part.settlement.amount! })),
    });
    record.input.evidence = evidence;
    record.treatment = 'cash.record';
    const proposal = {
      account,
      date,
      direction: record.direction,
      number: numbers[0],
      partyId: party,
      evidenceId: await evidenceOf(evidence),
      allocations,
      ...(lines.length ? { lines } : {}),
    };
    record.input.proposal = proposal;
    const outcome = await book('cash.record', proposal);
    if (!outcome.ok) {
      record.refusal = outcome.refusal;
      record.input.proposal = { body: proposal, result: proposalOf(outcome.proposal) };
      return done(
        outcome.state,
        await cashRefusal(record, account, movement, codesOf(outcome.refusal)),
      );
    }
    deskNotes.add(noteId);
    for (const item of record.invoices) if (item.leftOut === null) item.booked = true;
    record.acknowledged = outcome.acknowledged;
    record.entry = entryOf(outcome.proposal);
    // The note's rows hold the parts it settles that this entry does not: they cannot match.
    const whole = outside.length === 0 && record.invoices.every((item) => item.booked);
    return done('posted', [], whole ? null : 'note-shared-outside');
  };

  // Cash moves in date order, what comes in on a day before what goes out, so that the desk
  // holds what each payment takes.
  type Event = { date: string; order: number; key: string; act: () => Promise<void> };
  const events: Event[] = [];
  const settlements: SettlementRecord[] = [];
  for (const invoice of monthInvoices.filter(asReceipt))
    events.push({
      date: documentDate(invoice)?.date ?? invoice.bookingDate!,
      order: 1,
      key: invoice.id,
      act: async () => void booked.set(keyOf(invoice), await bookInvoice(invoice)),
    });
  for (const [noteId, parts] of groups)
    events.push({
      date: parts.map((part) => part.settlement.date!).sort(comparePaths)[0]!,
      order: parts.every((part) => part.invoice.direction === 'sale') ? 0 : 2,
      key: noteId,
      act: async () => void settlements.push(await bookNote(noteId, parts)),
    });
  // Money into the desk on a day comes before what goes out of it: a transfer's cash side, or a
  // direct withdrawal (a payment of the bank's); a bank side through 581 moves no desk.
  const intoDesk = (transfer: Transfer) =>
    transfer.desk ? transfer.direction === 'payment' : transfer.direction === 'receipt';
  for (const transfer of transfers)
    events.push({
      date: transfer.date,
      order: transfer.kind === 'bank' && !transfer.desk ? 1 : intoDesk(transfer) ? 0 : 2,
      key: transfer.noteId,
      act: async () => void settlements.push(await bookTransfer(transfer)),
    });
  events.sort((a, b) => comparePaths(a.date, b.date) || a.order - b.order || byKey(a.key, b.key));
  for (const event of events) await event.act();
  settlements.sort((a, b) => comparePaths(a.date, b.date) || byKey(a.noteId, b.noteId));

  const invoices = monthInvoices.map((invoice) => booked.get(keyOf(invoice))!.record);
  const openingCodes: Counts = {};
  for (const code of opening.codes) count(openingCodes, code);
  for (const entry of opening.invoices) for (const code of entry.codes) count(openingCodes, code);
  const unreadCodes: Counts = {};
  for (const entry of opening.invoices) if (entry.unread) count(unreadCodes, entry.unread);
  const statementCodes: Counts = {};
  for (const record of statements) for (const code of record.codes) count(statementCodes, code);
  const treasuryRefused: Counts = {};
  for (const leaf of opening.treasury)
    if (leaf.outcome !== 'used') count(treasuryRefused, leaf.outcome);
  const statementRefused: Counts = {};
  for (const record of statements)
    if (record.balanceRefusal) count(statementRefused, record.balanceRefusal.code);
  const legalChoices = new Set([
    'VEHICLE_UNNAMED',
    'CASH_LIMIT',
    'CASH_CEILING',
    'CASH_LOAN',
    'CASH_FINANCING',
    'CASH_OWNER',
  ]);
  const legal: MonthSummary['acknowledgedLegal'] = { records: 0, byCode: {} };
  for (const record of [...invoices, ...settlements]) {
    if (record.state !== 'posted') continue;
    const chosen = record.acknowledged.filter((code) => legalChoices.has(code));
    if (chosen.length) legal.records++;
    for (const code of chosen) count(legal.byCode, code);
  }
  const purposes: Counts = {};
  for (const record of settlements) count(purposes, record.purpose);
  const bookingNotes = new Set(monthInvoices.map((invoice) => invoice.booking?.noteId));
  return {
    opening,
    statements,
    invoices,
    settlements,
    cnpCodes: [...cnpCodes].sort(comparePaths),
    summary: {
      schemaVersion: 1,
      assumptions: {
        company: context.company.source,
        banks: Object.keys(assumptions.banks).length ? 'stated' : 'unstated',
        documentDate: 'DATA_DOC, else DATA',
        tipC: assumptions.tipC,
        'vat.status': assumptions.vat.status ?? 'unstated',
        'vat.period': assumptions.vat.period ?? 'unstated',
        'vat.cash': assumptions.vat.cash ?? 'unstated',
        'zeroRate.purchase': zeroRateSummary(assumptions.zeroRate.purchase),
        'zeroRate.sale': zeroRateSummary(assumptions.zeroRate.sale),
        openingImputation: assumptions.openingImputation ?? 'unstated',
      },
      opening: {
        mode: opening.mode,
        treatment: opening.treatment,
        refused: Object.fromEntries(
          opening.refusals.map((refusal) => [refusal.treatment, refusal.code]),
        ),
        byCode: sortedCounts(openingCodes),
        unread: sortedCounts(unreadCodes),
        lines: opening.lines.length,
        fromSaga: opening.lines.filter((line) => line.saga).length,
        treasury: {
          used: opening.treasury.filter((leaf) => leaf.outcome === 'used').length,
          refused: sortedCounts(treasuryRefused),
        },
        sagaCheck,
        items: {
          invoices: opening.invoices.filter((entry) => entry.item).length,
          withDocument: opening.invoices.filter((entry) => entry.document).length,
          unallocated: opening.lines.filter((line) => line.item === 'unallocated' && !line.conflict)
            .length,
          carried: carriedInvoices,
        },
        outsideDoubleEntry: openingCounts.outside,
        unknown: openingCounts.unknown,
      },
      bank: {
        accounts: statements.length,
        statements: {
          recorded: statements.filter((record) => record.state === 'recorded').length,
          byCode: sortedCounts(statementCodes),
          balances: {
            filed: statements.filter((record) => record.balances?.source === 'filed').length,
            saga: statements.filter((record) => record.balances?.source === 'saga').length,
            refused: sortedCounts(statementRefused),
          },
        },
        movements: { recorded: movementsRecorded, settled: movementsSettled },
      },
      invoices: tally(invoices.map((record) => ({ ...record, by: record.direction }))),
      settlements: {
        ...tally(settlements.map((record) => ({ ...record, by: record.direction ?? 'mixed' }))),
        leftOut: sortedCounts(leftOut),
        byPurpose: sortedCounts(purposes),
        sharedWithBooking: [...groups.keys()].filter((noteId) => bookingNotes.has(noteId)).length,
      },
      setup: {
        profile: { ...setup.profile, refused: sortedCounts(setup.profile.refused) },
        parties: { ...setup.parties, refused: sortedCounts(setup.parties.refused) },
        accounts: { ...setup.accounts, refused: sortedCounts(setup.accounts.refused) },
        treasury: { ...setup.treasury, refused: sortedCounts(setup.treasury.refused) },
      },
      acknowledged: sortedCounts(acknowledged),
      withdrawn: { proposals: withdrawals.proposals, refused: sortedCounts(withdrawals.refused) },
      acknowledgedLegal: { records: legal.records, byCode: sortedCounts(legal.byCode) },
      filled: {
        documentDate: invoices.filter((record) => record.assumptions.includes('documentDate=DATA'))
          .length,
        partnerCountry: countryFilled.partners.size,
        addressCountry: countryFilled.addresses,
        accountOpeningZero: context.accountOpenings?.filled ?? 0,
        filedPartnerZero: openingCounts.partnersUnstated,
      },
      sourceFindings: sortedCounts(sourceFindings),
    },
  };
}

/** A direction's 0% category as the summary states it: no account. */
const zeroRateSummary = (choice: MonthAssumptions['zeroRate']['purchase']) =>
  choice === undefined ? 'unstated' : typeof choice === 'string' ? choice : 'byAccount';

/** Counts of states, codes, directions and comparisons: no amount, name or account. */
function tally(
  records: { state: MonthState; codes: Code[]; comparison: Comparison; by: string }[],
): Tally {
  const result: Tally = {
    total: records.length,
    byState: {},
    byCode: {},
    byDirection: {},
    comparison: { byClass: {}, byCause: {}, notComparable: {} },
  };
  for (const record of records) {
    count(result.byState, record.state);
    for (const code of record.codes) count(result.byCode, code);
    const direction = (result.byDirection[record.by] ??= { total: 0, byState: {} });
    direction.total++;
    count(direction.byState, record.state);
    count(result.comparison.byClass, record.comparison.class);
    if (record.comparison.class === 'different')
      for (const cause of record.comparison.causes as ComparisonCause[])
        count(result.comparison.byCause, cause);
    if (record.comparison.class === 'not-comparable')
      count(result.comparison.notComparable, record.comparison.reason);
  }
  return {
    total: result.total,
    byState: sortedCounts(result.byState),
    byCode: sortedCounts(result.byCode),
    byDirection: Object.fromEntries(
      Object.entries(result.byDirection)
        .sort(([a], [b]) => comparePaths(a, b))
        .map(([key, value]) => [key, { total: value.total, byState: sortedCounts(value.byState) }]),
    ),
    comparison: {
      byClass: sortedCounts(result.comparison.byClass),
      byCause: sortedCounts(result.comparison.byCause),
      notComparable: sortedCounts(result.comparison.notComparable),
    },
  };
}
