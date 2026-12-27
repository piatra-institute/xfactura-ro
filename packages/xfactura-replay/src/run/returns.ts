import type { Party } from 'xfactura-core/einvoice';
import { divRound } from 'xfactura-core/money';
import { d300Rows } from 'xfactura-core/ro/declarations/d300';
import { counties } from 'xfactura-core/ro/geo';
import { readDeclaration } from 'xfactura-core/ro/declarations/read';
import {
  s1005F10Rows,
  s1005F20Rows,
  s1005F30Rows,
  s1005F40Rows,
} from 'xfactura-core/ro/annual/s1005';
import { s1005Formulas } from 'xfactura-core/ro/annual/s1005-accounts';
import type { D406FiledParty } from 'xfactura-core/ro/saft/read';
import { d406CodeReadings } from 'xfactura-core/ro/saft/tax-code-readings';
import { d406TradeCodes } from 'xfactura-core/ro/saft/tax-codes';
import { isImportPaidCode } from 'xfactura-core/ro/trade';
import { wireError } from '../../../xfactura-api/source/engine/kernel/errors';
import type { Cause } from '../compare/causes';
import { decimal, subtract } from '../compare/decimal';
import {
  classes,
  difference,
  kinds,
  order,
  syntheticAccount,
  type Difference,
  type DifferenceClass,
  type Observation,
} from '../compare/differences';
import {
  catalogueFor,
  compareReturns,
  differenceClasses,
  ReturnComparisonError,
  type ReturnDifference,
} from '../compare/returns';
import {
  replayCompany,
  type RefusedTransaction,
  type ReplayedTransaction,
  type ReplayInput,
  type ReplayPeriod,
  type ReplaySession,
} from './driver';
import { toBani } from './amounts';
import { blockRole } from './taxes';
import {
  attributeRow,
  computedCauses,
  deductedBeyondRows,
  deferredOpen,
  blockedBy,
  deferredTotals,
  saftCodeMove,
  saftCodeRowPairs,
  taxEntryReader,
  type RowParts,
  type SaftCodeMove,
  type RowAttribution,
  type RowClass,
  type RowTransactions,
} from './d300-attribution';
import { d300ComputedElements, d300InputElements, rowRate } from './d300-rows';
import { deferredCauses, type DeferredCause } from './deferred';
import {
  deriveFacts,
  factAt,
  factStatements,
  partnerOf,
  sellerOf,
  type DerivedFact,
  type FactAxis,
  type FactConflict,
} from './facts';
import {
  d300OptionsOf,
  d394OptionsOf,
  d406OptionsOf,
  monthEnd,
  periodMonths,
  returnForms,
  rootAttribute,
  s1005OptionsOf,
  selectReturns,
  storePeriod,
  type FiledReturn,
  type ReturnForm,
} from './filed-returns';

/** Why a return was not compared. */
export const blockedReasons = [
  /** The engine has no ANAF layout verified for the period (its FORMAT_GAP): unsupported. */
  'FORMAT_GAP',
  /** The period holds the lab's opening, whose VAT balances the journal carried as CARRIED. */
  'LAB_OPENING',
  /** A profile fact the return needs is stated by no filed file; the engine's gap stopped it. */
  'FACT_MISSING',
  /** Income or expense accounts keep a balance at the year's end: the replayed books hold no
   * closing of them, which the statement needs (the accounts are listed). */
  'YEAR_NOT_CLOSED',
  /** The accounts are closed, but 121 is not the result of the year's turnover, read as before
   * its closings: the accountant's own entries closed them in a way that reading does not know,
   * or 121 also holds another year's result. */
  'CLOSING_JOURNAL',
  /** The engine's own problems with the replayed books: an engine finding. */
  'ENGINE_PROBLEMS',
  /** With a SAGA dump, the engine's only problem is deferred VAT the journal replay could not
   * link to its invoice (D300_DEFERRED), each transaction under a cause the result counts. */
  'DEFERRED_INVOICE',
  /** The comparator refused the pair (form, version or period differ). */
  'COMPARISON_REFUSED',
  /** Re-filings of the period differ and none is the one rectifying return. */
  'FILED_REFILINGS_AMBIGUOUS',
  /** A half-yearly or annual VAT return, a period the engine does not prepare. */
  'FILED_PERIOD_KIND',
] as const;
export type BlockedReason = (typeof blockedReasons)[number];

const causeOfBlock: Partial<
  Record<BlockedReason, { class: Exclude<DifferenceClass, 'unclassified'> }>
> = {
  FORMAT_GAP: { class: 'unsupported' },
  LAB_OPENING: { class: 'unsupported' },
  FACT_MISSING: { class: 'missing-evidence' },
  COMPARISON_REFUSED: { class: 'comparator' },
  FILED_REFILINGS_AMBIGUOUS: { class: 'missing-evidence' },
  FILED_PERIOD_KIND: { class: 'unsupported' },
};

/**
 * The engine's problems that ask for a fact no filed file states, by the question a person
 * answers: F30's chapters and the rows of accounts the form spreads over several rows, the part
 * of F40's reductions that is scrapping, partners' addresses and identities, the bank accounts'
 * ledger accounts, D406's contact and standard accounts, D394's natures and series, the refund
 * choice, and the profile facts the engine's own checks name.
 */
const engineQuestions: Readonly<Record<string, string>> = {
  F30_CHAPTER: 'annual.informative',
  S1005_SPLIT: 'annual.rows',
  S1005_F40_SCRAPPED: 'annual.scrapped',
  S1005_PREVIOUS: 'annual.previous',
  ACTIVITY_UNKNOWN: 'activity.none',
  D406_PARTY_ADDRESS: 'party.details',
  D406_PARTY_CODE: 'party.identity',
  D406_BANK: 'treasury.accounts',
  D406_CONTACT: 'd406.contact',
  D406_ACCOUNT_CHOICE: 'd406.standardAccounts',
  D406_ACCOUNT_ID: 'd406.accountIds',
  D406_VAT_REGIME: 'vat.status',
  D394_NATURE: 'd394.natures',
  D394_SERIES: 'd394.series',
  D394_REFUND: 'd394.refund',
  D394_ADDRESS: 'party.details',
  D394_CNP: 'party.identity',
  VAT_REFUND_CHOICE: 'vat.refund',
  VAT_CARRIED_FACILITY: 'vat.carried',
  VAT_CARRIED_CONFIRMATION: 'vat.carried',
  VAT_FILED_CARRIED: 'vat.filedCarried',
  VAT_LEFT_OUT_PAID: 'vat.leftOutPaid',
  NOT_VAT_PAYER: 'vat.status',
  VAT_PERIOD: 'vat.period',
  SELLER_DETAILS: 'seller.details',
};
const questionOf = (code: string) =>
  engineQuestions[code] ??
  (code.startsWith('VALIDATION:options.')
    ? `option:${code.slice('VALIDATION:options.'.length)}`
    : undefined);

/** The profile axes each return reads without a default of the engine's own. */
function requiredAxes(form: ReturnForm, facts: readonly DerivedFact[], end: string): FactAxis[] {
  if (form === 'D300' || form === 'D394') return ['vat.status'];
  if (form === 'D406')
    return factAt(facts, 'vat.status', end) === 'non_vat'
      ? ['vat.status']
      : ['vat.status', 'vat.period'];
  return [];
}

export type ReturnReplayInput = Omit<ReplayInput, 'after'> & {
  /** Every filed D300, D394 and S1005 of the company, as `readFiledReturns` reads them. */
  returns: readonly FiledReturn[];
  /** The forms to rebuild; all four when absent. */
  forms?: readonly ReturnForm[];
  /** Which of ANAF's kits the engine was opened with, for the summary. */
  validators?: { general: boolean; saft: boolean };
};

type Engineered = { form: ReturnForm; period: string; xml: string };
type Question = { axis: string; form: ReturnForm; period: string; reason: string };
/** A return the run prepares, or the reason it prepares none. */
type Planned = {
  form: ReturnForm;
  period: string;
  months: { from: string; to: string };
  collapsed: string[];
} & (
  | { filed: FiledReturn }
  | { d406: ReplayPeriod }
  | { blocked: 'FILED_REFILINGS_AMBIGUOUS' | 'FILED_PERIOD_KIND' }
);
type ReturnResult = {
  form: ReturnForm;
  period: string;
  status: 'compared' | 'blocked';
  blocked?: { reason: BlockedReason; codes: string[] };
  /** The income and expense synthetics still holding a balance, for a year not closed. */
  yearEnd?: { unclosed: string[] };
  /** Transactions of the return's months the journal replay refused. */
  refusedTransactions?: number;
  /** The months hold the lab's opening, whose VAT balances the journal carried as CARRIED. */
  labOpening?: true;
  /** For a D300 blocked by deferred VAT without its invoice: the transactions, by cause. */
  deferred?: Record<string, number>;
  /** For a D300 blocked on D300_DEDUCTED: the entries whose deduction R27 does not hold. */
  deducted?: ReturnType<typeof deductedBeyondRows>;
  /** With a SAGA dump, a compared D300's row differences put down to their transactions. */
  rows?: Record<string, RowAttribution>;
  /** With a SAGA dump, a compared D300 whose rows 5 and 7 (and their 5.1, 7.1, 20, 20.1, 22 and
   * 22.1) differ, by `saftCodeMove`: how many transactions' D406 reports a share in row 5 or 7
   * (`transactions`); how many of them the filing moved (`moved`: one transaction or a pair, only
   * when no other of that size fits); how many single transactions or pairs fit when more than
   * one of the size that decides does (`fitting`); whether rows 5 and 7 added together, and 20
   * and 22, are the same on both sides (`combined`); the filing's own split, with no single
   * transaction or pair fitting, as the smallest size of set that fits and how many such sets do
   * (`split`), or `capped` when its search stopped undecided; and the cause the rows take, when
   * the rule holds (`exact`). The TransactionIDs in the manifest. */
  saftCodeRows?: {
    exact: boolean;
    cause?: SaftCodeCause;
    transactions: number;
    moved?: number;
    fitting?: number;
    combined: boolean;
    split?: { size: number; fitting: number };
    capped?: true;
    placed?: false;
  };
  /** With a SAGA dump, a compared D300 whose rows A or B differ without a cause: the invoices
   * still deferred at the period's end on each side (`deferredOpen`), and how many of the
   * opening's carried invoices stay unpaid then. */
  deferredOpen?: Partial<
    Record<'sale' | 'purchase', ReturnType<typeof deferredOpen>['counts'] & { carriedOpen: number }>
  >;
  /** With a SAGA dump, why each text difference stays without a cause, by attribute. */
  textUnattributed?: Record<string, string>;
  validation?: 'passed' | 'failed' | 'absent';
  validationCounts?: { errors: number; warnings: number; rules: Record<string, number> };
  /** A failed validation whose messages the replay cannot read whole: the engine kept only the
   * first 8,000 characters, or they are not DUKIntegrator's blocks and nothing else. */
  validationFailure?: 'VALIDATION_DETAIL_TRUNCATED' | 'VALIDATION_LINE_UNREAD';
  differences?: {
    total: number;
    byClass: Record<string, number>;
    bySection: Record<string, number>;
    explainedByRefusal: number;
    /** With a SAGA dump: the differences of rows A to B1 the opening's carried 4428 explains. */
    attributed?: Record<string, number>;
    unexplained: number;
  };
};

/** The informative rows of deferred VAT, which the opening's 4428 carried as CARRIED leaves
 * without the invoices it holds: rows A the sales', rows B the purchases'. */
const deferredElements = new Map<string, 'sale' | 'purchase'>([
  ['valoare_a', 'sale'],
  ['tva_a', 'sale'],
  ['valoare_a1', 'sale'],
  ['tva_a1', 'sale'],
  ['valoare_b', 'purchase'],
  ['tva_b', 'purchase'],
  ['valoare_b1', 'purchase'],
  ['tva_b1', 'purchase'],
]);

/**
 * Where the engine's D300 header takes a field from: the filed return's own options, which the
 * engine keeps trimmed (`d300OptionsOf`), or the company recorded from the D406 header
 * (`sellerOf`), against SAGA's own company record in the filed return.
 */
const d300HeaderSources = new Map<string, 'FILED_RETURN' | 'D406_HEADER'>([
  ...[
    'nume_declar',
    'prenume_declar',
    'functie_declar',
    'caen',
    'banca',
    'cont',
    'telefon',
    'mail',
  ].map((name) => [name, 'FILED_RETURN'] as const),
  ['den', 'D406_HEADER'],
  ['adresa', 'D406_HEADER'],
]);
/** The D394 header fields the engine takes from the filed return's options (`d394OptionsOf`),
 * trimmed: the contact, the representative and the preparer. */
const d394HeaderSources = new Map<string, 'FILED_RETURN' | 'D406_HEADER'>(
  [
    'caen',
    'telefon',
    'mail',
    'cifR',
    'denR',
    'functie_reprez',
    'adresaR',
    'cif_intocmit',
    'den_intocmit',
    'calitate_intocmit',
    'functie_intocmit',
  ].map((name) => [name, 'FILED_RETURN'] as const),
);
const headerSources: Partial<
  Record<ReturnForm, ReadonlyMap<string, 'FILED_RETURN' | 'D406_HEADER'>>
> = { D300: d300HeaderSources, D394: d394HeaderSources };
/** Where the engine takes a return's header field from, for a root attribute's path. */
export const headerSourceOf = (form: ReturnForm, path: string) => {
  const attribute = /^[^/[]+\/@([^/]+)$/.exec(path)?.[1];
  return attribute === undefined ? undefined : headerSources[form]?.get(attribute);
};

/**
 * How two texts differ, without either value: only in spaces inside (`INNER_SPACE`), in letter
 * case, in diacritics, in punctuation (letters and digits alike), or otherwise (`OTHER`); each
 * shape allows the ones before it.
 */
export function textShape(engine: string, filed: string): string {
  const shapes: [string, (text: string) => string][] = [
    ['INNER_SPACE', (text) => text.replace(/\s+/g, ' ').trim()],
    ['CASE', (text) => text.replace(/\s+/g, ' ').trim().toLowerCase()],
    [
      'DIACRITICS',
      (text) =>
        text.replace(/\s+/g, ' ').trim().toLowerCase().normalize('NFD').replace(/\p{M}/gu, ''),
    ],
    [
      'PUNCTUATION',
      (text) =>
        text
          .toLowerCase()
          .normalize('NFD')
          .replace(/[^\p{L}\p{N}]/gu, ''),
    ],
  ];
  return shapes.find(([, normal]) => normal(engine) === normal(filed))?.[0] ?? 'OTHER';
}

/** A return field in whole units: zero when absent, null for a text. */
const wholeValue = (side: ReturnDifference['engine'] | undefined) =>
  side === null || side === undefined
    ? 0n
    : typeof side === 'string' && /^-?\d+$/.test(side.trim())
      ? BigInt(side.trim())
      : null;
/** A compared amount's difference in whole units, engine minus filed; null for a text. */
const wholeDelta = (found: ReturnDifference) => {
  const engine = wholeValue(found.engine);
  const filed = wholeValue(found.filed);
  return engine === null || filed === null ? null : engine - filed;
};
/**
 * The deferred transactions behind a D300's problem codes, of those the journal counted under a
 * deferred cause: D300_DEFERRED those whose deferral is still open by the return's last month,
 * D300_DEDUCTED those whose release deducts in its months.
 */
export function deferredEffects<T extends { effect: 'deferred' | 'deducted'; month: string }>(
  unattributed: readonly T[],
  months: { from: string; to: string },
) {
  return {
    D300_DEFERRED: unattributed.filter(
      (entry) => entry.effect === 'deferred' && entry.month <= months.to,
    ),
    D300_DEDUCTED: unattributed.filter(
      (entry) =>
        entry.effect === 'deducted' && entry.month >= months.from && entry.month <= months.to,
    ),
  };
}

/**
 * The cause of a difference on rows A to B1, from the engine's deferred amount on the row in
 * bani (`held`), what the opening's carried invoices still defer in its window (`carried`) and
 * what the releases left unlinked take (`left`), each null when unknown: none unless the engine's
 * value is its held amount rounded; `OPENING_DEFERRED_CARRIED` when only carried invoices are in
 * the window and the held amount with theirs gives the filed value; `RELEASE_UNLINKED:<cause>`
 * when only unlinked releases of one cause are, and the held amount less theirs gives it.
 */
export function deferredRowCause(
  held: bigint,
  carried: bigint | null,
  left: { total: bigint | null; causes: ReadonlySet<DeferredCause> },
  values: { engine: bigint; filed: bigint },
): { class: Exclude<DifferenceClass, 'unclassified'>; reason: string } | undefined {
  if (lei(held) !== values.engine || carried === null || left.total === null) return undefined;
  if (carried !== 0n && left.total === 0n && lei(held + carried) === values.filed)
    return { class: deferredCauses.OPENING_DEFERRED_CARRIED, reason: 'OPENING_DEFERRED_CARRIED' };
  if (
    left.total !== 0n &&
    carried === 0n &&
    left.causes.size === 1 &&
    lei(held - left.total) === values.filed
  ) {
    const cause = [...left.causes][0]!;
    return { class: deferredCauses[cause], reason: `RELEASE_UNLINKED:${cause}` };
  }
  return undefined;
}

/**
 * Whether the bases of the VAT markers without a base reporting in a base column explain its
 * difference: every base is known, the row's attribution (`attributeRow`) is exact on the
 * engine's side with no transaction whose base D406 states differing, and the engine's amount
 * with the bases, rounded as the return is, gives the filed value.
 */
export function markerBasesExplain(
  row: ReturnType<typeof attributeRow>,
  bases: readonly (string | null)[],
  filed: bigint,
): boolean {
  const known = bases.map((base) => toBani(base));
  if (!known.length || known.some((base) => base === null)) return false;
  if (!row || !row.attribution.exact.engine || row.totals.differing) return false;
  return lei(row.totals.engine + known.reduce((sum: bigint, base) => sum + base!, 0n)) === filed;
}

/**
 * A rate row as a filing may round it when it holds releases of VAT on collection: the other
 * shares, imports included, with `extra` (what refused tax lines add, `taxLineNotes`), rounded
 * on their own, and the releases' shares (VAT from their 4428 lines, base the engine's) rounded
 * on theirs, the two added; with no release, the other shares rounded once. Null when the row's
 * shares are not all known and the same on both sides (`RowParts`).
 */
export function splitRounding(parts: RowParts, extra = 0n): bigint | null {
  if (!parts.known) return null;
  return parts.releases ? lei(parts.other + extra) + lei(parts.released) : lei(parts.other + extra);
}

/**
 * Whether the filing rounded a rate row holding releases of VAT on collection in two parts
 * (`ROUNDING_SPLIT:CASH_VAT`): rounded once, the row misses the filed value; the releases and
 * the other shares rounded each on their own (`splitRounding`) give it.
 */
export function roundingSplitExplains(parts: RowParts, filed: bigint): boolean {
  return (
    parts.known &&
    parts.releases > 0 &&
    lei(parts.other + parts.released) !== filed &&
    splitRounding(parts) === filed
  );
}

/**
 * A rate row as a filing may round it from its shares (`RowParts`), with `extra` added to the
 * other shares: rounded once (`single`), and, when it holds releases of VAT on collection, the
 * other shares and the releases' each rounded and then added (`split`, null without a release).
 */
export function roundings(parts: RowParts, extra = 0n): { single: bigint; split: bigint | null } {
  return {
    single: lei(parts.other + extra + parts.released),
    split: parts.releases ? lei(parts.other + extra) + lei(parts.released) : null,
  };
}

/**
 * Whether the refused transactions on a rate row explain its filed value, the row rebuilt as
 * the filing has it: the posted shares and the refused transactions' stated shares (in
 * `parts.other`), with the refused notes of 4426 against 462 with no VAT code (`notes`, their
 * VAT in bani; the base column takes VAT × 100 / `rate`, to the ban) and, in the base column, the
 * bases of the row's markers without a base, rounded once or, when `split` allows it, in two
 * parts. Every share but the refused ones must be known and the same on both sides
 * (`knownButRefused`), and the refused shares and notes must be needed: without them neither
 * rounding gives the filed value. Which rounding gave it, or null.
 */
export function rebuiltRow(input: {
  parts: RowParts;
  column: number | undefined;
  rate: bigint | null;
  notes: bigint | null;
  markerBases: readonly (string | null)[];
  filed: bigint;
  split: boolean;
}): 'single' | 'split' | null {
  const { parts, column, rate, notes, filed } = input;
  if (!parts.knownButRefused || (notes === null && !parts.refused.subjects.length)) return null;
  const bases = column === 1 ? input.markerBases.map((base) => toBani(base)) : [];
  if (bases.some((base) => base === null)) return null;
  const markers = bases.reduce((sum: bigint, base) => sum + base!, 0n);
  let added = 0n;
  if (notes !== null) {
    if (column === 2) added = notes;
    else if (rate !== null && rate !== 0n) added = divRound(notes * 100n, rate, 'halfAwayFromZero');
    else return null;
  }
  const without = roundings(parts, markers - parts.refused.bani);
  if (without.single === filed || without.split === filed) return null;
  const rebuilt = roundings(parts, markers + added);
  if (rebuilt.single === filed) return 'single';
  return input.split && rebuilt.split === filed ? 'split' : null;
}

/** Whether a refused transaction is a note made only of 4426 and 462 lines, with no VAT code. */
export const taxLineNote = (refusal: RefusedTransaction) => {
  const accounts = synthetics(refusal.accounts);
  return (
    accounts.includes('4426') &&
    accounts.every((account) => account === '4426' || account === '462') &&
    !refusal.taxes.some((tax) => tax.type === '300' && tax.code !== '000000')
  );
};

/**
 * The refused notes of the months made only of 4426 and 462 lines with no VAT code, which the
 * journal could not explain (a customs agent's VAT, or its reversal), those of `subjects` when
 * given: their VAT, each 4426 line's amount (a credit's negative), in bani. Null when there is
 * none, or a line's account or amount is not known.
 */
export function taxLineNotes(
  replayed: readonly ReplayedTransaction[],
  months: { from: string; to: string },
  subjects?: ReadonlySet<string>,
): bigint | null {
  let vat = 0n;
  let notes = 0;
  for (const item of replayed) {
    if (item.outcome !== 'refused' || item.month < months.from || item.month > months.to) continue;
    if (subjects && !subjects.has(item.subject)) continue;
    const lines = item.transaction.lines;
    const accounts = lines.map((line) =>
      line.account === undefined ? undefined : item.accounts[line.account],
    );
    if (accounts.some((account) => account === undefined)) return null;
    if (
      !accounts.includes('4426') ||
      !accounts.every((account) => account === '4426' || account === '462') ||
      lines.some((line) =>
        (line.tax ?? []).some((tax) => tax.type === '300' && tax.code && tax.code !== '000000'),
      )
    )
      continue;
    for (const [index, line] of lines.entries()) {
      if (accounts[index] !== '4426') continue;
      const amount = toBani(line.amount?.amount);
      if (amount === null) return null;
      vat += line.side === 'credit' ? -amount : amount;
    }
    notes++;
  }
  return notes ? vat : null;
}

/**
 * Row 30 of the 2025 layout (29 from 2026; R26_1) as the filing's software adds it up from the
 * D406 alone, in bani: the amounts of the lines a 308302 marker sits on, off accounts 26x (a
 * credit line's negative), and the debit lines on classes 2, 3 and 6 of the transactions that
 * credit 401, 404 or 408 and carry no VAT code but 000000 (purchases left without a code; a
 * 000000 line in a transaction with another VAT code does not count). Every filed transaction of
 * the months counts, posted, kept as a memo or refused (the D406 states their lines, and the
 * engine holds no share of row 30 from a marker or a line without a code), each line's account
 * by the account mapping (`accounts`); `refused` gives the store subjects of the refused
 * transactions with such a line. Null when a line's account is not mapped or an amount it counts
 * is not stated.
 */
export function uncodedPurchaseRow(
  replayed: readonly ReplayedTransaction[],
  months: { from: string; to: string },
): { bani: bigint; refused: string[] } | null {
  let total = 0n;
  const refused: string[] = [];
  for (const item of replayed) {
    if (item.month < months.from || item.month > months.to) continue;
    const lines = item.transaction.lines;
    const synthetic = lines.map((line) =>
      line.account === undefined ? undefined : item.accounts[line.account],
    );
    if (synthetic.some((account) => account === undefined)) return null;
    const vatCodes = lines.flatMap((line) =>
      (line.tax ?? []).flatMap((tax) =>
        tax.type === '300' && tax.code && tax.code !== '000000' ? [tax.code] : [],
      ),
    );
    const uncoded =
      !vatCodes.length &&
      lines.some(
        (line, index) =>
          line.side === 'credit' && ['401', '404', '408'].includes(synthetic[index]!),
      );
    let counted = false;
    for (const [index, line] of lines.entries()) {
      const account = synthetic[index]!;
      const marked =
        !account.startsWith('26') &&
        (line.tax ?? []).some(
          (tax) => tax.type === '300' && tax.code === '308302' && blockRole(tax) === 'marker',
        );
      const purchased = uncoded && line.side === 'debit' && /^[236]/.test(account);
      if (!marked && !purchased) continue;
      const amount = toBani(line.amount?.amount);
      if (amount === null) return null;
      total += line.side === 'credit' ? -amount : amount;
      counted = true;
    }
    if (counted && item.outcome === 'refused') refused.push(item.subject);
  }
  return { bani: total, refused: refused.sort(order) };
}

/** The causes of rows 5 and 7: the filing moved the transactions named to the other row than
 * their SAF-T code places them on, or split the rows otherwise, by a set of moves no single
 * transaction or pair makes up. */
type SaftCodeCause = 'FILED_ROW_DIFFERS_FROM_SAFT_CODE' | 'FILED_ROWS_5_7_SPLIT';

/**
 * What the list entry and the private manifest say of rows 5 and 7 read together, and the cause
 * they take. `FILED_ROW_DIFFERS_FROM_SAFT_CODE` when `saftCodeMove` named one transaction or a
 * pair, the only one of its size that fits; `FILED_ROWS_5_7_SPLIT` when no single transaction or
 * pair fits but the rows added together are the same on both sides and a larger set of moves
 * gives every filed value, none named; no cause otherwise, nor when the engine does not hold the
 * transactions as their D406 states them (`placed: false`, the difference possibly the engine's).
 * When several single transactions or pairs fit, the entry counts them (`fitting`) and neither
 * side names any.
 */
export function saftCodeRowsOf(move: SaftCodeMove): {
  entry: NonNullable<ReturnResult['saftCodeRows']>;
  manifest: { transactions: string[]; moved?: string[] };
  cause?: SaftCodeCause;
} {
  const cause: SaftCodeCause | undefined =
    move.placed === false
      ? undefined
      : move.moved
        ? 'FILED_ROW_DIFFERS_FROM_SAFT_CODE'
        : !move.fitting && move.combined && move.split
          ? 'FILED_ROWS_5_7_SPLIT'
          : undefined;
  return {
    entry: {
      exact: cause !== undefined,
      ...(cause ? { cause } : {}),
      transactions: move.candidates.length,
      ...(move.moved ? { moved: move.moved.length } : {}),
      ...(move.fitting > 1 ? { fitting: move.fitting } : {}),
      combined: move.combined,
      ...(move.split ? { split: move.split } : {}),
      ...(move.capped ? { capped: true as const } : {}),
      ...(move.placed === false ? { placed: false as const } : {}),
    },
    manifest: {
      transactions: move.candidates,
      ...(move.moved ? { moved: move.moved } : {}),
    },
    ...(cause ? { cause } : {}),
  };
}

/** The class of a row difference by the class of the transactions behind it; a transaction the
 * replay left unlinked gives the row none. */
const rowClasses: Record<
  Exclude<RowClass, 'unlinked'>,
  Exclude<DifferenceClass, 'unclassified'>
> = {
  refused: 'unsupported',
  memo: 'accountant-choice',
  fx: 'source-inconsistency',
  otherRow: 'legal-reading',
  engine: 'engine-defect',
};

/**
 * The cause of a row difference whose transactions add up to both sides' values: `ROW:<classes>`,
 * of class `engine-defect` when one is `engine`, else of the first class. None when a side is not
 * exact, no transaction differs, or one is a transaction the replay left unlinked.
 */
export function rowCause(
  attribution: RowAttribution,
): { class: Exclude<DifferenceClass, 'unclassified'>; reason: string } | undefined {
  const classes = Object.keys(attribution.transactions) as RowClass[];
  if (!attribution.exact.engine || !attribution.exact.filed || !classes.length) return undefined;
  if (classes.includes('unlinked')) return undefined;
  const own = classes as Exclude<RowClass, 'unlinked'>[];
  // The classes are in `order`: `engine` sorts first when present.
  return { class: rowClasses[own[0]!], reason: `ROW:${own.join('+')}` };
}

/** The informative rows of the last 6 months (2 quarters): A1 and B1. */
const windowedElements = new Set(['valoare_a1', 'tva_a1', 'valoare_b1', 'tva_b1']);
/** The first day of the window A1 and B1 cover, as the engine's deferredRows computes it: 5
 * months (2 quarters less one month) before the period's first month. */
const windowStart = (period: string, firstMonth: string) => {
  const back =
    Number(firstMonth.slice(0, 4)) * 12 +
    Number(firstMonth.slice(5, 7)) -
    1 -
    (period.includes('Q') ? 3 : 5);
  return `${Math.floor(back / 12)}-${String((back % 12) + 1).padStart(2, '0')}-01`;
};

const count = (map: Record<string, number>, key: string, by = 1) => {
  map[key] = (map[key] ?? 0) + by;
};
const sorted = <T>(record: Record<string, T>): Record<string, T> =>
  Object.fromEntries(Object.entries(record).sort(([a], [b]) => order(a, b)));
const synthetics = (accounts: Iterable<string>) =>
  [...new Set([...accounts].flatMap((account) => syntheticAccount(account) ?? []))].sort(order);

/** The VAT accounts a refused transaction may have touched without naming a code. */
const vatAccounts = new Set(['4423', '4424', '4426', '4427', '4428']);
const touchesVat = (refusal: RefusedTransaction) =>
  refusal.taxes.some((tax) => tax.type === '300') ||
  refusal.accounts.some((account) => vatAccounts.has(syntheticAccount(account) ?? ''));

/** The D300 rows an import whose VAT was paid at customs goes to, by its codes' readings
 * (IMP-<rate>: 24, 25, 24.1, 25.1 and 26). */
const importRows: ReadonlySet<string> = new Set(
  d406TradeCodes
    .filter((row) => isImportPaidCode(row.code))
    .flatMap((row) => row.d300.split('/').map((part) => part.trim())),
);

/** D300 elements by name: their printed row and column, and whether the writer computes them. */
const d300Elements = new Map<string, { row?: string; column?: number; computed: boolean }>(
  d300Rows.map((row) => [
    row.element,
    { row: row.row, column: row.column, computed: row.computed },
  ]),
);
/** Rows 5 and 7 by column and subset, and the rows 20 and 22 that repeat them: intra-Community
 * goods (3002xx) and services (3007xx) the buyer self-assesses. */
const saftCodeElements: ReadonlySet<string> = new Set(
  saftCodeRowPairs.flatMap((pair) => [pair.five, pair.seven, ...pair.mirrors]),
);
/** Lei from bani, rounded as the return rounds a row. */
const lei = (bani: bigint) => divRound(bani, 100n, 'halfAwayFromZero');
/** Whether a code's readings report in a D300 row. */
const quotesRow = (code: string, row: string) =>
  d406CodeReadings(code).some(
    (reading) =>
      'd300' in reading &&
      reading.d300
        .split('/')
        .map((part) => part.trim())
        .includes(row),
  );
/** The company's name and address as the engine writes them in the D300 header from the
 * identification recorded from the D406 header. */
const headerTexts = (seller: Party) => {
  const { address } = seller;
  return new Map([
    ['den', seller.name],
    [
      'adresa',
      [
        ...address.lines,
        address.city,
        address.subdivision ? (counties[address.subdivision] ?? address.subdivision) : undefined,
      ]
        .filter(Boolean)
        .join(', '),
    ],
  ]);
};
/** The words of a text, without case, diacritics or punctuation, in order of their spelling:
 * two texts with the same words differ only in how they are written and ordered. */
const wordsOf = (text: string) =>
  text
    .toLowerCase()
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)
    .sort()
    .join(' ');
/**
 * What an invoice the opening carried as a balance still defers at a day's end, in bani: its VAT
 * by SAGA's lines less the TVAINC of its settlements dated by then, and its base less the share
 * of it those settlements release: none or all of it when they release none or all of the VAT,
 * otherwise, for an invoice whose lines with VAT state one rate, the base pro rata to the VAT
 * released, rounded as the engine's release rounds its share (cumulatively). A settlement's
 * TVAINC does not say which of an invoice's rates it releases, so an invoice of several rates,
 * partly released, defers a base the dump does not state: `base` is null, and gives no cause.
 * Null when the dump does not state the VAT, or contradicts itself: an invoice paid by then whose
 * settlements leave VAT deferred.
 */
export const stillDeferred = (
  invoice: NonNullable<NonNullable<ReplaySession['deferred']>['carried']>['invoices'][number],
  end: string,
): { vat: bigint; base: bigint | null } | null => {
  const base = toBani(invoice.base);
  const vat = toBani(invoice.vat);
  if (base === null || vat === null || vat === 0n) return null;
  let released = 0n;
  for (const release of invoice.releases) {
    if (release.date === null) return null;
    if (release.date > end) continue;
    const value = toBani(release.vat);
    if (value === null) return null;
    released += value;
  }
  if (released > vat) return null;
  if (invoice.paidOn !== null && invoice.paidOn <= end && released !== vat) return null;
  return {
    vat: vat - released,
    base:
      released === 0n
        ? base
        : released === vat
          ? 0n
          : invoice.oneRate
            ? base - divRound(base * released, vat, 'halfAwayFromZero')
            : null,
  };
};
/**
 * What the opening's carried invoices of a direction still defer at a day's end, in bani, in
 * one column of a row and in its window (`inWindow`, by the invoice's tax point), by
 * `stillDeferred`; null when the dump does not state one of them.
 */
export const carriedLeft = (
  invoices: readonly Parameters<typeof stillDeferred>[0][],
  direction: string,
  end: string,
  column: 'vat' | 'base',
  inWindow: (taxPoint: string | null) => boolean,
): bigint | null => {
  let total = 0n;
  for (const invoice of invoices) {
    if (invoice.direction !== direction || !inWindow(invoice.taxPoint)) continue;
    const left = stillDeferred(invoice, end);
    const amount = left && left[column];
    if (amount === null) return null;
    total += amount;
  }
  return total;
};
/** S1005 cells by field name: their form and row. */
const s1005Cells = new Map<string, { form: string; row: string }>(
  Object.entries({
    F10: s1005F10Rows,
    F20: s1005F20Rows,
    F30: s1005F30Rows,
    F40: s1005F40Rows,
  }).flatMap(([form, rows]) =>
    rows.flatMap((spec) =>
      spec.columns.map(
        (column) => [`${form}_${spec.code}${column}`, { form, row: spec.row }] as const,
      ),
    ),
  ),
);
const formulas = new Map(
  s1005Formulas.map((formula) => [`${formula.form}.${formula.row}`, formula]),
);

/**
 * The refused transactions of the journal replay a return field depends on, by the tax codes or
 * accounts the field is computed from. D300 rows by the rows each refused VAT code's readings
 * quote (a code without a reading, or VAT lines without one, may touch any row), the writer's
 * totals and the header by every refused VAT transaction of the period; D394 by every refused VAT
 * transaction of the period; S1005 cells by the accounts of their row's formula, the balance sheet
 * by refusals up to the year's end, the rest of the statement by the year's.
 */
export function explainingRefusals(
  form: ReturnForm,
  period: string,
  field: string,
  refused: readonly RefusedTransaction[],
): RefusedTransaction[] {
  const months = periodMonths(period);
  const within = refused.filter((item) => item.month >= months.from && item.month <= months.to);
  const attribute = /\/@([^/]+)$/.exec(field)?.[1];
  if (form === 'D300' || form === 'D394') {
    const vat = within.filter(touchesVat);
    if (form === 'D394' || !attribute) return vat;
    const element = d300Elements.get(attribute);
    if (!element?.row || element.computed) return vat;
    return vat.filter((item) => {
      // A note of 4426 against 462 with no VAT code is a customs agent's VAT, or its reversal:
      // it reaches only the rows an import's VAT paid at customs goes to.
      if (taxLineNote(item)) return importRows.has(element.row!);
      const codes = item.taxes.filter((tax) => tax.type === '300');
      if (!codes.length) return true;
      return codes.some((tax) => {
        const readings = d406CodeReadings(tax.code);
        return (
          !readings.length ||
          readings.some(
            (reading) =>
              !('d300' in reading) ||
              reading.d300
                .split('/')
                .map((part) => part.trim())
                .includes(element.row!),
          )
        );
      });
    });
  }
  if (form === 'S1005') {
    const cell = attribute ? s1005Cells.get(attribute) : undefined;
    const pool = cell?.form === 'F10' ? refused.filter((item) => item.month <= months.to) : within;
    const formula = cell ? formulas.get(`${cell.form}.${cell.row}`) : undefined;
    if (!formula)
      return pool.filter((item) => item.accounts.some((account) => /^[1-7]/.test(account)));
    // An engine account reads under a term by its synthetic, or by an analytic that repeats the
    // synthetic's subdivision (605.6051 under 6051).
    return pool.filter((item) =>
      item.accounts.some((account) => {
        const [synthetic, ...rest] = account.split('.');
        return formula.terms.some(
          (term) =>
            synthetic!.startsWith(term.account) ||
            rest.some((part) => part.startsWith(synthetic!) && part.startsWith(term.account)),
        );
      }),
    );
  }
  return within;
}

/**
 * Rebuilds a company's filed returns from its replayed journal. The journal replay runs first,
 * with the register the engine uses in production; then, before the engine closes, the profile
 * facts the filed files state are recorded with those files as evidence, and each filed D300,
 * D394, D406 and S1005 of the replayed months is prepared by the engine for the same period, with
 * the options its filed return states, validated by ANAF's validator when installed, and compared
 * field by field with the filed one. Every difference, every return the engine could not prepare
 * and every validator refusal is reconciled in the replay's store, one scope per return.
 */
export async function replayReturns(input: ReturnReplayInput) {
  const forms = input.forms ?? returnForms;
  let outcome: Awaited<ReturnType<typeof prepareReturns>> | undefined;
  const journal = await replayCompany({
    ...input,
    after: async (session) => {
      outcome = await prepareReturns(input, forms, session);
    },
  });
  if (journal.status === 'blocked' || !outcome)
    return {
      status: 'blocked' as const,
      summary: { company: input.alias, status: 'blocked', journal: journal.summary },
      manifest: { journal: journal.manifest },
      prepared: [] as Engineered[],
    };
  const { summary, manifest, prepared } = outcome;
  const journalSummary = journal.summary as {
    periods: unknown;
    transactions: unknown;
    opening: unknown;
    differences: unknown;
    deferredVat?: unknown;
    labAssumptions: { profile?: { recorded: number; refused: Record<string, number> } };
  };
  return {
    status: 'completed' as const,
    summary: {
      company: input.alias,
      status: 'completed',
      journal: {
        periods: journalSummary.periods,
        opening: journalSummary.opening,
        transactions: journalSummary.transactions,
        differences: journalSummary.differences,
        ...(journalSummary.deferredVat ? { deferredVat: journalSummary.deferredVat } : {}),
        // The profile facts the lab stated, recorded before the journal.
        ...(journalSummary.labAssumptions.profile
          ? { labProfile: journalSummary.labAssumptions.profile }
          : {}),
      },
      ...summary,
    },
    manifest: { ...manifest, journal: journal.manifest },
    prepared,
  };
}

async function prepareReturns(
  input: ReturnReplayInput,
  forms: readonly ReturnForm[],
  session: ReplaySession,
) {
  const { invoke, periods } = session;
  const readEntries = taxEntryReader(session);
  const replayed = {
    from: periods[0]!.start.slice(0, 7),
    to: periods.at(-1)!.end.slice(0, 7),
  };
  const inReplay = input.returns.filter(
    (item) => item.months.from >= replayed.from && item.months.to <= replayed.to,
  );

  // The filed files as evidence: the D406 the journal recorded, and the other returns now.
  const evidence = new Map<string, string>();
  for (const period of periods)
    evidence.set(period.filing.sha256, session.evidence.get(period.period)!);
  for (const item of inReplay)
    if (!evidence.has(item.sha256)) {
      const recorded = await invoke<{ id: string }>('evidence.record', {
        filename: `${item.form}-${item.period ?? item.months.to}.xml`,
        mediaType: 'application/xml',
        base64: Buffer.from(item.xml).toString('base64'),
      });
      evidence.set(item.sha256, recorded.id);
    }

  // The profile facts the filed files state, each with the file as its evidence.
  const { facts: derived, conflicts } = deriveFacts(factStatements(periods, inReplay));
  const facts: DerivedFact[] = [];
  const refusedFacts: (DerivedFact & { code: string })[] = [];
  for (const fact of derived)
    try {
      await invoke('profile.record', {
        axis: fact.axis,
        value: fact.value,
        effectiveFrom: fact.effectiveFrom,
        evidenceId: evidence.get(fact.evidence.sha256)!,
      });
      facts.push(fact);
    } catch (error) {
      refusedFacts.push({ ...fact, code: wireError(error).error.code });
    }
  const cui = session.view.company.replace(/^RO/i, '');
  const seller = sellerOf(periods[0]!.filing.filed, cui);
  let sellerRecorded: 'recorded' | string = 'SELLER_NOT_STATED';
  if (seller)
    try {
      await invoke('sales.seller.record', { details: seller });
      sellerRecorded = 'recorded';
    } catch (error) {
      sellerRecorded = wireError(error).error.code;
    }

  // The partners' names and addresses, as the latest replayed D406 master files state them.
  const partners = { recorded: 0, notStated: 0, refused: {} as Record<string, number> };
  const latest = new Map<string, D406FiledParty>();
  for (const { filing } of periods)
    for (const [role, list] of [
      ['customer', filing.filed.masterFiles.customers],
      ['supplier', filing.filed.masterFiles.suppliers],
    ] as const)
      for (const record of list) {
        const key = record.id
          ? session.view.partyOf({ origin: 'd406', role, id: record.id })
          : undefined;
        if (key) latest.set(key, record);
      }
  for (const { key, party } of session.view.parties) {
    const partyId = session.partyIds.get(key);
    const record = latest.get(key);
    if (!partyId || !record) continue;
    const details = partnerOf(record, party);
    if (!details) {
      partners.notStated++;
      continue;
    }
    try {
      await invoke('parties.recordDetails', { partyId, details });
      partners.recorded++;
    } catch (error) {
      count(partners.refused, wireError(error).error.code);
    }
  }

  // The returns: the filed D300, D394 and S1005 of the replayed months, and every replayed D406.
  const declarationForms = forms.filter((form) => form !== 'D406');
  const { selected, outsideReplay } = selectReturns(input.returns, declarationForms, replayed);
  const planned: Planned[] = [...selected];
  if (forms.includes('D406'))
    for (const period of periods) {
      const months = { from: period.start.slice(0, 7), to: period.end.slice(0, 7) };
      const engine = d406Period(period.start, period.end);
      planned.push(
        engine
          ? { form: 'D406', period: engine, months, collapsed: [], d406: period }
          : {
              form: 'D406',
              period: period.period,
              months,
              collapsed: [],
              blocked: 'FILED_PERIOD_KIND',
            },
      );
    }
  const formOrder = (form: string) => returnForms.indexOf(form as ReturnForm);
  planned.sort((a, b) => order(a.months.to, b.months.to) || formOrder(a.form) - formOrder(b.form));

  const questions: Question[] = [];
  for (const conflict of conflicts) questions.push(...conflictQuestions(conflict, planned));
  if (sellerRecorded !== 'recorded')
    for (const item of planned)
      questions.push({
        axis: 'seller.details',
        form: item.form,
        period: item.period,
        reason: sellerRecorded,
      });

  const results: ReturnResult[] = [];
  const prepared: Engineered[] = [];
  const recorded: Record<string, unknown>[] = [];
  const reconciled: Difference[] = [];
  const causes: readonly Cause[] = input.causes ?? [];
  const openingMonth = session.opening.date.slice(0, 7);
  // The filing's rounding of a row holding releases of VAT on collection, read across the run:
  // a filed D300 whose shares of the row are known and the same on both sides, where rounding
  // them once and in two parts give different values and the filing has the first, rounds the
  // row once, and no month's difference is put down to a two-part rounding of it.
  const roundedOnce = new Map<string, boolean>();
  const filedRoundsOnce = (element: string, entries: Parameters<typeof attributeRow>[4]) => {
    const known = roundedOnce.get(element);
    if (known !== undefined) return known;
    const unlinked = new Set(session.deferred?.unlinked ?? []);
    const once = planned.some((other) => {
      if (other.form !== 'D300' || !('filed' in other)) return false;
      const filed = wholeValue(rootAttribute(other.filed.declaration, element)) ?? 0n;
      const row = attributeRow(
        element,
        other.period,
        other.months,
        { engine: filed, filed },
        entries,
        session.replayed,
        unlinked,
      );
      if (!row || !row.parts.alike || !row.parts.releases) return false;
      const { single, split } = roundings(row.parts);
      return single !== split && filed === single;
    });
    roundedOnce.set(element, once);
    return once;
  };
  for (const item of planned) {
    const scope = `returns:${item.form}:${item.period}`;
    const subject = `return:${item.form}`;
    const period = storePeriod(item.months);
    const blockedDifference = (
      reason: BlockedReason,
      codes: string[],
      detail: unknown,
      own?: { class: Exclude<DifferenceClass, 'unclassified'>; reason: string },
    ) => {
      const known = causeOfBlock[reason];
      const cause = own ?? (known ? { class: known.class, reason } : undefined);
      return withContext(
        difference({
          kind: 'return-blocked',
          period,
          locator: { subject },
          source: null,
          engine: json({ reason, codes, detail }),
        }),
        cause ? { cause } : {},
      );
    };
    // The journal's refusals of the return's months, and whether they hold the lab's opening.
    const refusedHere = session.refused.filter(
      (refusal) => refusal.month >= item.months.from && refusal.month <= item.months.to,
    ).length;
    const labOpening =
      item.form === 'D406' &&
      item.months.from <= openingMonth &&
      openingMonth <= item.months.to &&
      session.opening.treatment === 'migration.journal';
    const finish = async (result: ReturnResult, differences: Difference[]) => {
      results.push({
        ...result,
        refusedTransactions: refusedHere,
        ...(labOpening ? { labOpening } : {}),
      });
      reconciled.push(
        ...(await input.store.reconcile(scope, differences, causes)).filter(
          (stored) => stored.scope === scope,
        ),
      );
    };
    if ('blocked' in item) {
      await finish(
        {
          form: item.form,
          period: item.period,
          status: 'blocked',
          blocked: { reason: item.blocked, codes: [] },
        },
        [blockedDifference(item.blocked, [], { collapsed: item.collapsed.length })],
      );
      continue;
    }
    const end = monthEnd(item.months.to);
    const missing = requiredAxes(item.form, facts, end).filter(
      (axis) => factAt(facts, axis, end) === undefined,
    );
    for (const axis of missing)
      if (
        !questions.some(
          (question) =>
            question.axis === axis &&
            question.form === item.form &&
            question.period === item.period,
        )
      )
        questions.push({ axis, form: item.form, period: item.period, reason: 'NO_EVIDENCE' });
    const options = !('filed' in item)
      ? d406OptionsOf(item.d406.filing.filed, session.view.engineAccount)
      : item.form === 'D300'
        ? d300OptionsOf(item.filed.declaration)
        : item.form === 'D394'
          ? d394OptionsOf(item.filed.declaration)
          : s1005OptionsOf(item.filed.declaration);
    let view: {
      id: string;
      state: string;
      xmlHash: string;
      steps: { state: string; detail: string | null }[];
    };
    try {
      view = await invoke('declarations.prepare', {
        kind: item.form,
        period: item.period,
        options,
      });
    } catch (error) {
      const wire = wireError(error).error;
      const details = wire.details as
        { problems?: { code: string; message: string }[] } | { path: string }[] | undefined;
      const problems = Array.isArray(details)
        ? details.map((issue) => ({ code: `${wire.code}:${issue.path}`, message: '' }))
        : (details?.problems ?? [{ code: wire.code, message: wire.message }]);
      const codes = [...new Set(problems.map((problem) => problem.code))].sort(order);
      // Deferred VAT without its invoice, which the journal replay counted under its causes: a
      // deferred entry naming no invoice stops every later return (D300_DEFERRED); a release
      // left as filed deducts on its 4426 marker VAT the period does not hold (D300_DEDUCTED).
      const effects = deferredEffects(session.deferred?.unattributed ?? [], item.months);
      // R28 above R27: the entries whose deduction R27 does not hold, by code, kind and why.
      const entries =
        item.form === 'D300' && (codes.includes('D300_DEDUCTED') || codes.includes('D300_DEFERRED'))
          ? await readEntries()
          : [];
      const deducted =
        item.form === 'D300' && codes.includes('D300_DEDUCTED')
          ? deductedBeyondRows(entries, item.period)
          : undefined;
      // Each code is put down to the transactions under a cause only when their entries make it
      // (`blockedBy`); one whose entry the replay did not keep explains nothing.
      const explains = (code: keyof typeof effects) => {
        const list = effects[code];
        return (
          list.length > 0 &&
          list.every((entry) => entry.entryId !== null) &&
          blockedBy(code, entries, item.period, new Set(list.map((entry) => entry.entryId!)))
        );
      };
      const deferredHere =
        item.form === 'D300' &&
        session.deferred &&
        codes.length &&
        codes.every((code) => code in effects && explains(code as keyof typeof effects))
          ? codes.flatMap((code) => effects[code as keyof typeof effects])
          : [];
      const deferred: Record<string, number> = {};
      for (const subject of new Set(deferredHere.map((entry) => entry.subject)))
        count(deferred, deferredHere.find((entry) => entry.subject === subject)!.cause);
      // The causes behind the return: its class only when they share one, the reason naming all.
      const causesHere = Object.keys(deferred).sort(order) as DeferredCause[];
      const causeClasses = new Set(causesHere.map((cause) => deferredCauses[cause]));
      const reason: BlockedReason =
        wire.code === 'FORMAT_GAP'
          ? 'FORMAT_GAP'
          : missing.length || sellerRecorded !== 'recorded'
            ? 'FACT_MISSING'
            : labOpening
              ? 'LAB_OPENING'
              : item.form === 'S1005' && codes.includes('S1005_NOT_CLOSED')
                ? 'YEAR_NOT_CLOSED'
                : item.form === 'S1005' && codes.includes('S1005_RESULT')
                  ? 'CLOSING_JOURNAL'
                  : causesHere.length
                    ? 'DEFERRED_INVOICE'
                    : 'ENGINE_PROBLEMS';
      for (const code of codes) {
        const axis = questionOf(code);
        if (
          axis &&
          !questions.some(
            (question) =>
              question.axis === axis &&
              question.form === item.form &&
              question.period === item.period,
          )
        )
          questions.push({
            axis,
            form: item.form,
            period: item.period,
            reason: `ENGINE_ASKS:${code}`,
          });
      }
      const yearEnd =
        reason === 'YEAR_NOT_CLOSED' ? await unclosedAccounts(session, item.period) : undefined;
      await finish(
        {
          form: item.form,
          period: item.period,
          status: 'blocked',
          blocked: { reason, codes },
          ...(yearEnd ? { yearEnd } : {}),
          ...(reason === 'DEFERRED_INVOICE' ? { deferred: sorted(deferred) } : {}),
          ...(deducted ? { deducted } : {}),
        },
        [
          blockedDifference(
            reason,
            codes,
            { problems, ...(yearEnd ? { yearEnd } : {}) },
            reason === 'DEFERRED_INVOICE' && causeClasses.size === 1
              ? { class: [...causeClasses][0]!, reason: causesHere.join('+') }
              : undefined,
          ),
        ],
      );
      recorded.push({
        form: item.form,
        period: item.period,
        options,
        blocked: { reason, problems },
      });
      continue;
    }

    // ANAF's validator ran in `prepare` when installed; the engine leaves a return with any
    // message, a warning too, `validation_failed`, and `validationOf` reads the messages.
    const detail =
      view.state === 'validation_failed'
        ? (view.steps.find((step) => step.state === 'validation_failed')?.detail ?? '')
        : '';
    const messages = detail.split('\n').filter(Boolean);
    const { validation, validationCounts, validationFailure } = validationOf(
      view.state,
      messages,
      detail.length,
    );
    const xml = new TextDecoder().decode(
      await session.books.objects.get(session.companyId, view.xmlHash),
    );
    prepared.push({ form: item.form, period: item.period, xml });
    const differences: Difference[] = [];
    // A return ANAF accepts with warnings is listed with its counts, not stored as a failure.
    if (validation === 'failed')
      differences.push(
        difference({
          kind: 'return-validation',
          period,
          locator: { subject, field: 'validation' },
          source: null,
          engine: { messages, ...(validationFailure ? { failure: validationFailure } : {}) },
        }),
      );

    // The comparison, field by field.
    let compared: ReturnDifference[] = [];
    let engineDeclaration: ReturnType<typeof readDeclaration> | undefined;
    let refusedComparison: string | undefined;
    if (!('filed' in item)) refusedComparison = 'RETURN_CATALOGUE';
    else
      try {
        const engine = readDeclaration(new TextEncoder().encode(xml));
        engineDeclaration = engine;
        compared = compareReturns(
          engine,
          item.filed.declaration,
          catalogueFor(item.filed.declaration),
        );
      } catch (error) {
        refusedComparison =
          error instanceof ReturnComparisonError
            ? error.code
            : error instanceof Error && error.message.startsWith('RETURN_CATALOGUE:')
              ? 'RETURN_CATALOGUE'
              : 'RETURN_READ';
      }
    if (refusedComparison) {
      differences.push(blockedDifference('COMPARISON_REFUSED', [refusedComparison], undefined));
      await finish(
        {
          form: item.form,
          period: item.period,
          status: 'blocked',
          blocked: { reason: 'COMPARISON_REFUSED', codes: [refusedComparison] },
          validation,
          ...(validationCounts ? { validationCounts } : {}),
          ...(validationFailure ? { validationFailure } : {}),
        },
        differences,
      );
      recorded.push({
        form: item.form,
        period: item.period,
        options,
        artifact: view.id,
        validation,
      });
      continue;
    }
    const byClass: Record<string, number> = Object.fromEntries(
      differenceClasses.map((name) => [name, 0]),
    );
    const bySection: Record<string, number> = {};
    let explained = 0;
    const attributed: Record<string, number> = {};
    // The informative rows hold the invoices still deferred at the period's end, A1 and B1 those
    // whose tax point falls in the last 6 months (2 quarters), as the engine's deferredRows
    // counts them. The opening's 4428 kept as CARRIED holds invoices the engine's rows miss; an
    // invoice whose release a note left under a cause stays in them. Either explains a row only
    // when, added to or taken from the engine's own amount in bani, it gives the filed value.
    const since = windowStart(item.period, item.months.from);
    const inWindow = (attribute: string, taxPoint: string | null) =>
      !windowedElements.has(attribute) ||
      (taxPoint !== null && taxPoint >= since && taxPoint <= end);
    const dump = item.form === 'D300' && !!session.deferred;
    const entries = dump ? await readEntries() : [];
    const unlinked = new Set(session.deferred?.unlinked ?? []);
    const deferredBani = dump ? deferredTotals(entries, item.period, since) : {};
    const vatColumn = (attribute: string) => attribute.startsWith('tva_');
    const carriedAt = (direction: string, attribute: string) =>
      carriedLeft(
        session.deferred?.carried?.invoices ?? [],
        direction,
        end,
        vatColumn(attribute) ? 'vat' : 'base',
        (taxPoint) => inWindow(attribute, taxPoint),
      );
    /** What the releases left unlinked by the period's end take of the invoices the engine still
     * defers, in the row's window and column, in bani (null when one does not state it), and
     * their causes. */
    const leftAt = (direction: string, attribute: string) => {
      let total: bigint | null = 0n;
      const causes = new Set<DeferredCause>();
      for (const left of session.deferred?.leftOpen ?? [])
        if (
          left.direction === direction &&
          left.month <= item.months.to &&
          inWindow(attribute, left.taxPoint)
        ) {
          causes.add(left.cause);
          const amount = toBani(vatColumn(attribute) ? left.vat : left.base);
          total = total === null || amount === null ? null : total + amount;
        }
      return { total, causes };
    };
    const texts = seller ? headerTexts(seller) : new Map<string, string>();
    type Cause = {
      class: Exclude<DifferenceClass, 'unclassified'>;
      reason: string;
      sets?: { size: number; fitting: number };
      inputs?: {
        element: string;
        class: Exclude<DifferenceClass, 'unclassified'>;
        reason: string;
      }[];
      refusals?: Record<string, number>;
      rounding?: 'split';
    };
    // The refusals a cause took: refused transactions whose lines the cause counts, which leave
    // the rows that follow from it free of them.
    const taken = new Set<string>();
    /** The refusals of the journal a cause took, counted by reason. */
    const reasonsOf = (subjects: Iterable<string>) => {
      const reasons: Record<string, number> = {};
      for (const subject of subjects) {
        const refusal = session.refused.find((item) => item.subject === subject);
        if (refusal) count(reasons, refusal.reason);
      }
      return sorted(reasons);
    };
    const decided: {
      found: ReturnDifference;
      refusals: RefusedTransaction[];
      attribute: string | undefined;
      cause: Cause | undefined;
      header: 'FILED_RETURN' | 'D406_HEADER' | undefined;
      baseless: boolean;
      /** The bases of the markers without a base reporting in the row's base column. */
      markerBases: (string | null)[];
    }[] = compared.map((found) => {
      // With a dump, two further sources explain a field, each by its own rule, never by a
      // tolerance: a D300 or D394 header field the engine took from the filed return (its value
      // trimmed) or from the D406 header, and the base column of a D300 row a VAT marker without
      // a base reports in the period. Such a header field depends on no transaction: no refusal
      // of the journal explains it.
      const header = session.deferred ? headerSourceOf(item.form, found.path) : undefined;
      const refusals = header
        ? []
        : explainingRefusals(item.form, item.period, found.path, session.refused);
      const attribute = /\/@([^/]+)$/.exec(found.path)?.[1];
      const direction = attribute === undefined ? undefined : deferredElements.get(attribute);
      const engineValue = wholeValue(found.engine);
      const filedValue = wholeValue(found.filed);
      const differs = engineValue !== null && filedValue !== null && engineValue !== filedValue;
      // Rows A to B1: the carried invoices alone (the engine below the filed value by exactly
      // what they defer), or the releases left unlinked alone (above it by exactly what they
      // take, under one cause).
      const deferredCause =
        dump && !refusals.length && direction !== undefined && differs
          ? deferredRowCause(
              deferredBani[attribute!] ?? 0n,
              carriedAt(direction, attribute!),
              leftAt(direction, attribute!),
              { engine: engineValue!, filed: filedValue! },
            )
          : undefined;
      const element = attribute === undefined ? undefined : d300Elements.get(attribute);
      // A header field from the D406 header: the engine wrote the header's text, and SAGA's own
      // company record in the filed return has other words, not the same ones written otherwise.
      const fact =
        header === 'FILED_RETURN'
          ? typeof found.engine === 'string' &&
            typeof found.filed === 'string' &&
            found.engine === found.filed.trim()
          : header === 'D406_HEADER'
            ? sellerRecorded === 'recorded' &&
              typeof found.engine === 'string' &&
              found.engine === texts.get(attribute!) &&
              typeof found.filed === 'string' &&
              wordsOf(found.engine) !== wordsOf(found.filed)
            : false;
      // The markers without a base that report in the row's base column in the period.
      const markers =
        element?.row !== undefined && element.column === 1 && !element.computed
          ? session.baselessMarkers.filter(
              (marker) =>
                marker.month >= item.months.from &&
                marker.month <= item.months.to &&
                quotesRow(marker.code, element.row!),
            )
          : [];
      // The base column of such a row: no transaction whose base D406 states has another share
      // in the engine (one whose base it does not state, a cash-VAT release, counts at the
      // engine's), and the engine's amount in bani with the markers' bases gives the filed value.
      const baseless = (() => {
        if (!dump || refusals.length || fact || deferredCause || !differs || !markers.length)
          return false;
        return markerBasesExplain(
          attributeRow(
            attribute!,
            item.period,
            item.months,
            { engine: engineValue!, filed: filedValue! },
            entries,
            session.replayed,
            unlinked,
          ),
          markers.map((marker) => marker.base),
          filedValue!,
        );
      })();
      // Row 30 (29 from 2026) as the filing's software adds it from the D406: the engine holds
      // every transaction of the row as its D406 states it (`attributeRow`, a refused one aside),
      // and its own amount with what it does not hold, the lines `uncodedPurchaseRow` counts and
      // the refused transactions' stated shares, gives the filed value, and the formula's lines
      // are needed for it (the refused shares alone giving it are the refusals' difference,
      // `REFUSED:ROW_REBUILT`). A refusal is taken when its lines are counted; any other on the
      // row keeps the rule from holding. `refusedNeeded` when the refused shares are needed too.
      const uncoded = (() => {
        if (!dump || attribute !== 'R26_1' || fact || deferredCause || baseless || !differs)
          return undefined;
        const formula = uncodedPurchaseRow(session.replayed, item.months);
        const row = attributeRow(
          'R26_1',
          item.period,
          item.months,
          { engine: engineValue!, filed: filedValue! },
          entries,
          session.replayed,
          unlinked,
        );
        if (formula === null || !row || !row.parts.knownButRefused) return undefined;
        const counted = new Set([...formula.refused, ...row.parts.refused.subjects]);
        if (refusals.some((refusal) => !counted.has(refusal.subject))) return undefined;
        if (lei(row.totals.engine + formula.bani + row.parts.refused.bani) !== filedValue)
          return undefined;
        if (lei(row.totals.engine + row.parts.refused.bani) === filedValue) return undefined;
        return { counted, refusedNeeded: lei(row.totals.engine + formula.bani) !== filedValue };
      })();
      if (uncoded) for (const subject of uncoded.counted) taken.add(subject);
      const cause: Cause | undefined = deferredCause
        ? deferredCause
        : fact
          ? {
              class: header === 'FILED_RETURN' ? 'comparator' : 'source-inconsistency',
              reason: `FACT_SOURCE:${header}`,
            }
          : baseless
            ? { class: 'missing-evidence', reason: 'MARKER_WITHOUT_BASE' }
            : uncoded
              ? {
                  // The formula alone is the software's; with the refused shares needed too, the
                  // difference has two parts of different classes, each listed, as a total over
                  // rows of different classes lists them (`computedCauses`).
                  class: uncoded.refusedNeeded ? 'comparator' : 'source-inconsistency',
                  reason: 'UNCODED_PURCHASE_ROW_30',
                  ...(uncoded.refusedNeeded
                    ? {
                        inputs: [
                          {
                            element: 'R26_1',
                            class: 'source-inconsistency' as const,
                            reason: 'UNCODED_PURCHASE_ROW_30',
                          },
                          {
                            element: 'R26_1',
                            class: 'unsupported' as const,
                            reason: 'REFUSED:ROW_REBUILT',
                          },
                        ],
                      }
                    : {}),
                  ...(uncoded.counted.size ? { refusals: reasonsOf(uncoded.counted) } : {}),
                }
              : undefined;
      return {
        found,
        refusals: uncoded ? [] : refusals,
        attribute,
        cause,
        header,
        baseless: markers.length > 0,
        markerBases: markers.map((marker) => marker.base),
      };
    });
    // With a dump, what the private manifest keeps of this return's diagnostics: TransactionIDs
    // and SAGA's invoice keys, which the summary counts.
    const privateIds: Record<string, unknown> = {};
    // With a dump, rows 5 and 7 as the filing places the transactions the engine places by their
    // SAF-T code (3002xx goods in row 5, 3007xx services in row 7): when one of the transactions
    // with a share in either row, or one pair of them, the only one of its size, moved to the
    // other row, gives every filed value of rows 5 and 7, of 5.1 and 7.1 and of their mirrors 20,
    // 20.1, 22 and 22.1, each rounded from bani as the return rounds it (`saftCodeMove`), the
    // filing put on one row what the code puts on the other; when none does but the rows added
    // together are the same on both sides and a larger set of moves gives every filed value, the
    // filing split the rows its own way, none of its transactions named.
    let saftCodeRows: ReturnResult['saftCodeRows'];
    let saftCodeCause: Cause | undefined;
    if (dump && engineDeclaration && 'filed' in item) {
      const filedDeclaration = item.filed.declaration;
      const valueOf = (element: string) => ({
        engine: wholeValue(rootAttribute(engineDeclaration!, element)) ?? 0n,
        filed: wholeValue(rootAttribute(filedDeclaration, element)) ?? 0n,
      });
      if (
        [...saftCodeElements].some((element) => valueOf(element).engine !== valueOf(element).filed)
      ) {
        const move = saftCodeMove(item.period, item.months, valueOf, entries, session.replayed);
        const said = saftCodeRowsOf(move);
        saftCodeRows = said.entry;
        privateIds.saftCodeRows = said.manifest;
        if (said.cause) {
          saftCodeCause = {
            class: 'source-inconsistency',
            reason: said.cause,
            ...(move.split ? { sets: move.split } : {}),
          };
          for (const entry of decided)
            if (
              !entry.cause &&
              !entry.refusals.length &&
              entry.attribute !== undefined &&
              saftCodeElements.has(entry.attribute) &&
              wholeDelta(entry.found) !== 0n
            )
              entry.cause = { ...saftCodeCause };
        }
      }
    }
    // With a dump, a row's amount difference is put down to the transactions behind it, each
    // classed; it is attributed when they add up to both sides' values, rounded as the return is.
    const rowAttributions: Record<string, RowAttribution> = {};
    const rowIds: Record<string, RowTransactions> = {};
    // The import rows (24, 25 and their subsets) that differ: a note of 4426 against 462 with no
    // VAT code goes to one of them, which one is not known when more than one differs.
    const importRowsDiffering = new Set(
      decided.flatMap((entry) => {
        const element =
          entry.attribute === undefined ? undefined : d300Elements.get(entry.attribute);
        return element?.row &&
          !element.computed &&
          importRows.has(element.row) &&
          wholeDelta(entry.found) !== 0n
          ? [element.row]
          : [];
      }),
    );
    if (dump) {
      for (const entry of decided) {
        const { found, attribute } = entry;
        if (
          entry.cause ||
          !attribute ||
          !d300InputElements.has(attribute) ||
          deferredElements.has(attribute)
        )
          continue;
        const engineValue = wholeValue(found.engine);
        const filedValue = wholeValue(found.filed);
        if (engineValue === null || filedValue === null || engineValue === filedValue) continue;
        // A row whose refusals are all notes of 4426 against 462 with no VAT code, or refused
        // transactions whose stated share the row holds, may be rebuilt with them.
        const notes = entry.refusals.filter(taxLineNote);
        const others = entry.refusals.filter((refusal) => !taxLineNote(refusal));
        const result = attributeRow(
          attribute,
          item.period,
          item.months,
          { engine: engineValue, filed: filedValue },
          entries,
          session.replayed,
          unlinked,
        );
        if (!result) continue;
        const { attribution, ids, parts } = result;
        if (others.some((refusal) => !parts.refused.subjects.includes(refusal.subject))) continue;
        rowAttributions[attribute] = attribution;
        if (
          Object.keys(ids.byClass).length ||
          ids.unstated.length ||
          Object.keys(ids.byCode).length
        )
          rowIds[attribute] = ids;
        if (!entry.refusals.length) {
          const cause =
            rowCause(attribution) ??
            (roundingSplitExplains(parts, filedValue) && !filedRoundsOnce(attribute, entries)
              ? { class: 'accountant-choice' as const, reason: 'ROUNDING_SPLIT:CASH_VAT' }
              : undefined);
          if (cause) entry.cause = cause;
          continue;
        }
        // The notes' VAT, unknown when more than one import row differs.
        const vat = notes.length
          ? taxLineNotes(
              session.replayed,
              item.months,
              new Set(notes.map((refusal) => refusal.subject)),
            )
          : null;
        if (notes.length && (vat === null || importRowsDiffering.size > 1)) continue;
        const column = d300Elements.get(attribute)?.column;
        const rounding = rebuiltRow({
          parts,
          column,
          rate: rowRate(attribute),
          notes: vat,
          markerBases: entry.markerBases,
          filed: filedValue,
          split: !filedRoundsOnce(attribute, entries),
        });
        if (rounding) {
          entry.cause = {
            class: 'unsupported',
            reason: others.length ? 'REFUSED:ROW_REBUILT' : 'REFUSED:TAX_LINE_UNEXPLAINED',
            ...(others.length
              ? { refusals: reasonsOf(entry.refusals.map((refusal) => refusal.subject)) }
              : {}),
            ...(rounding === 'split' ? { rounding } : {}),
          };
          for (const refusal of entry.refusals) taken.add(refusal.subject);
          entry.refusals = [];
        } else if (
          !others.length &&
          column === 1 &&
          entry.markerBases.length &&
          markerBasesExplain(result, entry.markerBases, filedValue)
        )
          // The notes add nothing the filing has: the markers' bases alone give the row, which
          // keeps its refusals.
          entry.cause = { class: 'missing-evidence', reason: 'MARKER_WITHOUT_BASE' };
      }
    }
    // The mirrors of rows 5 and 7 (20 and 22), which every refusal of VAT reaches, take the rows'
    // cause once another cause took those refusals (a note of 4426 against 462 rebuilt into row
    // 24).
    if (saftCodeCause)
      for (const entry of decided)
        if (
          !entry.cause &&
          entry.refusals.length &&
          entry.refusals.every((refusal) => taken.has(refusal.subject)) &&
          entry.attribute !== undefined &&
          saftCodeElements.has(entry.attribute) &&
          wholeDelta(entry.found) !== 0n
        ) {
          entry.cause = { ...saftCodeCause };
          entry.refusals = [];
        }
    if (Object.keys(rowIds).length) privateIds.rows = sorted(rowIds);
    // A computed element (a total, a mirrored row, totalPlata_A) follows from the rows it is
    // computed from: `computedCauses`.
    if (item.form === 'D300' && session.deferred && engineDeclaration && 'filed' in item) {
      const filedDeclaration = item.filed.declaration;
      const engineInputs: Record<string, number> = {};
      for (const element of d300InputElements) {
        const value = wholeValue(rootAttribute(engineDeclaration, element));
        if (value !== null && rootAttribute(engineDeclaration, element) !== undefined)
          engineInputs[element] = Number(value);
      }
      // A refusal a cause took leaves the rows that follow free of it.
      const free = (entry: (typeof decided)[number]) =>
        entry.refusals.every((refusal) => taken.has(refusal.subject));
      const follow = () => {
        const targets = decided.filter(
          (entry) =>
            !entry.cause &&
            free(entry) &&
            entry.attribute !== undefined &&
            (entry.attribute === 'totalPlata_A' || d300ComputedElements.has(entry.attribute)),
        );
        const causes = computedCauses(
          item.period,
          rootAttribute(engineDeclaration!, 'tip_decont') ?? 'L',
          engineInputs,
          (element) => rootAttribute(filedDeclaration, element),
          decided.flatMap((entry) =>
            entry.cause &&
            !entry.refusals.length &&
            entry.attribute !== undefined &&
            d300InputElements.has(entry.attribute)
              ? [{ element: entry.attribute, class: entry.cause.class, reason: entry.cause.reason }]
              : [],
          ),
          targets.map((entry) => entry.attribute!),
        );
        for (const target of targets) {
          const cause = causes.get(target.attribute!);
          if (!cause) continue;
          target.cause = cause;
          target.refusals = [];
        }
      };
      follow();
      // R28_2, the VAT deducted, is an input of the return, which core does not compute from
      // R27_2: it follows R27_2 when R27_2 has a cause and the two differ alike on both sides.
      const total = decided.find((entry) => entry.attribute === 'R27_2');
      const deducted = decided.find((entry) => entry.attribute === 'R28_2');
      const gap = (declaration: Parameters<typeof rootAttribute>[0]) => {
        const r28 = wholeValue(rootAttribute(declaration, 'R28_2')) ?? 0n;
        const r27 = wholeValue(rootAttribute(declaration, 'R27_2')) ?? 0n;
        return r28 - r27;
      };
      if (
        deducted &&
        !deducted.cause &&
        free(deducted) &&
        total?.cause &&
        gap(engineDeclaration) === gap(filedDeclaration)
      ) {
        deducted.cause = {
          class: total.cause.class,
          reason: 'FOLLOWS_R27_2',
          ...(total.cause.inputs ? { inputs: total.cause.inputs } : {}),
        };
        deducted.refusals = [];
        follow();
      }
    }
    // With a dump, rows A or B that differ without a cause: the invoices still deferred at the
    // period's end on each side, and the opening's carried invoices unpaid then.
    const openInvoices: NonNullable<ReturnResult['deferredOpen']> = {};
    if (item.form === 'D300' && session.deferred)
      for (const direction of ['purchase', 'sale'] as const) {
        if (
          !decided.some(
            (entry) =>
              !entry.cause &&
              entry.attribute !== undefined &&
              deferredElements.get(entry.attribute) === direction,
          )
        )
          continue;
        const open = deferredOpen(
          direction,
          end,
          await readEntries(),
          session.deferred.invoices,
          session.opening.date,
        );
        openInvoices[direction] = {
          ...open.counts,
          carriedOpen: (session.deferred.carried?.invoices ?? []).filter(
            (invoice) =>
              invoice.direction === direction && (invoice.paidOn === null || invoice.paidOn > end),
          ).length,
        };
        (privateIds.deferredOpen as Record<string, unknown> | undefined) ??= {};
        (privateIds.deferredOpen as Record<string, unknown>)[direction] = open.ids;
      }
    // With a dump, why a text difference stays without a cause: a refusal of the journal explains
    // it; the header rule's condition it misses; a row one side leaves out; or no rule reads it.
    const textReasons: Record<string, string> = {};
    if (session.deferred)
      for (const entry of decided) {
        const { found, attribute } = entry;
        if (entry.cause || found.class !== 'text' || attribute === undefined) continue;
        const engine = typeof found.engine === 'string' ? found.engine : null;
        const filed = typeof found.filed === 'string' ? found.filed : null;
        textReasons[attribute] = entry.refusals.length
          ? 'REFUSALS'
          : entry.header === 'FILED_RETURN'
            ? engine === null
              ? 'FILED_RETURN:ENGINE_ABSENT'
              : filed === null
                ? 'FILED_RETURN:FILED_ABSENT'
                : `FILED_RETURN:${textShape(engine, filed)}`
            : entry.header === 'D406_HEADER'
              ? engine === null
                ? 'D406_HEADER:ENGINE_ABSENT'
                : sellerRecorded !== 'recorded'
                  ? `D406_HEADER:SELLER_${sellerRecorded}`
                  : engine !== texts.get(attribute)
                    ? 'D406_HEADER:ENGINE_TEXT'
                    : filed === null
                      ? 'D406_HEADER:FILED_ABSENT'
                      : 'D406_HEADER:SAME_WORDS'
              : d300Elements.get(attribute)?.row !== undefined && item.form === 'D300'
                ? engine === null
                  ? entry.baseless
                    ? 'ROW:FILED_ONLY'
                    : 'ROW:FILED_ONLY:NO_BASELESS_MARKER'
                  : 'ROW:ENGINE_ONLY'
                : 'NO_RULE';
      }
    for (const { found, refusals, cause } of decided) {
      byClass[found.class]!++;
      count(bySection, found.section);
      if (refusals.length) explained++;
      if (cause) count(attributed, cause.reason);
      differences.push(
        withContext(
          difference({
            kind: `return-${found.class}` as Observation['kind'],
            period,
            locator: { subject, field: found.path },
            source: json(found.filed),
            engine: json(found.engine),
            ...(found.class === 'amount' || found.class === 'rounding'
              ? { delta: found.delta }
              : {}),
            accounts: [...new Set(refusals.flatMap((refusal) => refusal.accounts))],
            taxCodes: [
              ...new Set(
                refusals.flatMap((refusal) =>
                  refusal.taxes.filter((tax) => tax.type === '300').map((tax) => tax.code),
                ),
              ),
            ],
          }),
          {
            ...(refusals.length ? refusalContext(refusals) : {}),
            ...(cause
              ? { cause }
              : found.class === 'cosmetic'
                ? { cause: { class: 'comparator' as const, reason: 'COSMETIC' } }
                : found.class === 'zero-omission'
                  ? { cause: { class: 'comparator' as const, reason: 'ZERO_OMISSION' } }
                  : {}),
          },
        ),
      );
    }
    await finish(
      {
        form: item.form,
        period: item.period,
        status: 'compared',
        validation,
        ...(validationCounts ? { validationCounts } : {}),
        ...(validationFailure ? { validationFailure } : {}),
        differences: {
          total: compared.length,
          byClass,
          bySection: sorted(bySection),
          explainedByRefusal: explained,
          ...(session.deferred ? { attributed: sorted(attributed) } : {}),
          unexplained:
            compared.length - explained - Object.values(attributed).reduce((a, b) => a + b, 0),
        },
        ...(Object.keys(rowAttributions).length ? { rows: sorted(rowAttributions) } : {}),
        ...(saftCodeRows ? { saftCodeRows } : {}),
        ...(Object.keys(openInvoices).length ? { deferredOpen: openInvoices } : {}),
        ...(Object.keys(textReasons).length ? { textUnattributed: sorted(textReasons) } : {}),
      },
      differences,
    );
    recorded.push({
      form: item.form,
      period: item.period,
      options,
      artifact: view.id,
      validation,
      messages,
      ...(Object.keys(privateIds).length ? { transactions: privateIds } : {}),
    });
  }

  return {
    summary: summaryOf(input, session, {
      results,
      reconciled,
      facts,
      refusedFacts,
      conflicts,
      questions,
      sellerRecorded,
      partners,
      selected: planned.length,
      outsideReplay,
      collapsed: selected.reduce((sum, item) => sum + item.collapsed.length, 0),
    }),
    manifest: {
      facts: facts.map((fact) => ({ ...fact, evidenceId: evidence.get(fact.evidence.sha256) })),
      refusedFacts,
      seller: seller
        ? {
            recorded: sellerRecorded,
            evidence: {
              form: 'D406',
              period: periods[0]!.period,
              sha256: periods[0]!.filing.sha256,
            },
          }
        : null,
      returns: recorded,
      filed: selected.map((item) => ({
        form: item.form,
        period: item.period,
        ...('filed' in item ? { sha256: item.filed.sha256 } : { blocked: item.blocked }),
        collapsed: item.collapsed,
      })),
    },
    prepared,
  };
}

/** The D406 period of a replayed interval: a month or a calendar quarter, null otherwise. */
function d406Period(start: string, end: string): string | null {
  const from = start.slice(0, 7);
  const to = end.slice(0, 7);
  if (!start.endsWith('-01') || end !== monthEnd(to)) return null;
  if (from === to) return from;
  const month = Number(to.slice(5, 7));
  if (month % 3 !== 0) return null;
  const quarter = `${to.slice(0, 4)}-Q${month / 3}`;
  return periodMonths(quarter).from === from ? quarter : null;
}

/** The returns an axis's conflicting files stop, each a question. */
function conflictQuestions(
  conflict: FactConflict,
  planned: readonly { form: ReturnForm; period: string }[],
): Question[] {
  return planned
    .filter((item) => {
      const months = periodMonths(item.period);
      return months.from <= conflict.to.slice(0, 7) && conflict.from.slice(0, 7) <= months.to;
    })
    .map((item) => ({
      axis: conflict.axis,
      form: item.form,
      period: item.period,
      reason: conflict.reason,
    }));
}

/** A finding a refused transaction explains: the most frequent refusal, and every reason. */
function refusalContext(
  refusals: readonly RefusedTransaction[],
): NonNullable<Observation['context']> {
  const reasons: Record<string, number> = {};
  for (const refusal of refusals) count(reasons, refusal.reason);
  const [reason] = Object.entries(reasons).sort(([a, x], [b, y]) => y - x || order(a, b))[0]!;
  const at = reason.indexOf(':');
  const stage = reason.slice(0, at) as NonNullable<
    NonNullable<Observation['context']>['refusal']
  >['stage'];
  return {
    refusal: {
      stage,
      code: reason.slice(at + 1),
      message: `${refusals.length} refused transaction(s) of the journal replay touch the codes or accounts this field is computed from.`,
      issues: Object.keys(reasons).sort(order),
    },
  };
}

/** The line that opens one of DUKIntegrator's blocks, its verdict: `A:` a warning, `E:` an
 * error, `F:` a file it could not read. */
const verdictLine = /^\s*([AEF])\s*:/;
/** A block's rule line: `atentionare regula: R84: …` under a warning, `eroare regula: R26: …`
 * under an error. */
const ruleLine = /^\s*(atentionare|eroare)\s+regula:\s*(R\d+(?:\.\d+)*)\s*:/i;

/** Errors (E:, and F: for a file the validator could not read) and warnings (A:) of ANAF's
 * validator, and how many of its rule lines name each rule (`eroare regula: R16: …`); the lines
 * themselves may quote the return's values. */
export function countMessages(messages: readonly string[]) {
  const rules: Record<string, number> = {};
  let errors = 0;
  let warnings = 0;
  for (const message of messages) {
    const verdict = verdictLine.exec(message)?.[1];
    if (verdict === 'A') warnings++;
    else if (verdict) errors++;
    const rule = ruleLine.exec(message)?.[2];
    if (rule) count(rules, rule);
  }
  return { errors, warnings, rules: sorted(rules) };
}

/** The most characters of the validator's messages the engine keeps (`declarations.ts`). */
const validationDetailKept = 8000;

/**
 * Whether the validator's messages are DUKIntegrator's blocks and nothing else, as its kit
 * prints them: each block opens with its verdict line (`A:`, `E:` or `F:`); a warning's holds
 * exactly one line describing it, then its rule line (`atentionare regula: R84: …`); an error's,
 * or a file's it could not read, one or two lines, the last an `eroare` line. `ok` alone is
 * read too. Not read: a line before the first verdict, a line after a warning's rule line, a
 * warning without its rule line, an `eroare` line under a warning, or no line at all.
 */
const blocksRead = (messages: readonly string[]) => {
  const lines = messages.map((message) => message.trim());
  if (lines.length === 1 && lines[0]!.toLowerCase() === 'ok') return true;
  if (!lines.length) return false;
  for (let start = 0; start < lines.length;) {
    const verdict = verdictLine.exec(lines[start]!)?.[1];
    if (!verdict) return false;
    let end = start + 1;
    while (end < lines.length && !verdictLine.test(lines[end]!)) end++;
    const body = lines.slice(start + 1, end);
    // A block without a line under its verdict has no last line, so no rule or `eroare` line.
    const last = body.at(-1) ?? '';
    const read =
      verdict === 'A'
        ? body.length === 2 &&
          !/^(atentionare|eroare)\b/i.test(body[0]!) &&
          ruleLine.exec(last)?.[1]?.toLowerCase() === 'atentionare'
        : body.length <= 2 && /^eroare\b/i.test(last);
    if (!read) return false;
    start = end;
  }
  return true;
};

/**
 * A prepared return's validation, from the engine's state and the validator's messages: `passed`
 * when ANAF's validator accepted it, or found only warnings (A:), which ANAF accepts the return
 * with; `failed` when it found an error (E:) or a file it could not read (F:), said nothing the
 * replay reads, wrote anything but its blocks (`VALIDATION_LINE_UNREAD`, `blocksRead`), or wrote
 * more than the engine keeps, whose rest may hold an error (`VALIDATION_DETAIL_TRUNCATED`);
 * `absent` when no validator ran. The counts list the warnings of a passed return as they do a
 * failed one's. `length` is the engine's detail's length, the messages joined.
 */
export function validationOf(
  state: string,
  messages: readonly string[],
  length = messages.join('\n').length,
): {
  validation: NonNullable<ReturnResult['validation']>;
  validationCounts?: ReturnType<typeof countMessages>;
  validationFailure?: ReturnResult['validationFailure'];
} {
  if (state === 'validated_official') return { validation: 'passed' };
  if (state !== 'validation_failed') return { validation: 'absent' };
  const counts = countMessages(messages);
  const validationFailure =
    length >= validationDetailKept
      ? ('VALIDATION_DETAIL_TRUNCATED' as const)
      : !blocksRead(messages)
        ? ('VALIDATION_LINE_UNREAD' as const)
        : undefined;
  return {
    validation:
      counts.errors === 0 && counts.warnings > 0 && !validationFailure ? 'passed' : 'failed',
    validationCounts: counts,
    ...(validationFailure ? { validationFailure } : {}),
  };
}

/** The income and expense synthetics with a balance at the year's end: what closing the year
 * as the engine closes it would still move. */
async function unclosedAccounts(session: ReplaySession, year: string) {
  const years = await session.invoke<{ items: { id: string; kind: string; from: string }[] }>(
    'years.list',
    {},
  );
  const financial = years.items.find(
    (item) => item.kind === 'financial' && item.from === `${year}-01-01`,
  );
  if (!financial) return { unclosed: [] as string[] };
  const balance = await session.invoke<{
    rows: { account: string; closing: { debit: string; credit: string } }[];
  }>('ledger.trialBalance', { financialYearId: financial.id });
  const unclosed = balance.rows.filter(
    (row) =>
      /^[67]/.test(row.account) &&
      subtract(decimal(row.closing.debit)!, decimal(row.closing.credit)!).units !== 0n,
  );
  return { unclosed: synthetics(unclosed.map((row) => row.account)) };
}

/** A value as the store keeps it: JSON, absent fields dropped. */
const json = (value: unknown): Observation['engine'] =>
  value === undefined ? null : (JSON.parse(JSON.stringify(value)) as Observation['engine']);

function withContext(item: Difference, context: NonNullable<Observation['context']>): Difference {
  return Object.keys(context).length ? { ...item, context } : item;
}

function summaryOf(
  input: ReturnReplayInput,
  session: ReplaySession,
  run: {
    results: ReturnResult[];
    reconciled: Difference[];
    facts: DerivedFact[];
    refusedFacts: (DerivedFact & { code: string })[];
    conflicts: FactConflict[];
    questions: Question[];
    sellerRecorded: string;
    partners: { recorded: number; notStated: number; refused: Record<string, number> };
    selected: number;
    outsideReplay: number;
    collapsed: number;
  },
) {
  const register = session.books.engine.register;
  const statuses: Record<string, number> = {};
  for (const version of register.versions) count(statuses, version.status);
  const byForm: Record<string, unknown> = {};
  for (const form of returnForms) {
    const own = run.results.filter((item) => item.form === form);
    if (!own.length) continue;
    const blocked: Record<string, number> = {};
    const blockedCodes: Record<string, number> = {};
    const validation = { passed: 0, failed: 0, absent: 0 };
    const rules: Record<string, number> = {};
    const differences = {
      total: 0,
      byClass: Object.fromEntries(differenceClasses.map((name) => [name, 0])) as Record<
        string,
        number
      >,
      bySection: {} as Record<string, number>,
      explainedByRefusal: 0,
      unexplained: 0,
    };
    const attributed: Record<string, number> = {};
    const deferred: Record<string, number> = {};
    for (const item of own) {
      if (item.blocked) {
        count(blocked, item.blocked.reason);
        for (const code of item.blocked.codes) count(blockedCodes, code);
      }
      for (const [cause, n] of Object.entries(item.deferred ?? {})) count(deferred, cause, n);
      for (const [cause, n] of Object.entries(item.differences?.attributed ?? {}))
        count(attributed, cause, n);
      if (item.validation) validation[item.validation]++;
      for (const [rule, n] of Object.entries(item.validationCounts?.rules ?? {}))
        count(rules, rule, n);
      if (!item.differences) continue;
      differences.total += item.differences.total;
      for (const [name, n] of Object.entries(item.differences.byClass))
        count(differences.byClass, name, n);
      for (const [name, n] of Object.entries(item.differences.bySection))
        count(differences.bySection, name, n);
      differences.explainedByRefusal += item.differences.explainedByRefusal;
      differences.unexplained += item.differences.unexplained;
    }
    byForm[form] = {
      selected: own.length,
      prepared: own.filter((item) => item.validation !== undefined).length,
      compared: own.filter((item) => item.status === 'compared').length,
      blocked: sorted(blocked),
      blockedCodes: sorted(blockedCodes),
      validation,
      validationRules: sorted(rules),
      differences: {
        ...differences,
        bySection: sorted(differences.bySection),
        ...(session.deferred ? { attributed: sorted(attributed) } : {}),
      },
      ...(session.deferred ? { deferredInvoice: sorted(deferred) } : {}),
    };
  }
  const open = run.reconciled.filter((item) => item.status === 'open');
  const byClass = Object.fromEntries(classes.map((name) => [name, 0])) as Record<
    DifferenceClass,
    number
  >;
  const byKind: Record<string, number> = {};
  // With a dump, what stays unclassified, by kind, return and element (keys dropped, no values).
  const unclassified: Record<string, number> = {};
  for (const item of open) {
    byClass[item.class]++;
    count(byKind, item.kind);
    if (item.class !== 'unclassified') continue;
    const field = (item.locator.field ?? '').replace(/\[[^\]]*\]/g, '[]');
    count(unclassified, [item.kind, item.locator.subject ?? '', field].filter(Boolean).join(' '));
  }
  const questions = new Map<
    string,
    { axis: string; reason: string; forms: Set<string>; periods: Set<string> }
  >();
  for (const question of run.questions) {
    const key = `${question.axis}|${question.reason}`;
    const entry = questions.get(key) ?? {
      axis: question.axis,
      reason: question.reason,
      forms: new Set(),
      periods: new Set(),
    };
    entry.forms.add(question.form);
    entry.periods.add(question.period);
    questions.set(key, entry);
  }
  const recorded: Record<string, number> = {};
  for (const fact of run.facts) count(recorded, fact.axis);
  const evidenceKinds: Record<string, number> = {};
  for (const fact of run.facts) count(evidenceKinds, `${fact.axis}:${fact.reason}`);
  return {
    register: { versions: register.versions.length, byStatus: sorted(statuses) },
    validators: input.validators ?? { general: false, saft: false },
    facts: {
      recorded: sorted(recorded),
      byEvidence: sorted(evidenceKinds),
      refused: sorted(
        run.refusedFacts.reduce<Record<string, number>>((counts, fact) => {
          count(counts, `${fact.axis}:${fact.code}`);
          return counts;
        }, {}),
      ),
      conflicts: run.conflicts.map(({ axis, from, to }) => ({ axis, from, to })),
      seller: run.sellerRecorded,
      partners: { ...run.partners, refused: sorted(run.partners.refused) },
      questions: [...questions.values()]
        .map((entry) => ({
          axis: entry.axis,
          reason: entry.reason,
          forms: [...entry.forms].sort(order),
          periods: [...entry.periods].sort(order),
        }))
        .sort((a, b) => order(a.axis, b.axis) || order(a.reason, b.reason)),
    },
    returns: {
      selected: run.selected,
      outsideReplay: run.outsideReplay,
      refilingsCollapsed: run.collapsed,
      byForm,
      list: run.results,
    },
    refusedTransactions: session.refused.length,
    differences: {
      total: open.length,
      byClass,
      byKind: sorted(
        Object.fromEntries(
          kinds.filter((kind) => byKind[kind]).map((kind) => [kind, byKind[kind]!]),
        ),
      ),
      ...(session.deferred ? { unclassifiedPaths: sorted(unclassified) } : {}),
    },
  };
}
