import { sql } from 'drizzle-orm';
import { formatMoney } from 'xfactura-core/money';
import { d300RoundingBani } from 'xfactura-core/ro/declarations/d300';
import { parseTag, refundRequested } from 'xfactura-core/ro/taxaccount';
import { vatPeriodEnd, vatPeriodStart } from 'xfactura-core/ro/treatments/vat-settlement';
import type { Transaction } from '../db/database';
import {
  apartFromBooks,
  isAssessment,
  isOpening,
  isPaidAhead,
  isVatAccessory,
  leftOutSums,
  nothingLeftOut,
  settledPeriod,
  setOffWithin,
  uncarriedSums,
  unsettledVat,
  vatLines,
  type LeftOut,
  type LeftOutPaid,
  type OutsideVat,
  type StandingReturn,
  type VatLine,
} from './outside-vat';
import type { OpeningVat, VatReturnSummary } from './vat-returns';
import { periodName } from './work-names';

const lei = (bani: bigint) => formatMoney(bani, 'RON');
const abs = (bani: bigint) => (bani < 0n ? -bani : bani);
const least = (a: bigint, b: bigint) => (a < b ? a : b);
const positive = (bani: bigint) => (bani > 0n ? bani : 0n);
const whole = (value: number | undefined) => BigInt(value ?? 0) * 100n;

/** What the books say is owed for VAT when a return is prepared, in bani. */
export interface VatBalance {
  /** VAT owed for the periods before it (4423), decisions aside. */
  debts: bigint;
  /** Differences a decision established, on 4423. */
  assessed: bigint;
  /** VAT paid ahead (4482, and a sum the opening holds as overpaid) that covers part of it, less the
   * accessories of VAT still open (4481), which the same money pays. */
  ahead: bigint;
  /** All of that money: what it has above waits for the next debt. */
  paid: bigint;
  /** Accessories of VAT still open (4481). */
  accessories: bigint;
  /** VAT to recover, without a refund still waited for and what rd. 41 left out: on 4424, and of
   * the periods declared and not settled in the books. */
  negative: bigint;
  /** To pay, of the periods declared and not settled in the books. */
  unsettled: bigint;
  /** Those periods, to pay or to recover, that `vat.settle` can close. */
  toSettle: string[];
  /** Left out of rd. 38 by this return and the ones before it, and still owed. */
  leftOut: bigint;
  /** The period's own VAT. */
  own: bigint;
  /** What the return should close with: to pay, or negative to recover. */
  total: bigint;
  /** How far whole lei may take the return below it and above it, by the returns before it. */
  rounding: { below: bigint; above: bigint };
  /** What entries a person wrote took off the VAT owed (positive) or added to it, that no return
   * counted: posted after the last one that agreed with the accounts. */
  byHand: bigint[];
  /** VAT to recover set against a decision by an entry no return has read, in bani: the return's
   * rd. 41 still has it whole, and its rd. 39 has the decision no more. */
  setOff: { number: number; date: string; bani: bigint }[];
  /** Of the decisions, what a storno took back. */
  annulled: bigint;
}

/**
 * The balance of a D300 as the accounts give it, to check the return against (`VAT_BALANCE_DIFFERS`):
 * the balances of 4423, 4424 and 4482, less what belongs to this period's settlement or a later
 * one, and this period's VAT from the tax ledger. It reads no declared figure but a refund's, and
 * attributes no payment to a return, so that a payment `owedByReturns` counts twice, or for a debt
 * the returns never carried, shows as a difference.
 */
export async function vatBalance(
  tx: Transaction,
  companyId: string,
  {
    period,
    standing,
    declared = standing,
    opening,
    elsewhere = [],
    leftOut = nothingLeftOut,
    paidOf,
    negativeLeftOut = nothingLeftOut,
    decisions = { bani: 0n, aside: () => false },
  }: {
    period: string;
    standing: readonly StandingReturn[];
    /** Those and the ones ANAF rejected, which left sums out as well. */
    declared?: readonly StandingReturn[];
    opening: OpeningVat;
    /** VAT the returns filed outside declared and the books hold, unsettled, in a period that is
     * not the company's own (`vatOutsideReturns`): a month's return, booked on its quarter. */
    elsewhere?: readonly { period: string; bani: bigint }[];
    leftOut?: LeftOut;
    paidOf?: LeftOutPaid;
    negativeLeftOut?: LeftOut;
    /** The decisions not outstanding: their VAT the return leaves out, and their items, whose
     * accessories no money paid ahead settles. */
    decisions?: { bani: bigint; aside: (line: VatLine) => boolean };
  },
): Promise<VatBalance> {
  const start = vatPeriodStart(period);
  const later = (settled: string | null) => settled !== null && vatPeriodStart(settled) >= start;
  const before = standing
    .filter((row) => vatPeriodStart(row.period) < start)
    .sort((a, b) => (vatPeriodStart(a.period) < vatPeriodStart(b.period) ? -1 : 1));
  const held = (await vatLines(tx, companyId)).filter(
    (line) =>
      !later(settledPeriod(line.treatmentId, line.subject)) &&
      !later(settledPeriod(line.originTreatment, line.originSubject)),
  );
  const balance = { debts: 0n, assessed: 0n, paid: 0n, negative: 0n, accessories: 0n };
  // The last return that agreed with the accounts had counted every entry before it.
  const agreed = before.findLast(
    (row) => row.preparedAt !== null && !row.summary.balanceDifference,
  );
  const unread = (line: VatLine) =>
    !before.some((row) =>
      row.preparedAt === null
        ? line.date <= (row.submittedOn ?? '')
        : line.postedAt <= row.preparedAt,
    );
  const refunds = before.filter((row) => row.summary.refundRequested);
  /** The return whose refund claims the sum of an item: the first one that asked after its period. */
  const refundOf = (line: VatLine) => {
    const from = settledPeriod(line.originTreatment, line.originSubject);
    return refunds.find((row) => from === null || vatPeriodEnd(from) <= vatPeriodEnd(row.period));
  };
  let claimed = refunds.reduce((sum, row) => sum + whole(row.summary.balances?.R42_2), 0n);
  const made = declared.filter((row) => vatPeriodStart(row.period) < start);
  const excepted = leftOutSums(made, leftOut, held, paidOf);
  const uncarried = uncarriedSums(
    made,
    negativeLeftOut,
    held.filter((line) => !refundOf(line)),
  );
  // By entry: what no return counts of it, what it took of the debts they count and of the
  // decisions (`aside`: of those not outstanding), and the VAT to recover it set against them.
  const entries = new Map<
    string,
    {
      line: VatLine;
      uncounted: bigint;
      counted: bigint;
      assessed: bigint;
      aside: bigint;
      offset: bigint;
    }
  >();
  let annulled = 0n;
  for (const line of held) {
    const kind = parseTag(line.tag)?.kind;
    // A claim the opening carried in is ANAF's to pay: in no later return.
    if (line.account === '4424' && kind === refundRequested) continue;
    const ahead = isPaidAhead(line);
    if (line.account === '4481') {
      if (isVatAccessory(line) && !decisions.aside(line)) balance.accessories -= line.bani;
      continue;
    }
    if (line.account === '4482' && !ahead) continue;
    const entry = entries.get(line.entryId) ?? {
      line,
      uncounted: 0n,
      counted: 0n,
      assessed: 0n,
      aside: 0n,
      offset: 0n,
    };
    entries.set(line.entryId, entry);
    if (ahead) balance.paid += line.bani;
    else if (line.account === '4424') {
      balance.negative += line.bani;
      entry.offset -= line.bani;
      // Paid back, or set against what was owed after the refund was asked for.
      const refund = refundOf(line);
      if (
        refund &&
        line.bani < 0n &&
        (refund.preparedAt === null
          ? line.date > (refund.submittedOn ?? '')
          : line.postedAt > refund.preparedAt)
      ) {
        const old = held
          .filter(
            (other) =>
              other.entryId === line.entryId &&
              other.account === '4423' &&
              refundOf(other) === refund &&
              !isAssessment(other.tag),
          )
          .reduce((sum, { bani }) => sum + bani, 0n);
        const taken = -line.bani - old;
        claimed -= taken > 0n ? taken : 0n;
        entry.offset -= taken > 0n ? taken : 0n;
      }
    } else if (isAssessment(line.tag)) {
      balance.assessed -= line.bani;
      entry.assessed += line.bani;
      if (decisions.aside(line)) entry.aside += line.bani;
      if (line.bani > 0n && line.treatmentId === 'tax.decision') annulled += line.bani;
    } else {
      balance.debts -= line.bani;
      if (
        settledPeriod(line.originTreatment, line.originSubject) !== null ||
        isOpening(line.originTreatment, line.originSubject)
      )
        entry.counted += line.bani;
      else entry.uncounted += line.bani;
      if (line.treatmentId !== 'vat.settle' && !isOpening(line.treatmentId, line.subject)) {
        const offset = held
          .filter(
            (other) =>
              other.entryId === line.entryId && other.account === '4424' && !refundOf(other),
          )
          .reduce((sum, { bani }) => sum - bani, -uncarried.takenBy(line.entryId));
        excepted.above(
          line,
          settledPeriod(line.originTreatment, line.originSubject),
          line.bani - setOffWithin(offset, line.bani),
        );
      }
    }
  }
  const byHand: bigint[] = [];
  const setOff: VatBalance['setOff'] = [];
  for (const { line, uncounted, counted, assessed, aside, offset: all } of entries.values()) {
    const { treatmentId, subject } = line;
    // What it took of a balance rd. 41 left out is a payment: no return counted it.
    const offset = all - uncarried.takenBy(line.entryId);
    if (treatmentId === 'vat.settle' || isOpening(treatmentId, subject)) continue;
    // VAT to recover set against a debt changes no balance: the returns did it themselves.
    const against = setOffWithin(offset, counted);
    const bani = uncounted - (offset - against - least(positive(offset - against), assessed));
    if (
      treatmentId === 'ledger.general' &&
      bani !== 0n &&
      (!agreed || line.postedAt > agreed.preparedAt!)
    )
      byHand.push(bani);
    // A decision that is not outstanding is on no return that would count both.
    const taken = least(positive(offset - against), positive(assessed - aside));
    if (taken > 0n && unread(line))
      setOff.push({ number: line.number, date: line.date, bani: taken });
  }
  if (claimed < 0n) claimed = 0n;
  const own = await vatOf(tx, companyId, period);
  // To pay and to recover apart: VAT paid ahead covers what is owed, never what is to recover.
  let unsettled = 0n;
  const open = (bani: bigint) => {
    if (bani > 0n) unsettled += bani;
    else balance.negative -= bani;
  };
  // A period with a return of its own is counted with it below.
  for (const held of elsewhere)
    if (!before.some((row) => row.period === held.period)) open(held.bani);
  const toSettle: string[] = [];
  // What whole lei left between the returns and the accounts: since the last return that agreed,
  // which says itself what it had left. Money above a debt by the rounding stays on 4482 and shows
  // only beside the next one, so that part is counted from the first return on.
  const rest = BigInt(agreed?.summary.balanceRest ?? 0);
  const rounding = { below: positive(-rest), above: positive(rest) };
  let paidAbove = 0n;
  let since = agreed === undefined;
  if (since && opening.date !== null)
    if (opening.gross > 0n || opening.negative + opening.recoverable > 0n) {
      rounding.below += opening.rounding;
      rounding.above += opening.rounding;
    }
  for (const row of before) {
    if (opening.date !== null && vatPeriodEnd(row.period) < opening.date) continue;
    const held = await unsettledVat(tx, companyId, row.period);
    if (held !== 0n) toSettle.push(row.period);
    open(held);
    if (row.state !== 'outside') {
      const apart = roundingOf(row.period, row.summary, await vatOf(tx, companyId, row.period));
      paidAbove += positive(apart);
      if (since) {
        rounding.below += positive(-apart);
        rounding.above += positive(apart);
      }
    }
    since ||= row === agreed;
  }
  rounding.above += least(paidAbove, positive(balance.paid));
  const left = excepted.left() + (leftOut.get(period) ?? 0n);
  const books = {
    debts: balance.debts,
    assessed: balance.assessed - decisions.bani,
    paid: balance.paid,
    accessories: balance.accessories,
    negative: balance.negative - claimed - uncarried.left() - (negativeLeftOut.get(period) ?? 0n),
    unsettled,
    toSettle,
    own,
    leftOut: left,
    rounding,
    byHand,
    setOff,
    annulled,
  };
  return { ...books, ...coveredBy(books, 0n) };
}

/** What the money paid ahead covers of the VAT owed, and the balance that leaves. `aside`: the
 * debts a person says it did not pay. */
function coveredBy(
  books: Omit<VatBalance, 'ahead' | 'total'>,
  aside: bigint,
): Pick<VatBalance, 'ahead' | 'total'> {
  const owed = books.debts + books.assessed + books.unsettled - books.leftOut;
  // VAT paid ahead of every debt waits for the next one: no row shows it.
  const ahead = least(positive(books.paid - books.accessories), positive(owed - aside));
  return { ahead, total: owed - ahead - books.negative + books.own };
}

/** The balance when a person says that the money paid ahead stays so: it paid none of the debts
 * that raised the doubt (`owed`), nor the accessories. */
export const keptAhead = (books: VatBalance, owed: bigint): VatBalance => {
  const without = { ...books, accessories: 0n };
  return { ...without, ...coveredBy(without, owed) };
};

/** What a return's whole lei took its balance from its own VAT to the ban, signed: never more than
 * its form allows (`d300RoundingBani`). */
export function roundingOf(
  period: string,
  { rows, balances }: Pick<VatReturnSummary, 'rows' | 'balances'>,
  exact: bigint,
) {
  const declared =
    whole(balances?.R41_2) -
    whole(balances?.R42_2) -
    whole(rows?.R35_2) -
    whole(rows?.R36_2) +
    whole(rows?.R38_2);
  const end = vatPeriodEnd(period);
  const most = d300RoundingBani({
    year: Number(end.slice(0, 4)),
    month: Number(end.slice(5, 7)),
  });
  const apart = declared - exact;
  return apart > most ? most : apart < -most ? -most : apart;
}

/** The chargeable VAT the tax entries of a period put on the accounts. */
async function vatOf(tx: Transaction, companyId: string, period: string) {
  const [row] = await tx.all<{ bani: string }>(sql`
    select cast(coalesce(sum(case t.direction when 'output' then t.ledger_bani
      else -t.ledger_bani end), 0) as text) as bani
    from acc_tax_entries t
    where t.company_id = ${companyId} and t.tax = 'VAT' and t.tax_period = ${period}
      and t.exigibility is not null`);
  return BigInt(row!.bani);
}

/** A state in which a return and the accounts rightly differ, as a person reads it. */
export interface NamedDifference {
  bani: bigint;
  text: string;
  /** What the next return starts from, with its reason: the others are read from the books again. */
  lasting?: { bani: bigint; reason: string };
}

/** On which side of the books a return stands, and by how much. */
export const besideBooks = (bani: bigint) =>
  `este mai ${bani < 0n ? 'mic' : 'mare'} decât registrele cu ${lei(abs(bani))} lei`;

/** The known reasons a return's balance (declared less books) stands apart from the accounts'. */
export function knownDifferences({
  books,
  outside,
  ahead,
  previous,
  stated,
  extinguished,
  uncarried,
}: {
  books: VatBalance;
  outside: readonly OutsideVat[];
  /** Paid above all that the returns carry. */
  ahead: bigint;
  previous: VatReturnSummary | undefined;
  /** What a person says is unpaid of the return before, less what the books show of it. */
  stated: bigint | null;
  /** Of the opening's debt, what entries closed that a person says extinguished it. */
  extinguished: bigint;
  /** Of the opening's VAT to recover nobody itemized, what the person did not carry forward. */
  uncarried: bigint;
}): NamedDifference[] {
  const known: NamedDifference[] = [];
  // Money that waits on 4482 is in neither balance: what it paid above the accounts' debts makes no
  // difference until it covers one.
  let waiting = books.paid - books.ahead;
  const showing = (bani: bigint) => {
    const hidden = least(positive(bani), waiting);
    waiting -= hidden;
    return bani - hidden;
  };
  const spent = showing(ahead);
  const before = lastingOf(previous);
  if (before)
    known.push({
      bani: showing(before.bani),
      text: `diferența de ${lei(abs(before.bani))} lei, în ${before.bani < 0n ? 'minus' : 'plus'} față de registre, era și în decontul precedent: ${before.reason}`,
      lasting: before,
    });
  for (const item of outside) {
    const apart = item.compared ? apartFromBooks(item) : 0n;
    if (apart !== 0n)
      known.push({
        bani: showing(apart),
        text: `decontul pentru ${periodName(item.period)}, depus în afara xFactura, ${besideBooks(apart)}`,
      });
  }
  if (stated !== null)
    known.push({
      bani: stated,
      text: 'suma rămasă neachitată din decontul precedent este cea indicată de o persoană',
      lasting: { bani: stated, reason: 'suma neachitată a fost indicată de o persoană' },
    });
  // A decision a return took off VAT to recover, then taken back: nobody paid it.
  const annulled = least(spent, books.annulled);
  if (annulled > 0n)
    known.push({
      bani: annulled,
      text: `${lei(annulled)} lei din TVA de recuperat au stins, într-un decont anterior, o diferență stabilită prin decizie care a fost apoi anulată, și trec asupra următoarei datorii`,
    });
  if (spent > annulled)
    known.push({
      bani: spent - annulled,
      text: `${lei(spent - annulled)} lei din TVA plătită depășesc soldul decontului precedent și trec asupra următoarei datorii`,
    });
  if (extinguished > 0n)
    known.push({
      bani: -extinguished,
      text: `${lei(extinguished)} lei din TVA preluată la deschidere sunt stinși, după cum a indicat o persoană, prin note care nu sunt plăți`,
    });
  if (uncarried > 0n)
    known.push({
      bani: uncarried,
      text: `${lei(uncarried)} lei din TVA de recuperat preluată la deschidere (4424) nu sunt în suma reportată din decontul precedent și nu sunt defalcați`,
      lasting: {
        bani: uncarried,
        reason: 'TVA de recuperat preluată la deschidere (4424), nedefalcată și nereportată',
      },
    });
  const hand = books.byHand.reduce((sum, bani) => sum + bani, 0n);
  if (hand !== 0n)
    known.push({
      bani: hand,
      text: `notele scrise de o persoană pe 4423 sau 4424 mută soldul din conturi cu ${lei(abs(hand))} lei spre ${hand > 0n ? 'recuperare' : 'plată'}, iar niciun decont nu cuprinde suma`,
    });
  return known;
}

/** The difference a return leaves to the next one, in bani, with its reason. */
export function lastingOf(summary: VatReturnSummary | undefined) {
  const bani = (figure: string) => BigInt(figure.replace('.', ''));
  const { balanceDifference: shown, balanceKept: kept } = summary ?? {};
  if (shown?.lasting) return { bani: bani(shown.lasting), reason: shown.cause ?? shown.reason };
  return kept ? { bani: bani(kept.lasting), reason: kept.reason } : null;
}

/** Whether whole lei alone make a difference. */
export const withinRounding = (difference: bigint, { below, above }: VatBalance['rounding']) =>
  difference >= -below && difference <= above;

/** Which of the known reasons make a difference, to the leu, or null when none do. */
export function explained(
  difference: bigint,
  known: readonly NamedDifference[],
  rounding: VatBalance['rounding'],
): NamedDifference[] | null {
  const reasons = known.filter(({ bani }) => bani !== 0n);
  const sum = (some: readonly NamedDifference[]) => some.reduce((all, { bani }) => all + bani, 0n);
  let sets: NamedDifference[][] = [[]];
  for (const reason of reasons.slice(0, 12)) sets = sets.flatMap((set) => [set, [...set, reason]]);
  const exact = [reasons, ...sets.sort((a, b) => a.length - b.length)].find(
    (set) => set.length && withinRounding(difference - sum(set), rounding),
  );
  return exact ?? null;
}

/** What makes up the figure of the books, for a person to check line by line. */
export function vatBalanceText(books: VatBalance) {
  const part = (bani: bigint, sign: '+' | '-', text: string) => {
    if (bani === 0n) return [];
    const minus = bani < 0n === (sign === '+');
    return [`${minus ? 'minus' : 'plus'} ${lei(abs(bani))} lei ${text}`];
  };
  const parts = [
    ...part(books.own, '+', 'TVA a perioadei'),
    ...part(books.debts, '+', 'TVA de plată din perioadele precedente (4423)'),
    ...part(books.assessed, '+', 'diferențe stabilite prin decizie (4423)'),
    ...part(books.unsettled, '+', 'TVA de plată declarată, dar neregularizată (4427 și 4426)'),
    ...part(books.leftOut, '-', 'TVA lăsată în afara rândului 38'),
    ...part(
      books.negative,
      '-',
      books.negative > 0n
        ? 'TVA de recuperat (4424, 4426)'
        : 'TVA rambursată sau compensată peste cea de recuperat (4424)',
    ),
    ...part(books.ahead, '-', 'TVA plătită în avans (4482)'),
  ];
  return parts.join(', ').replace(/^plus /, '') || 'niciun sold';
}
