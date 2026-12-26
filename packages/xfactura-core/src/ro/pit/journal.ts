import type { Side } from '../../kernel';
import { allocate, divRound } from '../../money';
import type { LocalDate } from '../../time';
import { chargedTo } from './charges';
import {
  classify,
  classifyMarked,
  natureOf,
  type LineMark,
  type NatureCatalogue,
  type NatureCode,
} from './natures';

/**
 * The Registrul-jurnal de încasări și plăți (OMFP nr. 170/2015, cod 14-1-1/b) as a projection of
 * the internal double-entry ledger: one row per posted line on a treasury account (5121, 5124,
 * 5311, 5314 and their analytics), at the document amount including VAT, cash and bank, receipts
 * and payments. Each row carries the nature of what it settles:
 *
 * - a line settling an invoice (an open item with a document) takes the nature of the invoice's
 *   booked accounts, pro rata to the part settled, net and VAT apart; the invoice's credit notes
 *   of the year or before are part of it, for what they took off it;
 * - a line settling what a credit note left to give back (an item on 461 or 462 the note opened)
 *   takes the nature of what the note took back, so money returned to a customer lowers the income
 *   and money a supplier returns lowers the expense, in the year it is returned;
 * - a realized exchange difference in the same entry is folded into what it settled, since the
 *   cash basis measures income and expense at the rate of the receipt or payment; on a fixed
 *   asset it stays a difference of its own, as the asset keeps its entry value;
 * - card takings are received when the acquirer pays them into the bank: a Z report's cash row
 *   takes the cash's share of its sales, and the settlement of its cards (5125) the rest, the
 *   acquirer's fee apart. Takings in transit over a year's end follow the bank's day too, and the
 *   fiscal register says so (docs/PFA_II_IF.md §5, question 20);
 * - an item without a document (an advance on 542, the owner's account, payroll liabilities) takes
 *   the nature of its control account, and a line without an item the nature of its account;
 * - treasury lines of one entry on opposite sides are a transfer between own accounts, for what
 *   they offset.
 *
 * Partial payments are allocated pro rata to the invoice's composition: an open question for the
 * expert contabil (docs/PFA_II_IF.md §5, question 4).
 */

/** The synthetic accounts whose lines are receipts and payments. */
export const treasuryAccounts = ['5121', '5124', '5311', '5314'] as const;
export const isTreasury = (account: string) =>
  (treasuryAccounts as readonly string[]).includes(account.split('.')[0]!);
export const channelOf = (account: string): 'cash' | 'bank' =>
  account.startsWith('531') ? 'cash' : 'bank';
/** The journals of invoice recognitions and credit notes: what they book on an invoice's open
 * item is its composition. */
export const chargeJournals = ['VANZARI', 'CUMPARARI'] as const;

export interface LedgerLine {
  lineNo: number;
  account: string;
  side: Side;
  /** Signed as booked: a negative amount is a red storno on its side. */
  bani: bigint;
  openItem: string | null;
  memo: string | null;
  /** The Z report whose card takings the line puts in transit or settles (5125). */
  transit?: string;
  currency: { code: string; minor: bigint; rate: string } | null;
  /** The vehicle its cost is for, and the nature a person gave it. */
  mark?: LineMark;
}

export interface LedgerEntry {
  id: string;
  seq: number;
  date: LocalDate;
  journalCode: string;
  description: string;
  lines: readonly LedgerLine[];
}

export interface LedgerItem {
  id: string;
  controlAccount: string;
  documentId: string | null;
}

export interface NaturePart {
  nature: NatureCode;
  /** The account the nature was read from. */
  account: string;
  /** Money in positive, money out negative. */
  flow: bigint;
  /** The road vehicle whose cost it is, with what its use lets deduct. */
  vehicle?: LineMark['vehicle'];
  /** For a vehicle's cost, the day it was booked for: its invoice's when paid later. Every day of
   * them for several. */
  chargedOn?: readonly LocalDate[];
}

export interface JournalRow {
  entryId: string;
  lineNo: number;
  date: LocalDate;
  account: string;
  channel: 'cash' | 'bank';
  direction: 'receipt' | 'payment';
  /** The amount in its column, as booked (negative for a red storno). */
  bani: bigint;
  currency: LedgerLine['currency'];
  /** What the row is, adding up to its flow. */
  parts: NaturePart[];
}

/** Money in: a debit on a treasury account, a credit on any other. */
const treasuryFlow = (line: LedgerLine) => (line.side === 'D' ? line.bani : -line.bani);
export const counterFlow = (line: LedgerLine) => (line.side === 'C' ? line.bani : -line.bani);
const sum = (values: readonly bigint[]) => values.reduce((total, value) => total + value, 0n);
const abs = (value: bigint) => (value < 0n ? -value : value);

/**
 * `total` split in proportion to signed `weights` whose sum is not zero. The parts add up to
 * `total`; with weights of one sign this is the largest-remainder split.
 */
export function prorate(total: bigint, weights: readonly bigint[]): bigint[] {
  const whole = sum(weights);
  if (whole === 0n) throw new RangeError('Weights must not add up to zero.');
  if (weights.every((weight) => weight >= 0n)) return allocate(total, weights);
  if (weights.every((weight) => weight <= 0n))
    return allocate(
      total,
      weights.map((weight) => -weight),
    );
  const parts = weights.map((weight) => divRound(total * weight, whole, 'halfAwayFromZero'));
  const largest = weights.reduce(
    (best, weight, index) => (abs(weight) > abs(weights[best]!) ? index : best),
    0,
  );
  parts[largest]! += total - sum(parts);
  return parts;
}

/** Parts with the same nature, account and vehicle added up, zeros dropped, in first-seen order. */
function merge(parts: readonly NaturePart[]): NaturePart[] {
  const merged = new Map<string, NaturePart>();
  for (const part of parts) {
    const key = `${part.nature}|${part.account}|${part.vehicle?.plate ?? ''}|${part.vehicle?.use ?? ''}`;
    const existing = merged.get(key);
    if (existing) {
      existing.flow += part.flow;
      if (part.chargedOn)
        existing.chargedOn = [...new Set([...(existing.chargedOn ?? []), ...part.chargedOn])];
    } else merged.set(key, { ...part });
  }
  return [...merged.values()].filter((part) => part.flow !== 0n);
}

export interface JournalInput {
  /** Posted entries with at least one treasury line, in posting order. */
  entries: readonly LedgerEntry[];
  /** The open items their lines name. */
  items: ReadonlyMap<string, LedgerItem>;
  /** For each item with a document, every posted entry that touched it. */
  itemEntries: ReadonlyMap<string, readonly LedgerEntry[]>;
  /** For each Z report with card takings in transit, the entry that booked it. */
  transits?: ReadonlyMap<string, LedgerEntry>;
  catalogue: NatureCatalogue;
}

/** One account's share of an invoice, apart for each vehicle and stated nature on it. */
export interface CompositionPart {
  account: string;
  mark?: LineMark;
  weight: bigint;
  /** The day of the entry that first booked it. */
  date: LocalDate;
}

/** An entry that books what an item is made of: an invoice or a credit note, unpaid by itself. */
const isCharge = (entry: LedgerEntry) =>
  (chargeJournals as readonly string[]).includes(entry.journalCode) &&
  !entry.lines.some((line) => isTreasury(line.account));

/** Whether an item takes the nature of what it was booked for: an invoice's, or what a credit note
 * left to give back, whose item names no document. */
const isComposed = (item: LedgerItem, itemEntries: readonly LedgerEntry[] | undefined) =>
  item.documentId !== null || (itemEntries ?? []).some(isCharge);

/** A line on a partner's position, not on what an invoice or a credit note is for. */
const onPartner = (line: LedgerLine) =>
  line.openItem !== null && /^(401|404|411|461|462)/.test(line.account);

/**
 * What an invoice's open item is made of: its charges' other lines, by account and mark, money in
 * positive (a sale's revenue and VAT are positive, a purchase's expense and VAT negative). A
 * credit note shared between positions (what it takes off an unpaid rest, what it leaves to give
 * back, several invoices) counts in each for that position's part. `until` leaves out what was
 * booked later: a credit note of the next year does not change what this year's receipts were.
 */
export function composition(
  item: LedgerItem,
  itemEntries: readonly LedgerEntry[],
  until?: LocalDate,
): CompositionPart[] {
  const parts = new Map<string, CompositionPart>();
  for (const entry of itemEntries) {
    if (!isCharge(entry) || (until && entry.date > until)) continue;
    const charged = chargedTo(entry, item.id);
    const content = charged.filter(([line]) => !onPartner(line));
    const flows = content.map(([, flow]) => flow);
    const own = -sum(entry.lines.filter((line) => line.openItem === item.id).map(counterFlow));
    const shares =
      content.length < charged.length && sum(flows) !== 0n ? prorate(own, flows) : flows;
    for (const [index, [line]] of content.entries()) {
      const { vehicle, nature } = line.mark ?? {};
      const key = `${line.account}|${vehicle?.plate ?? ''}|${vehicle?.use ?? ''}|${nature ?? ''}`;
      const part = parts.get(key) ?? {
        account: line.account,
        ...(line.mark ? { mark: line.mark } : {}),
        weight: 0n,
        date: entry.date,
      };
      part.weight += shares[index]!;
      parts.set(key, part);
    }
  }
  // A credit note or a reversal books back what the invoice booked without naming the vehicle:
  // it reduces that vehicle's cost when the account holds no other's.
  for (const [key, part] of parts) {
    if (part.mark) continue;
    const marked = [...parts.values()].filter((item) => item.mark && item.account === part.account);
    if (marked.length !== 1 || marked[0]!.weight < 0n === part.weight < 0n) continue;
    marked[0]!.weight += part.weight;
    parts.delete(key);
  }
  return [...parts.values()];
}

/** The nature parts that explain an entry's non-treasury lines, adding up to their flow, from what
 * was booked by the end of the year of `date`. */
export function explain(
  lines: readonly LedgerLine[],
  input: Pick<JournalInput, 'items' | 'itemEntries' | 'transits' | 'catalogue'>,
  date?: LocalDate,
): NaturePart[] {
  const until = date && (`${date.slice(0, 4)}-12-31` as LocalDate);
  const parts: NaturePart[] = [];
  const settled: NaturePart[] = [];
  const differences: LedgerLine[] = [];
  // A Z report's own entry: its cards leave their share of the sales to their settlement.
  const cards = lines.filter((line) => line.transit && line.side === 'D');
  if (cards.length) {
    const sales = lines.filter((line) => !cards.includes(line));
    const flows = sales.map(counterFlow);
    const received = sum(lines.map(counterFlow));
    if (sum(flows) !== 0n) {
      const shares = prorate(received, flows);
      return merge(
        sales.map((line, index) => ({
          nature: classifyMarked(input.catalogue, line.account, shares[index]!, line.mark),
          account: line.account,
          flow: shares[index]!,
        })),
      );
    }
  }
  for (const line of lines) {
    const flow = counterFlow(line);
    const report = line.transit ? input.transits?.get(line.transit) : undefined;
    if (report) {
      const sales = report.lines.filter((sale) => !isTreasury(sale.account) && !sale.transit);
      const flows = sales.map(counterFlow);
      if (sum(flows) !== 0n) {
        const shares = prorate(flow, flows);
        sales.forEach((sale, index) =>
          settled.push({
            nature: classifyMarked(input.catalogue, sale.account, shares[index]!, sale.mark),
            account: sale.account,
            flow: shares[index]!,
          }),
        );
        continue;
      }
    }
    const item = line.openItem ? input.items.get(line.openItem) : undefined;
    if (item && isComposed(item, input.itemEntries.get(item.id))) {
      const weights = composition(item, input.itemEntries.get(item.id) ?? [], until).filter(
        (part) => part.weight !== 0n,
      );
      if (!weights.length || sum(weights.map((part) => part.weight)) === 0n) {
        parts.push({ nature: 'unattributed', account: line.account, flow });
        continue;
      }
      const shares = prorate(
        flow,
        weights.map((part) => part.weight),
      );
      weights.forEach(({ account, mark, date: chargedOn }, index) =>
        settled.push({
          nature: classifyMarked(input.catalogue, account, shares[index]!, mark),
          account,
          flow: shares[index]!,
          ...(mark?.vehicle ? { vehicle: mark.vehicle, chargedOn: [chargedOn] } : {}),
        }),
      );
      continue;
    }
    if (!line.openItem && /^(765|665)/.test(line.account)) {
      differences.push(line);
      continue;
    }
    const account = item ? item.controlAccount : line.account;
    parts.push({
      nature: classifyMarked(input.catalogue, account, flow, line.mark),
      account,
      flow,
      ...(line.mark?.vehicle
        ? { vehicle: line.mark.vehicle, ...(date ? { chargedOn: [date] } : {}) }
        : {}),
    });
  }
  // A realized exchange difference goes with the invoices it was realized on: with their income
  // or expense, since their VAT stays in lei as the invoice stated it. A fixed asset is
  // depreciated from its entry value (Codul fiscal art. 28), which the difference does not change:
  // it is a cost of the activity, or income, of the year it is paid.
  const difference = sum(differences.map(counterFlow));
  const kinds = (part: NaturePart) => natureOf(part.nature)?.kind;
  const assets =
    settled.length > 0 && settled.every((part) => kinds(part) === 'asset' || kinds(part) === 'vat');
  const net = settled.filter((part) => kinds(part) !== 'vat');
  const carriers = assets
    ? []
    : net.length && sum(net.map((part) => part.flow)) !== 0n
      ? net
      : settled;
  const base = sum(carriers.map((part) => part.flow));
  if (difference !== 0n && carriers.length && base !== 0n) {
    const shares = prorate(
      difference,
      carriers.map((part) => part.flow),
    );
    carriers.forEach((part, index) => (part.flow += shares[index]!));
  } else
    for (const line of differences) {
      const flow = counterFlow(line);
      parts.push({
        nature: classify(input.catalogue, line.account, flow),
        account: line.account,
        flow,
      });
    }
  return merge([...settled, ...parts]);
}

/**
 * The rows of the Registrul-jurnal for the given entries, in the order of the receipt or payment:
 * date, then posting sequence, then line. Opening balances (journal DESCHIDERE) are balances, not
 * receipts or payments, and give no row.
 */
export function journalRows(input: JournalInput): JournalRow[] {
  const rows: JournalRow[] = [];
  const entries = [...input.entries]
    .filter((entry) => entry.journalCode !== 'DESCHIDERE')
    .sort((a, b) => (a.date === b.date ? a.seq - b.seq : a.date < b.date ? -1 : 1));
  for (const entry of entries) {
    const treasury = entry.lines.filter((line) => isTreasury(line.account));
    if (!treasury.length) continue;
    const others = entry.lines.filter((line) => !isTreasury(line.account));
    const explained = explain(others, input, entry.date);
    const net = sum(treasury.map(treasuryFlow));
    // The side that carries the net amount shares the explanation pro rata; what the other side
    // offsets of it is a transfer between own accounts. Without a net amount (a pure transfer),
    // whatever explains nothing goes on the first line.
    const carriers =
      net === 0n
        ? treasury.slice(0, 1)
        : treasury.filter((line) => (net > 0n ? treasuryFlow(line) > 0n : treasuryFlow(line) < 0n));
    const carried = net === 0n ? [0n] : prorate(net, carriers.map(treasuryFlow));
    const split = explained.map((part) => (net === 0n ? [part.flow] : prorate(part.flow, carried)));
    for (const line of [...treasury].sort((a, b) => a.lineNo - b.lineNo)) {
      const flow = treasuryFlow(line);
      const index = carriers.indexOf(line);
      const own =
        index < 0 ? [] : explained.map((part, p) => ({ ...part, flow: split[p]![index]! }));
      const share = index < 0 ? 0n : carried[index]!;
      rows.push({
        entryId: entry.id,
        lineNo: line.lineNo,
        date: entry.date,
        account: line.account,
        channel: channelOf(line.account),
        direction: line.side === 'D' ? 'receipt' : 'payment',
        bani: line.bani,
        currency: line.currency,
        parts: merge([...own, { nature: 'transfer', account: line.account, flow: flow - share }]),
      });
    }
  }
  return rows;
}

export interface MonthTotals {
  month: string;
  receipts: { cash: bigint; bank: bigint };
  payments: { cash: bigint; bank: bigint };
}

/** The monthly totals the register requires (OMFP nr. 170/2015 cap. III pct. 12). */
export function monthlyTotals(rows: readonly JournalRow[]): MonthTotals[] {
  const months = new Map<string, MonthTotals>();
  for (const row of rows) {
    const month = row.date.slice(0, 7);
    const totals = months.get(month) ?? {
      month,
      receipts: { cash: 0n, bank: 0n },
      payments: { cash: 0n, bank: 0n },
    };
    totals[row.direction === 'receipt' ? 'receipts' : 'payments'][row.channel] += row.bani;
    months.set(month, totals);
  }
  return [...months.values()].sort((a, b) => (a.month < b.month ? -1 : 1));
}
