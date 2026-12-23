import { divRound } from 'xfactura-core/money';
import { d300Rows } from 'xfactura-core/ro/declarations/d300';
import { d406CodeReadings, type D406CodeReading } from 'xfactura-core/ro/saft/tax-code-readings';
import { isImportPaidCode } from 'xfactura-core/ro/trade';
import { taxEntries } from '../../../xfactura-api/source/engine/db/schema';
import { order } from '../compare/differences';
import { money } from './amounts';
import { blockRole } from './taxes';
import {
  calculated,
  d300InputElements,
  deductibleTotalParts,
  engineElements,
  engineRows,
  outsideDeduction,
} from './d300-rows';
import type { ReplayedTransaction, ReplaySession } from './driver';

export type EngineTaxRow = typeof taxEntries.$inferSelect;

/** The company's tax entries in the replayed engine, read once per run. */
export function taxEntryReader(session: ReplaySession) {
  let rows: Promise<EngineTaxRow[]> | undefined;
  return () =>
    (rows ??= session.books.db.read(async (tx) =>
      (await tx.select().from(taxEntries)).filter(
        (row) => row.companyId === session.companyId && row.tax === 'VAT',
      ),
    ));
}

const attributesOf = (row: EngineTaxRow) =>
  (typeof row.attributes === 'string' ? JSON.parse(row.attributes) : row.attributes) as Record<
    string,
    string | undefined
  >;
/** An entry as the replay booked it: its filed block's role, and the release it is part of. */
const kindOf = (row: EngineTaxRow) => {
  const attributes = attributesOf(row);
  const role = attributes.role ?? 'native';
  return attributes.release ? `${role}:${attributes.release}` : role;
};
const lei = (bani: bigint) => divRound(bani, 100n, 'halfAwayFromZero');
const sorted = <T>(record: Record<string, T>): Record<string, T> =>
  Object.fromEntries(Object.entries(record).sort(([a], [b]) => order(a, b)));
const count = (map: Record<string, number>, key: string) => {
  map[key] = (map[key] ?? 0) + 1;
};

/**
 * The key the engine sums an input entry's deduction under for R28: the VAT element of rd. 30's
 * row it deducts on (the first VAT element of its code's rows, or for a self-assessed code the
 * collected one the return repeats as deductible), else a key of the code's own.
 */
const deductedRow = (code: string) =>
  ((engineRows('input', code) ?? engineRows('output', code) ?? []).find(([, vat]) => vat)?.[1] ??
    `code:${code}`) as string;

/**
 * For a D300 the engine stops on D300_DEDUCTED (R28 above R27), why, from the engine's own tax
 * entries of the period added up as its D300 adds them (R28 as the sum of each row's deduction
 * rounded on its own, as R27 adds its rows):
 * - `excess`: `entries` when the entries, so added, deduct more than R27 holds; `notReproduced`
 *   when this reading of the entries puts R28 within R27 (the engine's registration filters,
 *   which it does not repeat, or a code it reads otherwise). Rounding alone no longer takes R28
 *   above R27.
 * - `entries`: the input entries whose deductible amount R28 adds while R27 takes less of their
 *   VAT, by engine code, filed TaxCode, kind (the filed block's role, with the release it is
 *   part of) and why: `deductibleAboveVat`, an entry on a row of R27 deducting more than its own
 *   VAT (a marker on 4426, VAT 0); `vatInNoRow`, an entry whose VAT goes to no row of R27;
 *   `outputBelowDeduction`, a self-assessed code whose input entries deduct more than its
 *   output entries collect in the period, R27 taking their VAT from the output side.
 * Counts only.
 */
export function deductedBeyondRows(entries: readonly EngineTaxRow[], period: string) {
  const exigible = entries.filter((row) => row.taxPeriod === period && row.exigibility !== null);
  const parts = deductibleTotalParts(period);
  const sums = (direction: 'input' | 'output', field: 'taxBani' | 'deductibleBani') => {
    const map = new Map<string, bigint>();
    for (const row of exigible)
      if (row.direction === direction) map.set(row.code, (map.get(row.code) ?? 0n) + row[field]);
    return map;
  };
  const collected = sums('output', 'taxBani');
  const deducted = sums('input', 'deductibleBani');

  // The rows as the engine adds them, in bani, and R28 by the row each deduction is on.
  const rows: Record<string, bigint> = {};
  const deductedByRow = new Map<string, bigint>();
  for (const row of exigible) {
    if (row.direction === 'input' && outsideDeduction(row.code)) continue;
    if (row.direction === 'output' && attributesOf(row).distance === 'origin') continue;
    const pairs = engineRows(row.direction, row.code);
    // A code without a row stops the engine on its own (D300_CODE).
    if (pairs === undefined) continue;
    for (const [base, vat] of pairs ?? []) {
      if (base) rows[base] = (rows[base] ?? 0n) + row.baseBani;
      if (vat) rows[vat] = (rows[vat] ?? 0n) + row.taxBani;
    }
    if (row.direction === 'input') {
      const key = deductedRow(row.code);
      deductedByRow.set(key, (deductedByRow.get(key) ?? 0n) + row.deductibleBani);
    }
  }
  const rounded = calculated(
    period,
    'L',
    Object.fromEntries(
      Object.entries(rows).map(([element, value]) => [element, Number(lei(value))]),
    ),
  );
  const r27 = rounded?.amounts.R27_2 ?? 0n;
  const r28 = [...deductedByRow.values()].reduce((sum, value) => sum + lei(value), 0n);
  const excess: 'entries' | 'notReproduced' = !rounded || r28 <= r27 ? 'notReproduced' : 'entries';

  const groups = new Map<
    string,
    { code: string; taxCode: string; kind: string; reason: string; entries: number }
  >();
  for (const row of exigible) {
    if (row.direction !== 'input' || row.deductibleBani === 0n || outsideDeduction(row.code))
      continue;
    const pairs = engineRows('input', row.code);
    const reason =
      pairs === undefined || (pairs && !pairs.some(([, vat]) => vat !== null && parts.has(vat)))
        ? 'vatInNoRow'
        : pairs === null
          ? (deducted.get(row.code) ?? 0n) > (collected.get(row.code) ?? 0n)
            ? 'outputBelowDeduction'
            : undefined
          : row.deductibleBani > row.taxBani
            ? 'deductibleAboveVat'
            : undefined;
    if (!reason) continue;
    const item = {
      code: row.code,
      taxCode: attributesOf(row).saftTaxCode ?? '',
      kind: kindOf(row),
      reason,
    };
    const key = JSON.stringify(item);
    const group = groups.get(key) ?? { ...item, entries: 0 };
    group.entries++;
    groups.set(key, group);
  }
  return {
    excess,
    entries: [...groups.values()].sort((a, b) =>
      order(
        `${a.reason} ${a.code} ${a.taxCode} ${a.kind}`,
        `${b.reason} ${b.code} ${b.taxCode} ${b.kind}`,
      ),
    ),
  };
}

/**
 * Why a transaction's share of a row differs between the engine and the filed D406. Each class
 * but `engine` is given only when it accounts for the transaction's whole gap:
 * - `refused`, `memo`: the journal replay refused the transaction, or posted it as a memo;
 * - `unlinked`: the replay left the transaction's deferred VAT under a cause, its invoice not
 *   linked, so that the engine holds what SAGA released otherwise (no row cause follows);
 * - `fx`: both sides agree in lei and state the same amount in a foreign currency, so that the
 *   gap is the exchange rate;
 * - `otherRow`: one side has no share in the row and holds exactly the other side's on another
 *   element of the same column (the engine exigible in the period, the filing by its D406);
 * - `engine`: any other gap, and the engine's entries of no filed transaction.
 */
export type RowClass = 'refused' | 'memo' | 'unlinked' | 'fx' | 'otherRow' | 'engine';

/** How a transaction's share differs: only the engine has one in the period, only the filing
 * (its D406), or both with different amounts. */
export type ShareGap = 'engineOnly' | 'filedOnly' | 'differs';
const shareGaps: readonly ShareGap[] = ['engineOnly', 'filedOnly', 'differs'];

/** A row difference, put down to the transactions behind it: counts and codes, no IDs. */
export type RowAttribution = {
  /** Whether the transactions add up to each side's value, rounded as the return is. */
  exact: { engine: boolean; filed: boolean };
  /** The filed TaxCodes behind the row on either side, by number of transactions. */
  codes: Record<string, number>;
  /** Each side's transactions with a share of the row in the period, by their TaxCodes (joined
   * with `+` when several): the engine's by the codes of its entries, the filing's by its D406. */
  sides: { engine: Record<string, number>; filed: Record<string, number> };
  /** How many transactions' shares differ, by class (`engine` counts the engine's entries of no
   * filed transaction too: the opening's, a treatment's own). */
  transactions: Partial<Record<RowClass, number>>;
  /** When a side is not exact: the transactions whose share differs, by TaxCodes and gap. */
  byCode?: Record<string, Partial<Record<ShareGap, number>>>;
  /** How many transactions' D406 does not state their share (a release's base). */
  unstated?: number;
};
/** The TransactionIDs behind an attribution's counts, for the private manifest. */
export type RowTransactions = {
  byClass: Partial<Record<RowClass, string[]>>;
  byCode: Record<string, Partial<Record<ShareGap, string[]>>>;
  unstated: string[];
};
const noTransaction = 'noTransaction';
const codeKey = (codes: ReadonlySet<string>) => [...codes].sort(order).join('+') || 'none';

const rowNumbers = new Map<string, string>(
  d300Rows.flatMap((row): [string, string][] => (row.row ? [[row.element, row.row]] : [])),
);
const columns = new Map<string, number | undefined>(
  d300Rows.map((row) => [row.element, row.column]),
);
const bani = (value: string | undefined) => {
  const text = money(value);
  return text === null ? null : BigInt(text.replace('.', ''));
};
const vatFamilies = new Set(['4426', '4427', '4428']);
/** Whether a code's reading reports in a D300 row (its `d300`, rows joined by `/`). */
const quotesRow = (reading: D406CodeReading, row: string) =>
  'd300' in reading &&
  reading.d300
    .split('/')
    .map((part) => part.trim())
    .includes(row);

/** A share by currency: what is stated in lei, and the foreign amounts of the rest. */
type Currencies = { lei: bigint; foreign: Map<string, bigint>; unknown: boolean };
const currencies = (): Currencies => ({ lei: 0n, foreign: new Map(), unknown: false });
const addCurrency = (
  into: Currencies,
  value: bigint,
  currency: string | null | undefined,
  minor: bigint | null,
) => {
  if (!currency || currency === 'RON') into.lei += value;
  else if (minor === null) into.unknown = true;
  else into.foreign.set(currency, (into.foreign.get(currency) ?? 0n) + minor);
};
/** Both sides agree in lei and state the same foreign amounts: their gap is the rate's. */
const rateOnly = (engine: Currencies, filed: Currencies) =>
  !engine.unknown &&
  !filed.unknown &&
  engine.foreign.size > 0 &&
  engine.lei === filed.lei &&
  engine.foreign.size === filed.foreign.size &&
  [...engine.foreign].every(([currency, minor]) => filed.foreign.get(currency) === minor);

/** An entry's share of an element, base or VAT as the engine adds it, and the same in the
 * entry's currency; null when none of its code's rows names the element. */
function engineShareOf(entry: EngineTaxRow, element: string) {
  let share = 0n;
  let minor: bigint | null = 0n;
  let named = false;
  for (const [base, vat] of engineRows(entry.direction, entry.code) ?? [])
    for (const [name, value, foreign] of [
      [base, entry.baseBani, entry.baseMinor],
      [vat, entry.taxBani, entry.taxMinor],
    ] as const)
      if (name === element) {
        share += value;
        minor = minor === null || foreign === null ? null : minor + foreign;
        named = true;
      }
  return named ? { share, minor } : null;
}

/** A transaction's share of an element by its D406, and the TaxCodes behind it. */
export type FiledShare = {
  share: bigint;
  codes: Set<string>;
  /** Its D406 does not state its share: a release's base. */
  unstated: boolean;
  currencies: Currencies;
  /** It releases VAT on collection into the row. */
  release: boolean;
  /** The part of `share` its releases move, VAT from their 4428 lines. */
  released: bigint;
  /** The rates of the imports whose VAT paid at customs it books into the row (IMP-<rate>). */
  importRates: Set<string>;
};

/**
 * A transaction's share of a D300 element by its D406: its operations whose code's readings
 * quote the row, base or VAT as the element's column is; a cash-VAT release's VAT on the 4428
 * line it moves (credited for a purchase, debited for a sale) or, when no 4428 line carries the
 * code, on the 4426 or 4427 line it moves it to, at the row its code's rate takes, its base not
 * stated; and an import's VAT paid at customs, which its marker (`IMP-<rate>`) books as
 * `taxes.ts` books it, from the 4426 line the marker sits on or, off the VAT accounts, from the
 * transaction's one 4426 line without a block, when no operation of the transaction has the code
 * and no other marker books the line. A line's account is the synthetic the account mapping
 * gives its AccountID (`accounts`), not the AccountID's spelling.
 */
export function filedShareOf(
  item: Pick<ReplayedTransaction, 'transaction' | 'accounts'>,
  element: string,
): FiledShare {
  const { transaction, accounts } = item;
  const family = (account: string | undefined) =>
    account === undefined ? undefined : accounts[account];
  const result: FiledShare = {
    share: 0n,
    codes: new Set(),
    unstated: false,
    currencies: currencies(),
    release: false,
    released: 0n,
    importRates: new Set(),
  };
  const row = rowNumbers.get(element);
  const column = columns.get(element);
  if (!row) return result;
  const lines = transaction.lines;
  const families = new Set(lines.map((line) => family(line.account)));
  const own =
    families.has('4426') === families.has('4427')
      ? null
      : families.has('4426')
        ? ('input' as const)
        : ('output' as const);
  const operationCodes = new Set(
    lines.flatMap((line) =>
      (line.tax ?? []).flatMap((tax) =>
        tax.type === '300' && tax.code && blockRole(tax) === 'operation' ? [tax.code] : [],
      ),
    ),
  );
  type Line = (typeof lines)[number];
  const releases: { line: Line; direction: 'input' | 'output' }[] = [];
  const imports: { line: Line; code: string; rate: string | undefined }[] = [];
  for (const line of lines)
    for (const tax of line.tax ?? []) {
      if (tax.type !== '300' || !tax.code) continue;
      const role = blockRole(tax);
      const readings = d406CodeReadings(tax.code);
      if (role === 'operation' && readings.some((reading) => quotesRow(reading, row))) {
        result.codes.add(tax.code);
        const value = bani(column === 2 ? tax.amount : tax.base) ?? 0n;
        result.share += value;
        // A base in another currency is the line's, when the block states the line's amount.
        const whole = tax.base === undefined || money(tax.base) === money(line.amount?.amount);
        addCurrency(
          result.currencies,
          value,
          column === 2 ? tax.currencyCode : line.amount?.currencyCode,
          column === 2
            ? bani(tax.currencyAmount)
            : whole
              ? bani(line.amount?.currencyAmount)
              : null,
        );
        continue;
      }
      const imported = readings.find(
        (reading) => isImportPaidCode(reading.code) && quotesRow(reading, row),
      );
      if (role === 'marker' && !operationCodes.has(tax.code) && imported) {
        const rate = /^IMP-(\d+)$/.exec(imported.code)?.[1];
        // Its base is the marker's, which D406 does not state: the base column holds none.
        if (column === 2) imports.push({ line, code: tax.code, rate });
        else if (rate) result.importRates.add(rate);
        continue;
      }
      if (role !== 'marker' && role !== 'operation') continue;
      const release = readings.find(
        (reading) =>
          'cashVat' in reading && reading.cashVat && (!('d300' in reading) || reading.d300 === ''),
      );
      const direction = release && 'direction' in release ? release.direction : own;
      if (!release || !direction) continue;
      const named = (engineRows(direction, release.code) ?? []).some(
        ([base, vat]) => (column === 2 ? vat : base) === element,
      );
      if (!named) continue;
      const kind = family(line.account);
      const moved =
        kind === '4428'
          ? (direction === 'input') === (line.side === 'credit')
          : kind === (direction === 'input' ? '4426' : '4427');
      if (!moved) continue;
      result.codes.add(tax.code);
      releases.push({ line, direction });
    }
  const fromDeferred = releases.filter((item) => family(item.line.account) === '4428');
  for (const { line, direction } of fromDeferred.length ? fromDeferred : releases) {
    result.release = true;
    if (column !== 2) {
      result.unstated = true;
      continue;
    }
    const toward = family(line.account) === '4428' ? direction === 'output' : direction === 'input';
    const sign = toward === (line.side === 'debit') ? 1n : -1n;
    const minor = bani(line.amount?.currencyAmount);
    result.share += sign * (bani(line.amount?.amount) ?? 0n);
    result.released += sign * (bani(line.amount?.amount) ?? 0n);
    addCurrency(
      result.currencies,
      sign * (bani(line.amount?.amount) ?? 0n),
      line.amount?.currencyCode,
      minor === null ? null : sign * minor,
    );
  }
  // An import's VAT paid at customs: the 4426 line its marker books alone, as `taxes.ts` reads
  // it, the marker's own or, off the VAT accounts, the one 4426 line with no VAT block.
  const vatBlocks = (line: Line) =>
    (line.tax ?? []).filter((tax) => {
      const role = blockRole(tax);
      return tax.type === '300' && (role === 'marker' || role === 'operation');
    }).length;
  const free = lines.filter((line) => family(line.account) === '4426' && !vatBlocks(line));
  const booked = imports.map(({ line, code, rate }) => ({
    code,
    rate,
    target:
      family(line.account) === '4426'
        ? vatBlocks(line) === 1
          ? line
          : undefined
        : !vatFamilies.has(family(line.account) ?? '') && free.length === 1
          ? free[0]
          : undefined,
  }));
  for (const { code, rate, target } of booked) {
    if (!target || booked.filter((other) => other.target === target).length !== 1) continue;
    const sign = target.side === 'credit' ? -1n : 1n;
    const minor = bani(target.amount?.currencyAmount);
    result.codes.add(code);
    if (rate) result.importRates.add(rate);
    result.share += sign * (bani(target.amount?.amount) ?? 0n);
    addCurrency(
      result.currencies,
      sign * (bani(target.amount?.amount) ?? 0n),
      target.amount?.currencyCode,
      minor === null ? null : sign * minor,
    );
  }
  return result;
}

/**
 * A row's shares in two parts, in bani: the releases of VAT on collection (`released`: their VAT
 * from their 4428 lines, their base, which D406 does not state, the engine's; `releases` counts
 * the transactions) and every other share, imports included (`other`, the D406 share of a
 * transaction the journal refused included); whether every transaction's share is known and the
 * same on both sides, a release's base aside (`alike`), and with the engine's amount its
 * entries' (`known`); the refused transactions whose stated share the engine does not hold, by
 * store subject, and those shares added up (`refused`); whether every share but theirs is known
 * alike, none of them a release, the engine's amount its entries' (`knownButRefused`); and the
 * rates of the imports whose VAT the row holds (`importRates`).
 */
export type RowParts = {
  other: bigint;
  released: bigint;
  releases: number;
  alike: boolean;
  known: boolean;
  refused: { subjects: string[]; bani: bigint };
  knownButRefused: boolean;
  importRates: string[];
};

/**
 * A D300 input row's difference, put down to the transactions behind it: each replayed
 * transaction's share of the row on the engine's side (its entries the engine adds to the row,
 * exigible in the period, by `engineRows`) and on the filed side (`filedShareOf`, by its D406),
 * and every transaction whose shares differ, classed (`RowClass`). Only an entry exigible in the
 * period is a share: a deferred side, exigible in none, is no share, and the replay gives every
 * entry the VAT period of its transaction's month (`taxes.ts` for a posting, `deferred.ts` for
 * both sides of a release), so no replayed transaction holds a share in another VAT period. When
 * a side is not exact, the transactions whose share differs are counted by TaxCodes and gap
 * (`byCode`). The summary keeps counts only; the TransactionIDs go in `ids`, for the private manifest, and the totals in bani in
 * `totals`. `unlinked` holds the entries of the transactions whose deferred VAT the replay left
 * under a cause. Undefined for an element no code's row names (R28, the totals).
 */
export function attributeRow(
  element: string,
  period: string,
  months: { from: string; to: string },
  values: { engine: bigint; filed: bigint },
  entries: readonly EngineTaxRow[],
  replayed: readonly ReplayedTransaction[],
  unlinked: ReadonlySet<string> = new Set(),
):
  | {
      attribution: RowAttribution;
      ids: RowTransactions;
      totals: { engine: bigint; filed: bigint; differing: number };
      parts: RowParts;
    }
  | undefined {
  const row = rowNumbers.get(element);
  if (!row || !engineElements.has(element)) return undefined;
  const column = columns.get(element);
  const byEntry = new Map(replayed.flatMap((item) => (item.entryId ? [[item.entryId, item]] : [])));
  const inMonths = (month: string) => month >= months.from && month <= months.to;
  // The engine's entries exigible in the period, by journal entry.
  const held = new Map<string, EngineTaxRow[]>();
  for (const entry of entries)
    if (entry.exigibility !== null && entry.taxPeriod === period)
      held.set(entry.entryId, [...(held.get(entry.entryId) ?? []), entry]);
  type Shares = {
    /** Exigible in the period. */
    engine: bigint;
    filed: bigint;
    /** Its D406 does not state its share (a release's base). */
    unstated: boolean;
    codes: Set<string>;
    engineCodes: Set<string>;
    filedCodes: Set<string>;
    engineCurrencies: Currencies;
    filedCurrencies: Currencies;
    /** Its D406 releases VAT on collection into the row, and the VAT it so moves. */
    release: boolean;
    released: bigint;
    item?: ReplayedTransaction;
  };
  const shares = new Map<string, Shares>();
  const at = (key: string, item?: ReplayedTransaction) => {
    const found: Shares = shares.get(key) ?? {
      engine: 0n,
      filed: 0n,
      unstated: false,
      codes: new Set<string>(),
      engineCodes: new Set<string>(),
      filedCodes: new Set<string>(),
      engineCurrencies: currencies(),
      filedCurrencies: currencies(),
      release: false,
      released: 0n,
      ...(item ? { item } : {}),
    };
    shares.set(key, found);
    return found;
  };
  for (const entry of entries) {
    // A share is held in the period once exigible there: a deferred side is held in none.
    if (entry.exigibility === null || entry.taxPeriod !== period) continue;
    const found = engineShareOf(entry, element);
    if (found === null) continue;
    const item = byEntry.get(entry.entryId);
    const target = at(item ? `${item.month}/${item.id}` : noTransaction, item);
    const code = attributesOf(entry).saftTaxCode;
    if (code) {
      target.codes.add(code);
      target.engineCodes.add(code);
    }
    target.engine += found.share;
    addCurrency(target.engineCurrencies, found.share, entry.currency, found.minor);
  }
  // The rates of the imports whose VAT the row holds, whichever column: an import's base column
  // holds no share of it.
  const importRates = new Set<string>();
  for (const item of replayed) {
    if (!inMonths(item.month)) continue;
    const filed = filedShareOf(item, element);
    for (const rate of filed.importRates) importRates.add(rate);
    if (!filed.codes.size) continue;
    const target = at(`${item.month}/${item.id}`, item);
    target.filed += filed.share;
    target.unstated ||= filed.unstated;
    target.filedCurrencies = filed.currencies;
    target.release ||= filed.release;
    target.released += filed.released;
    for (const code of filed.codes) {
      target.codes.add(code);
      target.filedCodes.add(code);
    }
  }
  const sameColumn = [...engineElements].filter(
    (other) => other !== element && columns.get(other) === column,
  );
  /** What the engine holds of a transaction on an element, exigible in the period. */
  const engineHolds = (item: ReplayedTransaction, other: string) =>
    (item.entryId ? (held.get(item.entryId) ?? []) : []).reduce(
      (sum, entry) => sum + (engineShareOf(entry, other)?.share ?? 0n),
      0n,
    );
  const classOf = (share: Shares): RowClass => {
    const item = share.item;
    if (!item) return 'engine';
    if (item.outcome === 'refused') return 'refused';
    if (item.outcome === 'memo') return 'memo';
    if (item.entryId !== null && unlinked.has(item.entryId)) return 'unlinked';
    if (
      item.transaction.lines.some((line) => (line.amount?.currencyCode ?? 'RON') !== 'RON') &&
      rateOnly(share.engineCurrencies, share.filedCurrencies)
    )
      return 'fx';
    if (
      share.filed === 0n &&
      inMonths(item.month) &&
      sameColumn.some((other) => filedShareOf(item, other).share === share.engine)
    )
      return 'otherRow';
    if (share.engine === 0n && sameColumn.some((other) => engineHolds(item, other) === share.filed))
      return 'otherRow';
    return 'engine';
  };
  let engineTotal = 0n;
  let filedTotal = 0n;
  let stated = true;
  const codes: Record<string, number> = {};
  const sides = { engine: {} as Record<string, number>, filed: {} as Record<string, number> };
  const counted: Partial<Record<RowClass, number>> = {};
  const byClass: Partial<Record<RowClass, string[]>> = {};
  const gaps: { key: string; gap: ShareGap; id: string }[] = [];
  const unstated: string[] = [];
  for (const [key, share] of [...shares].sort(([a], [b]) => order(a, b))) {
    engineTotal += share.engine;
    filedTotal += share.filed;
    for (const code of share.codes) codes[code] = (codes[code] ?? 0) + 1;
    if (share.engine !== 0n) count(sides.engine, codeKey(share.engineCodes));
    if (share.filed !== 0n || share.unstated) count(sides.filed, codeKey(share.filedCodes));
    const id = share.item ? share.item.id : key;
    if (share.unstated) {
      stated = false;
      unstated.push(id);
      continue;
    }
    if (share.engine === share.filed) continue;
    const kind = classOf(share);
    count(counted, kind);
    (byClass[kind] ??= []).push(id);
    gaps.push({
      key: codeKey(share.codes),
      gap: share.filed === 0n ? 'engineOnly' : share.engine === 0n ? 'filedOnly' : 'differs',
      id,
    });
  }
  const exact = {
    engine: lei(engineTotal) === values.engine,
    filed: stated && lei(filedTotal) === values.filed,
  };
  // The row in two parts, as a filing may round each on its own: the releases of VAT on
  // collection (their VAT from their 4428 lines, their base, which D406 does not state, the
  // engine's) and every other share, imports included.
  let other = 0n;
  let released = 0n;
  let releases = 0;
  for (const share of shares.values()) {
    if (!share.release) {
      other += share.filed;
      continue;
    }
    releases++;
    if (column === 2) {
      released += share.released;
      other += share.filed - share.released;
    } else released += share.engine;
  }
  const statedButReleases = [...shares.values()].every((share) => !share.unstated || share.release);
  // The refused transactions whose stated share the engine does not hold: the journal left them
  // out, the filing has them.
  const refusedShares = [...shares.values()].filter(
    (share) => share.item?.outcome === 'refused' && !share.unstated && share.engine !== share.filed,
  );
  const alike = !gaps.length && statedButReleases;
  const parts: RowParts = {
    other,
    released,
    releases,
    alike,
    known: alike && exact.engine,
    refused: {
      subjects: refusedShares.map((share) => share.item!.subject).sort(order),
      bani: refusedShares.reduce((sum, share) => sum + share.filed, 0n),
    },
    knownButRefused:
      statedButReleases &&
      exact.engine &&
      Object.keys(counted).every((kind) => kind === 'refused') &&
      refusedShares.every((share) => !share.release),
    importRates: [...importRates].sort(order),
  };
  const byCode: Record<string, Partial<Record<ShareGap, number>>> = {};
  const idsByCode: RowTransactions['byCode'] = {};
  for (const { key, gap, id } of gaps) {
    const counts = (byCode[key] ??= {});
    counts[gap] = (counts[gap] ?? 0) + 1;
    ((idsByCode[key] ??= {})[gap] ??= []).push(id);
  }
  const ordered = <T>(record: Record<string, Partial<Record<ShareGap, T>>>) =>
    sorted(
      Object.fromEntries(
        Object.entries(record).map(([key, value]) => [
          key,
          Object.fromEntries(shareGaps.flatMap((gap) => (gap in value ? [[gap, value[gap]]] : []))),
        ]),
      ),
    ) as Record<string, Partial<Record<ShareGap, T>>>;
  return {
    attribution: {
      exact,
      codes: sorted(codes),
      sides: { engine: sorted(sides.engine), filed: sorted(sides.filed) },
      transactions: sorted(counted),
      ...(!(exact.engine && exact.filed) && gaps.length ? { byCode: ordered(byCode) } : {}),
      ...(unstated.length ? { unstated: unstated.length } : {}),
    },
    ids: { byClass: sorted(byClass), byCode: ordered(idsByCode), unstated },
    totals: { engine: engineTotal, filed: filedTotal, differing: gaps.length },
    parts,
  };
}

/** Rows 5 and 7 by column and subset: the base and VAT of intra-Community goods (3002xx) and
 * services (3007xx) the buyer self-assesses, each with the row that repeats it as deductible (20,
 * 20.1, 22 and 22.1, R18 and R20 in the code). */
export const saftCodeRowPairs = [
  { five: 'R5_1', seven: 'R7_1', mirrors: ['R18_1', 'R20_1'] },
  { five: 'R5_2', seven: 'R7_2', mirrors: ['R18_2', 'R20_2'] },
  { five: 'R5_1_1', seven: 'R7_1_1', mirrors: ['R18_1_1', 'R20_1_1'] },
  { five: 'R5_1_2', seven: 'R7_1_2', mirrors: ['R18_1_2', 'R20_1_2'] },
] as const;
/** The sizes of set `saftCodeMove` names, in order: single transactions, then pairs. A set of
 * three or more is never named: among a month's services some such set fits most amounts, so
 * that its fitting proves nothing of which transactions the filing moved. */
const moveSizes = [1, 2] as const;
/** How many partial sets the search for a larger set (`FILED_ROWS_5_7_SPLIT`) visits before it
 * stops undecided. */
const splitBudget = 2_000_000;

/** Every set of `size` indexes below `n`, in lexicographic order. */
function* combinations(n: number, size: number, from = 0): Generator<number[]> {
  if (size === 0) {
    yield [];
    return;
  }
  for (let first = from; first <= n - size; first++)
    for (const rest of combinations(n, size - 1, first + 1)) yield [first, ...rest];
}

/** The amounts in bani a D300 row rounds to `filed` lei, as the return rounds (half away from
 * zero): [lowest, highest]. */
const roundsTo = (filed: bigint): [bigint, bigint] =>
  filed > 0n
    ? [filed * 100n - 50n, filed * 100n + 49n]
    : filed < 0n
      ? [filed * 100n - 49n, filed * 100n + 50n]
      : [-49n, 49n];

/** What `saftCodeMove` finds of rows 5 and 7. */
export type SaftCodeMove = {
  /** The posted transactions of the months whose D406 reports a share in row 5 or 7, in order. */
  candidates: string[];
  /** The single transaction or pair the filing moved, the only one of its size that fits. */
  moved: string[] | null;
  /** How many single transactions or pairs fit at the size that decides. */
  fitting: number;
  /** Rows 5 and 7 added together, and 20 and 22 alike, are the same on both sides in every
   * column and subset: the engine's amount of both rows, in bani, splits into two amounts that
   * round to the filed values, each row rounded on its own. False when the engine's values are
   * not its entries'. */
  combined: boolean;
  /** With no single transaction or pair fitting and the rows combined the same: the smallest
   * size of set that fits and how many sets of it fit, none named. */
  split: { size: number; fitting: number } | null;
  /** The search for a larger set stopped at its budget (`splitBudget`) undecided. */
  capped?: true;
  /**
   * False when the engine does not hold the transactions of rows 5 and 7 (5.1 and 7.1 too) as
   * their D406 states them (`attributeRow`: its amounts not its entries', or a transaction whose
   * shares differ): the difference may be the engine's placement, not the filing's, and no move
   * is searched.
   */
  placed?: false;
};

/**
 * Which transactions a filing put on the other of rows 5 and 7 than their SAF-T code places
 * them on. The candidates are the posted transactions of the months whose D406 reports a share
 * in row 5 or 7 (`filedShareOf`, base and VAT, rows 5.1 and 7.1 too); a move takes a
 * transaction's shares from its code's row to the other, signed (a credit note's negative
 * share moves as it is). A set of moves fits when, added in bani to the engine's own amounts
 * (its entries exigible in the period), each row rounded on its own as the return rounds it
 * gives every filed value of rows 5 and 7, of their subsets and of the rows 20 and 22 that
 * repeat them. Single transactions are searched first, then pairs: the first size at which a
 * set fits decides, and the set is named (`moved`) only when it is the only one of that size
 * that fits; `fitting` counts the sets of that size that fit. When no single transaction or pair
 * fits but rows 5 and 7 added together, and 20 and 22, are the same on both sides (`combined`),
 * larger sets are searched, smallest first, for the filing's own split of the rows (`split`):
 * how many sets of the smallest size fit, none named. Nothing is found when the engine's values
 * are not its entries' (a reading the replay does not repeat). TransactionIDs, for the private
 * manifest.
 */
export function saftCodeMove(
  period: string,
  months: { from: string; to: string },
  values: (element: string) => { engine: bigint; filed: bigint },
  entries: readonly EngineTaxRow[],
  replayed: readonly ReplayedTransaction[],
): SaftCodeMove {
  const held = new Map<string, bigint>();
  for (const pair of saftCodeRowPairs)
    for (const element of [pair.five, pair.seven]) {
      let total = 0n;
      for (const entry of entries)
        if (entry.exigibility !== null && entry.taxPeriod === period)
          total += engineShareOf(entry, element)?.share ?? 0n;
      held.set(element, total);
    }
  const candidates = replayed
    .filter(
      (item) => item.outcome === 'posted' && item.month >= months.from && item.month <= months.to,
    )
    .map((item) => {
      const shares = saftCodeRowPairs.map((pair) => ({
        five: filedShareOf(item, pair.five).share,
        seven: filedShareOf(item, pair.seven).share,
      }));
      // What moving the transaction adds to row 5 (and takes from row 7), by pair.
      return { id: item.id, toFive: shares.map(({ five, seven }) => seven - five), shares };
    })
    .filter(({ shares }) => shares.some(({ five, seven }) => five !== 0n || seven !== 0n))
    .sort((a, b) => order(a.id, b.id));
  const ids = candidates.map((candidate) => candidate.id);
  // Rows 5 and 7 added together, and 20 and 22: the engine's amount of both rows, in bani, could
  // be split into two amounts that round to the two filed values.
  const combined = saftCodeRowPairs.every((pair) => {
    const both = held.get(pair.five)! + held.get(pair.seven)!;
    return [[pair.five, pair.seven], [...pair.mirrors]].every(([five, seven]) => {
      const [low5, high5] = roundsTo(values(five!).filed);
      const [low7, high7] = roundsTo(values(seven!).filed);
      return both >= low5 + low7 && both <= high5 + high7;
    });
  });
  const consistent = saftCodeRowPairs.every(
    (pair) =>
      lei(held.get(pair.five)!) === values(pair.five).engine &&
      lei(held.get(pair.seven)!) === values(pair.seven).engine &&
      values(pair.mirrors[0]).engine === values(pair.five).engine &&
      values(pair.mirrors[1]).engine === values(pair.seven).engine,
  );
  const none: SaftCodeMove = {
    candidates: ids,
    moved: null,
    fitting: 0,
    combined: consistent && combined,
    split: null,
  };
  if (!consistent) return none;
  // The engine holds each transaction on the row its D406 code gives, for the amount its D406
  // states: a difference left is where the filing placed them. (The row's engine side is exact
  // already: `consistent` holds its value to the same entries' shares.)
  const placed = saftCodeRowPairs.every((pair) =>
    [pair.five, pair.seven].every((element) => {
      const row = attributeRow(element, period, months, values(element), entries, replayed);
      return row !== undefined && row.totals.differing === 0 && !row.ids.unstated.length;
    }),
  );
  if (!placed) return { ...none, placed: false };
  // By pair, the amounts a set's moves may add to row 5, in bani: row 5 and its mirror 20 must
  // round to their filed values, and row 7, losing them, with its mirror 22 to theirs.
  const windows = saftCodeRowPairs.map((pair) => {
    let [low, high] = [-(1n << 62n), 1n << 62n];
    for (const element of [pair.five, pair.mirrors[0]]) {
      const [from, to] = roundsTo(values(element).filed);
      low = low > from - held.get(pair.five)! ? low : from - held.get(pair.five)!;
      high = high < to - held.get(pair.five)! ? high : to - held.get(pair.five)!;
    }
    for (const element of [pair.seven, pair.mirrors[1]]) {
      const [from, to] = roundsTo(values(element).filed);
      low = low > held.get(pair.seven)! - to ? low : held.get(pair.seven)! - to;
      high = high < held.get(pair.seven)! - from ? high : held.get(pair.seven)! - from;
    }
    return { low, high };
  });
  if (windows.some(({ low, high }) => low > high)) return none;
  const fits = (set: readonly number[]) =>
    windows.every(({ low, high }, k) => {
      const moved = set.reduce((sum, index) => sum + candidates[index]!.toFive[k]!, 0n);
      return moved >= low && moved <= high;
    });
  // Single transactions first, then pairs: the first size with a set that fits decides.
  for (const size of moveSizes) {
    let fitting = 0;
    let first: number[] | undefined;
    for (const set of combinations(candidates.length, size))
      if (fits(set)) {
        fitting++;
        first ??= set;
      }
    if (fitting)
      return {
        ...none,
        moved: fitting === 1 ? first!.map((index) => ids[index]!) : null,
        fitting,
      };
  }
  if (!combined) return none;
  const split = largerSplit(
    candidates.map((candidate) => candidate.toFive),
    windows,
    moveSizes.length + 1,
  );
  if (split === 'capped') return { ...none, capped: true };
  return { ...none, split };
}

/**
 * The smallest size of set, from `from` up, whose moves (each a vector of amounts by pair) add up
 * within every pair's window, and how many sets of that size do: a search over sets in index
 * order that drops a partial set when the moves still to choose cannot bring a pair's sum into
 * its window (the smallest and largest sums of that many of the moves left). Null when no set
 * fits; `capped` when the search visits `splitBudget` partial sets first.
 */
function largerSplit(
  moves: readonly (readonly bigint[])[],
  windows: readonly { low: bigint; high: bigint }[],
  from: number,
): { size: number; fitting: number } | null | 'capped' {
  const n = moves.length;
  const pairs = windows.length;
  // For each start index and pair, the moves left sorted, with prefix sums from both ends.
  const bounds = Array.from({ length: n + 1 }, (_, start) =>
    windows.map((_, k) => {
      const left = moves
        .slice(start)
        .map((move) => move[k]!)
        .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      const smallest = [0n];
      const largest = [0n];
      for (let i = 0; i < left.length; i++) {
        smallest.push(smallest[i]! + left[i]!);
        largest.push(largest[i]! + left[left.length - 1 - i]!);
      }
      return { smallest, largest };
    }),
  );
  let visited = 0;
  for (let size = from; size <= n; size++) {
    let fitting = 0;
    const sums = windows.map(() => 0n);
    const step = (start: number, left: number): boolean => {
      if (++visited > splitBudget) return false;
      if (left === 0) {
        if (windows.every(({ low, high }, k) => sums[k]! >= low && sums[k]! <= high)) fitting++;
        return true;
      }
      for (let index = start; index <= n - left; index++) {
        const reachable = windows.every(({ low, high }, k) => {
          const after = sums[k]! + moves[index]![k]!;
          const rest = bounds[index + 1]![k]!;
          return after + rest.smallest[left - 1]! <= high && after + rest.largest[left - 1]! >= low;
        });
        if (!reachable) continue;
        for (let k = 0; k < pairs; k++) sums[k]! += moves[index]![k]!;
        const going = step(index + 1, left - 1);
        for (let k = 0; k < pairs; k++) sums[k]! -= moves[index]![k]!;
        if (!going) return false;
      }
      return true;
    };
    if (!step(0, size)) return 'capped';
    if (fitting) return { size, fitting };
  }
  return null;
}

/** The last month of a VAT period, monthly or quarterly. */
const lastMonth = (period: string) => {
  const quarter = /^(\d{4})-Q([1-4])$/.exec(period);
  return quarter
    ? `${quarter[1]}-${String(Number(quarter[2]) * 3).padStart(2, '0')}`
    : period.slice(0, 7);
};

/**
 * Rows A to B1 as the engine's D300 adds them (`deferredRows`), in bani: its deferred entries up
 * to the period grouped by the invoice they name; an invoice still deferring a base or VAT goes
 * to A (sales) or B (purchases), with its VAT deductible for a purchase, and to A1 or B1 too when
 * its own entry's tax point falls on or after `since`, the window's first day.
 */
export function deferredTotals(
  entries: readonly EngineTaxRow[],
  period: string,
  since: string,
): Record<string, bigint> {
  const month = lastMonth(period);
  const groups = new Map<
    string,
    { direction: string; base: bigint; vat: bigint; taxPoint: string | null }
  >();
  for (const entry of entries) {
    if (entry.exigibility !== null || entry.taxPeriod === null) continue;
    if (lastMonth(entry.taxPeriod) > month) continue;
    const attributes = attributesOf(entry);
    const invoice = attributes.invoice;
    if (!invoice) continue;
    const group = groups.get(invoice) ?? {
      direction: entry.direction,
      base: 0n,
      vat: 0n,
      taxPoint: null,
    };
    group.base += entry.baseBani;
    group.vat += entry.direction === 'output' ? entry.taxBani : entry.deductibleBani;
    if (entry.documentId === invoice && !attributes.release)
      group.taxPoint =
        group.taxPoint === null || entry.taxPoint < group.taxPoint
          ? entry.taxPoint
          : group.taxPoint;
    groups.set(invoice, group);
  }
  const totals: Record<string, bigint> = {};
  const add = (element: string, value: bigint) =>
    (totals[element] = (totals[element] ?? 0n) + value);
  for (const group of groups.values()) {
    if (group.base === 0n && group.vat === 0n) continue;
    const row = group.direction === 'output' ? 'a' : 'b';
    add(`valoare_${row}`, group.base);
    add(`tva_${row}`, group.vat);
    if (group.taxPoint !== null && group.taxPoint >= since) {
      add(`valoare_${row}1`, group.base);
      add(`tva_${row}1`, group.vat);
    }
  }
  return totals;
}

/**
 * Whether the given journal entries are what stops the engine's D300 of a period: for
 * D300_DEFERRED, every entry deferring VAT up to the period without naming its invoice is one of
 * them; for D300_DEDUCTED, R28 is above R27 with them (`deductedBeyondRows` reads `entries`) and
 * within it without them (`notReproduced`).
 */
export function blockedBy(
  code: 'D300_DEFERRED' | 'D300_DEDUCTED',
  entries: readonly EngineTaxRow[],
  period: string,
  ids: ReadonlySet<string>,
): boolean {
  if (code === 'D300_DEDUCTED')
    return (
      deductedBeyondRows(entries, period).excess === 'entries' &&
      deductedBeyondRows(
        entries.filter((entry) => !ids.has(entry.entryId)),
        period,
      ).excess === 'notReproduced'
    );
  const month = lastMonth(period);
  const without = entries.filter(
    (entry) =>
      entry.exigibility === null &&
      entry.taxPeriod !== null &&
      lastMonth(entry.taxPeriod) <= month &&
      !attributesOf(entry).invoice,
  );
  return without.length > 0 && without.every((entry) => ids.has(entry.entryId));
}

/**
 * The invoices whose VAT is still deferred at a period's end, in one direction (rows A for
 * sales, B for purchases), on each side: the engine's, from its deferred entries up to the
 * period grouped by the invoice they name, as its D300 groups them; the filing's, SAGA's invoices
 * under VAT on collection booked by the end whose VAT the settlements dated by then (their
 * TVAINC) have not all released. An invoice settled by storno by the end is netted against the
 * storno invoice its settlement's note books, when that one is booked by then: the two are open
 * unless their VAT, less what their other settlements dated by then release, adds up to nothing
 * (`stornoNetted` counts the invoices so closed). Counted on each side, open on both, on one
 * only, and of the filing's alone those booked before the opening; `unknown` counts the filing's
 * invoices whose VAT or a settlement's date or TVAINC the dump does not state. The invoices
 * behind the counts (SAGA's keys, or the engine's document for one SAGA does not hold) go in
 * `ids`, for the private manifest.
 */
export function deferredOpen(
  direction: 'purchase' | 'sale',
  end: string,
  entries: readonly EngineTaxRow[],
  invoices: readonly NonNullable<ReplaySession['deferred']>['invoices'][number][],
  openingDate: string,
) {
  const month = end.slice(0, 7);
  const side = direction === 'purchase' ? 'input' : 'output';
  const groups = new Map<string, { base: bigint; vat: bigint }>();
  for (const entry of entries) {
    if (entry.direction !== side || entry.exigibility !== null || entry.taxPeriod === null)
      continue;
    if (lastMonth(entry.taxPeriod) > month) continue;
    const invoice = attributesOf(entry).invoice;
    if (!invoice) continue;
    const group = groups.get(invoice) ?? { base: 0n, vat: 0n };
    group.base += entry.baseBani;
    group.vat += side === 'output' ? entry.taxBani : entry.deductibleBani;
    groups.set(invoice, group);
  }
  const engineOpen = new Set(
    [...groups].flatMap(([document, group]) =>
      group.base !== 0n || group.vat !== 0n ? [document] : [],
    ),
  );
  const booked = (invoice: (typeof invoices)[number] | undefined) =>
    invoice !== undefined &&
    invoice.direction === direction &&
    !!invoice.bookingDate &&
    invoice.bookingDate <= end;
  // An invoice settled by storno and its storno invoice: their VAT less what their settlements
  // other than by storno release by the end; null when the dump does not state a value.
  const byKey = new Map(invoices.map((invoice) => [invoice.key, invoice]));
  const netted = new Set<string>();
  const left = (invoice: (typeof invoices)[number]) => {
    const vat = bani(invoice.vat ?? undefined);
    let rest = vat;
    for (const release of invoice.releases) {
      if (release.storno !== undefined) continue;
      if (release.date === null) return null;
      if (release.date > end) continue;
      const released = bani(release.vat ?? undefined);
      if (released === null || rest === null) return null;
      rest -= released;
    }
    return rest;
  };
  for (const invoice of invoices) {
    if (!booked(invoice)) continue;
    for (const release of invoice.releases) {
      if (!release.storno || release.date === null || release.date > end) continue;
      const storno = byKey.get(release.storno);
      if (!booked(storno) || storno === invoice) continue;
      const own = left(invoice);
      const theirs = left(storno!);
      if (own !== null && theirs !== null && own + theirs === 0n) {
        netted.add(invoice.key);
        netted.add(storno!.key);
      }
    }
  }
  const filedOpen: (typeof invoices)[number][] = [];
  let unknown = 0;
  for (const invoice of invoices) {
    if (!booked(invoice) || netted.has(invoice.key)) continue;
    const vat = bani(invoice.vat ?? undefined);
    const dated = invoice.releases.filter(
      (release) => release.date === null || release.date <= end,
    );
    if (
      vat === null ||
      dated.some((release) => release.date === null || bani(release.vat ?? undefined) === null)
    ) {
      unknown++;
      continue;
    }
    if (dated.reduce((left, release) => left - bani(release.vat!)!, vat) !== 0n)
      filedOpen.push(invoice);
  }
  const byDocument = new Map(
    invoices.flatMap((invoice) => (invoice.documentId ? [[invoice.documentId, invoice]] : [])),
  );
  const filedKeys = new Set(filedOpen.map((invoice) => invoice.key));
  const engineOnly = [...engineOpen]
    .filter((document) => !filedKeys.has(byDocument.get(document)?.key ?? ''))
    .map((document) => byDocument.get(document)?.key ?? `document:${document}`)
    .sort(order);
  const filedOnly = filedOpen.filter(
    (invoice) => invoice.documentId === null || !engineOpen.has(invoice.documentId),
  );
  return {
    counts: {
      engine: engineOpen.size,
      filed: filedOpen.length,
      both: engineOpen.size - engineOnly.length,
      engineOnly: engineOnly.length,
      filedOnly: filedOnly.length,
      filedOnlyBeforeOpening: filedOnly.filter((invoice) => invoice.bookingDate! < openingDate)
        .length,
      unknown,
      stornoNetted: netted.size,
    },
    ids: { engineOnly, filedOnly: filedOnly.map((invoice) => invoice.key).sort(order) },
  };
}

/**
 * The computed elements (a total, a mirrored row, totalPlata_A) whose difference follows from the
 * attributed rows: core's calculation of the return, with every attributed row at its filed
 * value and every other input at the engine's, gives the filed value. Each takes the class of
 * the rows it needs (those without which the calculation misses the filed value) when they share
 * one; when they have several, the class `comparator`, the difference being the rows' own, with
 * each row's cause listed (`inputs`). `CONTROL_SUM` for totalPlata_A, `ROW_TOTAL` for another
 * element. An input row that differs without a cause stops every element it enters: one that,
 * set alone at its filed value beside the attributed rows, changes the element's value, even
 * when another such row cancels it.
 */
export function computedCauses<Class extends string>(
  period: string,
  type: string,
  engine: Readonly<Record<string, number>>,
  filed: (element: string) => string | undefined,
  attributed: readonly { element: string; class: Class; reason: string }[],
  targets: readonly string[],
): Map<
  string,
  {
    class: Class | 'comparator';
    reason: 'CONTROL_SUM' | 'ROW_TOTAL';
    inputs?: { element: string; class: Class; reason: string }[];
  }
> {
  const causes = new Map<
    string,
    {
      class: Class | 'comparator';
      reason: 'CONTROL_SUM' | 'ROW_TOTAL';
      inputs?: { element: string; class: Class; reason: string }[];
    }
  >();
  if (!attributed.length) return causes;
  const recomputed = (rows: readonly { element: string }[]) => {
    const inputs = { ...engine };
    for (const { element } of rows) {
      const value = filed(element)?.trim();
      if (value === undefined || value === '') delete inputs[element];
      else inputs[element] = Number(value);
    }
    return calculated(period, type, inputs);
  };
  const all = recomputed(attributed);
  // The input rows that differ without a cause: a total they enter does not follow the others,
  // even when they cancel inside it.
  const attributedElements = new Set(attributed.map((row) => row.element));
  const unattributed = [...d300InputElements].filter((element) => {
    if (attributedElements.has(element)) return false;
    const text = filed(element)?.trim();
    const value = text === undefined || text === '' ? 0 : Number(text);
    return value !== (engine[element] ?? 0);
  });
  for (const target of targets) {
    const text = filed(target)?.trim() ?? '0';
    if (!/^-?\d+$/.test(text)) continue;
    const want = BigInt(text);
    const valueOf = (calculation: ReturnType<typeof calculated>) =>
      calculation === null
        ? null
        : target === 'totalPlata_A'
          ? calculation.controlSum
          : (calculation.amounts[target] ?? 0n);
    if (valueOf(all) !== want) continue;
    if (
      unattributed.some(
        (element) => valueOf(recomputed([...attributed, { element }])) !== valueOf(all),
      )
    )
      continue;
    const needed = attributed.filter(
      (row) => valueOf(recomputed(attributed.filter((other) => other !== row))) !== want,
    );
    if (!needed.length) continue;
    const classes = new Set(needed.map((row) => row.class));
    const reason = target === 'totalPlata_A' ? 'CONTROL_SUM' : 'ROW_TOTAL';
    causes.set(
      target,
      classes.size === 1
        ? { class: [...classes][0]!, reason }
        : {
            class: 'comparator',
            reason,
            inputs: needed
              .map(({ element, class: kind, reason: why }) => ({
                element,
                class: kind,
                reason: why,
              }))
              .sort((a, b) => order(a.element, b.element)),
          },
    );
  }
  return causes;
}
