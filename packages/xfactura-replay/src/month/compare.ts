/*
 * The engine's entry against the accountant's note, line by line: each account and side's
 * amounts added up on both sides, a partner's control account at the partner's SAGA analytic
 * (the engine holds the partner as the line's party, SAGA as an analytic, so the driver names on
 * each engine line the analytic SAGA books that party on), any other at the code booked; and the
 * entry's date against the note's. What differs is explained by the closed list of causes in
 * `outcomes.ts`, in its order.
 */
import { controlKindOf } from 'xfactura-core/ro/chart';
import { decimal, decimalText, subtract, type Decimal } from '../compare/decimal';
import type { SagaJournalRow } from '../read/saga-documents';
import { money } from '../run/amounts';
import { causeOrder, type ComparisonCause } from './outcomes';

export type EntryLine = {
  account: string;
  side: 'D' | 'C';
  amount: string;
  /** On an engine line of a partner's control account: the SAGA analytic its party is booked on
   * (null when SAGA books the party on none, or on more than one, of the account). */
  partner?: string | null;
  /** On an engine line of an account the driver opened for a SAGA account the engine's chart
   * lacks (605.6052 for SAGA's 6052): SAGA's code, which the line compares at. */
  saga?: string;
};

export type LineDifference = {
  account: string;
  side: 'D' | 'C';
  engine: string | null;
  note: string | null;
};
/** The entry's date against the note's: another day of the month, another month of the VAT
 * period, or another VAT period. */
export type DateDifference = {
  engine: string;
  note: string;
  another: 'day' | 'month' | 'vat-period';
};
export type Difference = {
  cause: ComparisonCause;
  lines: LineDifference[];
  dates?: DateDifference;
};

export type LineComparison =
  | { class: 'identical'; engine: EntryLine[]; note: EntryLine[] }
  | {
      class: 'different';
      causes: ComparisonCause[];
      differences: Difference[];
      engine: EntryLine[];
      note: EntryLine[];
    };

/** A journal row as the comparison reads it. */
export type NoteRow = Pick<SagaJournalRow, 'debitAccount' | 'creditAccount' | 'amount'>;

/** The lines of SAGA journal rows, each row a debit and a credit; null when a row has no
 * account on a side or no readable amount. */
export function noteLines(rows: readonly NoteRow[]): EntryLine[] | null {
  const lines: EntryLine[] = [];
  for (const row of rows) {
    const amount = row.amount === null ? null : money(row.amount);
    if (!row.debitAccount || !row.creditAccount || amount === null) return null;
    lines.push({ account: row.debitAccount, side: 'D', amount });
    lines.push({ account: row.creditAccount, side: 'C', amount });
  }
  return lines;
}

/** The code a line is compared at: SAGA's code of an account the driver opened for it, a
 * partner's control account at the SAGA analytic an engine line names (its synthetic when it
 * names none), any other account as booked. */
export function comparedAt(line: EntryLine): string {
  if (line.saga) return line.saga;
  const kind = controlKindOf(line.account);
  if (kind === null || kind === 'tax' || line.partner === undefined) return line.account;
  return line.partner ?? line.account.split('.')[0]!;
}

const zero: Decimal = { units: 0n, scale: 0 };
const plus = (a: Decimal, b: Decimal) => subtract(a, { ...b, units: -b.units });
const isZero = (value: Decimal) => value.units === 0n;
const same = (a: Decimal, b: Decimal) => isZero(subtract(a, b));
const text = (value: Decimal) => money(decimalText(value)) ?? decimalText(value);
const keyOf = (account: string, side: 'D' | 'C') => `${account}\u0000${side}`;
const partsOf = (key: string) => {
  const [account, side] = key.split('\u0000') as [string, 'D' | 'C'];
  return { account, side };
};
const synthetic = (account: string) => account.split('.')[0]!;
const isVat = (account: string) => account.startsWith('442');
const order = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** Each compared account and side with its amounts added up; zero sums left out. */
function merged(lines: readonly EntryLine[]): Map<string, Decimal> {
  const sums = new Map<string, Decimal>();
  for (const line of lines) {
    const key = keyOf(comparedAt(line), line.side);
    sums.set(key, plus(sums.get(key) ?? zero, decimal(line.amount)!));
  }
  for (const [key, value] of sums) if (isZero(value)) sums.delete(key);
  return new Map([...sums].sort(([a], [b]) => order(a, b)));
}

const listed = (sums: Map<string, Decimal>): EntryLine[] =>
  [...sums].map(([key, value]) => ({ ...partsOf(key), amount: text(value) }));

/** Pairs of differences each cause explains: same side, exactly opposite amounts. */
const pairing: [ComparisonCause, (a: string, b: string) => boolean][] = [
  [
    'cash-vat-timing',
    (a, b) =>
      (a.startsWith('4428') && /^442[67]/.test(b)) || (b.startsWith('4428') && /^442[67]/.test(a)),
  ],
  ['analytic', (a, b) => synthetic(a) === synthetic(b)],
  ['account-choice', (a, b) => !isVat(a) && !isVat(b)],
  ['vat-split', (a, b) => isVat(a) || isVat(b)],
];

/** The engine's lines against the note's: identical, or different with the causes found. */
export function compareLines(
  engine: readonly EntryLine[],
  note: readonly EntryLine[],
): LineComparison {
  const ours = merged(engine);
  const theirs = merged(note);
  const result = { engine: listed(ours), note: listed(theirs) };
  const keys = [...new Set([...ours.keys(), ...theirs.keys()])].sort(order);
  if (
    keys.every((key) => ours.has(key) && theirs.has(key) && same(ours.get(key)!, theirs.get(key)!))
  )
    return { class: 'identical', ...result };

  const differences: Difference[] = [];
  const line = (key: string): LineDifference => ({
    ...partsOf(key),
    engine: ours.has(key) ? text(ours.get(key)!) : null,
    note: theirs.has(key) ? text(theirs.get(key)!) : null,
  });
  const at = (sums: Map<string, Decimal>, account: string, side: 'D' | 'C') =>
    sums.get(keyOf(account, side)) ?? zero;

  // The same net on an account, on the other side: storno in black against storno in red.
  const sided = new Set<string>();
  for (const account of [...new Set(keys.map((key) => partsOf(key).account))]) {
    const accountKeys = keys.filter((key) => partsOf(key).account === account);
    if (accountKeys.every((key) => same(ours.get(key) ?? zero, theirs.get(key) ?? zero))) continue;
    const net = (sums: Map<string, Decimal>) =>
      subtract(at(sums, account, 'D'), at(sums, account, 'C'));
    if (!same(net(ours), net(theirs))) continue;
    differences.push({ cause: 'side', lines: accountKeys.map(line) });
    for (const key of accountKeys) sided.add(key);
  }

  // What remains: the engine's amount less the note's, for each account and side.
  const rest = new Map<string, Decimal>();
  for (const key of keys) {
    if (sided.has(key)) continue;
    const delta = subtract(ours.get(key) ?? zero, theirs.get(key) ?? zero);
    if (!isZero(delta)) rest.set(key, delta);
  }
  const take = (cause: ComparisonCause, taken: string[]) => {
    differences.push({ cause, lines: taken.map(line) });
    for (const key of taken) rest.delete(key);
  };
  for (const [cause, fits] of pairing) {
    for (const a of [...rest.keys()]) {
      if (!rest.has(a)) continue;
      const first = partsOf(a);
      const b = [...rest.keys()].find((other) => {
        const second = partsOf(other);
        return (
          other !== a &&
          second.side === first.side &&
          second.account !== first.account &&
          fits(first.account, second.account) &&
          isZero(plus(rest.get(a)!, rest.get(other)!))
        );
      });
      if (b) take(cause, [a, b]);
    }
    // A side's VAT differences that the other accounts of the side make up between them; another
    // account only one of the two uses is an account choice as well.
    if (cause === 'vat-split')
      for (const side of ['D', 'C'] as const) {
        const onSide = [...rest.keys()].filter((key) => partsOf(key).side === side);
        if (
          onSide.length > 1 &&
          onSide.some((key) => isVat(partsOf(key).account)) &&
          isZero(onSide.reduce((sum, key) => plus(sum, rest.get(key)!), zero))
        ) {
          const chosen = onSide.filter(
            (key) => !isVat(partsOf(key).account) && !(ours.has(key) && theirs.has(key)),
          );
          if (chosen.length) take('account-choice', chosen);
          take(
            'vat-split',
            onSide.filter((key) => !chosen.includes(key)),
          );
        }
      }
  }
  const cent5 = decimal('0.05')!;
  for (const key of [...rest.keys()]) {
    const delta = rest.get(key)!;
    const size = delta.units < 0n ? { ...delta, units: -delta.units } : delta;
    if (ours.has(key) && theirs.has(key) && subtract(size, cent5).units <= 0n)
      take('rounding', [key]);
  }
  for (const key of [...rest.keys()])
    if (!theirs.has(key)) take('extra-line', [key]);
    else if (!ours.has(key)) take('missing-line', [key]);
    else take('amount', [key]);

  const causes = causeOrder.filter((cause) => differences.some((item) => item.cause === cause));
  differences.sort((a, b) => causeOrder.indexOf(a.cause) - causeOrder.indexOf(b.cause));
  return { class: 'different', causes, differences, ...result };
}

/** The VAT period a date is in, monthly or quarterly. */
const vatPeriodOf = (date: string, period: 'monthly' | 'quarterly') =>
  period === 'monthly'
    ? date.slice(0, 7)
    : `${date.slice(0, 4)}-Q${Math.ceil(Number(date.slice(5, 7)) / 3)}`;

/**
 * The engine's entry against the accountant's note: its lines (`compareLines`) and its date. An
 * entry dated on none of the days the note's rows are on is `different` by `date`, naming whether
 * the note's day is in another month, and in another VAT period when the period is stated.
 */
export function compareEntry(
  entry: { date: string; lines: readonly EntryLine[] },
  note: { dates: readonly string[]; lines: readonly EntryLine[] },
  vatPeriod: 'monthly' | 'quarterly' | undefined,
): LineComparison {
  const result = compareLines(entry.lines, note.lines);
  const days = [...new Set(note.dates)].sort();
  if (!days.length || days.includes(entry.date)) return result;
  const day = days[0]!;
  const another: DateDifference['another'] =
    vatPeriod && vatPeriodOf(day, vatPeriod) !== vatPeriodOf(entry.date, vatPeriod)
      ? 'vat-period'
      : day.slice(0, 7) !== entry.date.slice(0, 7)
        ? 'month'
        : 'day';
  const dated: Difference = {
    cause: 'date',
    lines: [],
    dates: { engine: entry.date, note: day, another },
  };
  const differences = [dated, ...(result.class === 'different' ? result.differences : [])];
  const causes = causeOrder.filter((cause) => differences.some((item) => item.cause === cause));
  return { class: 'different', causes, differences, engine: result.engine, note: result.note };
}
