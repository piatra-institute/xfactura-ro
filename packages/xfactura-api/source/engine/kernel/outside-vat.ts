import { and, eq, sql } from 'drizzle-orm';
import { hashOf } from 'xfactura-core/hash';
import { type JsonValue, type Loaded, type ReadSetEntry } from 'xfactura-core/kernel';
import { divRound, formatMoney, parseMoney } from 'xfactura-core/money';
import { d300PrintedRow, d300RoundingBani } from 'xfactura-core/ro/declarations/d300';
import {
  facilityBegan,
  leftOutSumsText,
  leiInWords,
  theLei,
  theNegativeVat,
  theUnpaidVat,
} from 'xfactura-core/ro/declarations/questions';
import {
  parseTag,
  refundRequested,
  taxOpeningCorrection,
  taxOpeningTreatment,
  undistributedTag,
  vatPaidAheadTag,
  type VatDecisionAnswer,
} from 'xfactura-core/ro/taxaccount';
import { nextVatPeriod, vatPeriodStanding } from 'xfactura-core/ro/vat-regularization';
import { vatPeriodEnd, vatPeriodStart } from 'xfactura-core/ro/treatments/vat-settlement';
import { addDays, type LocalDate } from 'xfactura-core/time';
import type { Transaction } from '../db/database';
import { fiscalYears } from '../db/schema';
import { amountLabel, periodName } from './work-names';
import { loadState } from './state';
import { entryStands } from './ledger';
import {
  contradictedMessage,
  leftOutBefore,
  filedCarriedQuestion,
  sumsLeftOut,
  openingVat,
  standingVatReturns,
  inForce,
  type CarriedPart,
  type ConfirmedDifference,
  type StandingReturn,
} from './vat-returns';
import { declaredRanges, periodVat, type HeldRange } from './period-vat';
import type { VatAdjustmentWorkItem } from './work';

export type { HeldRange };

const lei = (bani: bigint) => formatMoney(bani, 'RON');
const abs = (bani: bigint) => (bani < 0n ? -bani : bani);
const least = (a: bigint, b: bigint) => (a < b ? a : b);
const positive = (bani: bigint) => (bani > 0n ? bani : 0n);
/** Of what an entry set off, the part on one of its lines: both negative where it takes one back. */
export const setOffWithin = (offset: bigint, bani: bigint) =>
  bani > 0n ? least(positive(offset), bani) : -least(positive(-offset), -bani);

/** A VAT return filed outside the engine beside the books of its period, in bani: positive to pay,
 * negative to recover. */
export interface OutsideVat {
  period: string;
  answerId: string;
  /** Whether the person said the books hold all it declares; null when nobody did. */
  booksComplete: boolean | null;
  /** Null while its figures are not recorded, here or for the return before it, or while it is
   * asked whether it carried the sums left out here (`sums.carried` null). */
  compared: {
    /** The payable less the negative balance (rd. 44 less rd. 45 of the 2026 form). */
    filed: bigint;
    /** The period's VAT and what the return before it, or the opening, brings to it. */
    books: bigint;
    /** `filed` less `books`: none within the return's own rounding. */
    difference: bigint;
    beyondRounding: boolean;
  } | null;
  /** The sums the return prepared here left out, in whole lei, and whether the one filed carried
   * them. */
  sums: {
    unpaid?: string;
    negative?: string;
    carried: boolean | null;
    /** Whether a person said it, and not the books alone. */
    stated: boolean;
    part: StandingReturn['part'];
    /** Left out as the difference a person confirmed (`compared` still holds it). */
    asConfirmed: boolean;
  } | null;
  /** The state that bears on them, where no return prepared here left them out. */
  facility: StandingReturn['underFacility'];
  /** The question a person has to answer about them; null when there is none. */
  asked: ReturnType<typeof filedCarriedQuestion> | null;
  /** Why a person said the difference is right, on a return that stands. */
  confirmed: string | null;
  /** The periods whose VAT `books` holds: its own, and those that are not the company's own and
   * hold operations of its days. */
  declares: readonly HeldRange[];
}

/**
 * The VAT returns filed outside the engine beside the books, the earliest first: rd. 44 less rd. 45
 * of each against the VAT booked in its period with what it carried in. Operations booked in a period
 * that is not the company's own, before `vat.period` said so, count in the return of their days. A difference is VAT the
 * return declares and the books do not hold yet, or VAT the books hold and no return declares:
 * both would pass in silence into the next return. The periods before the books began are left out.
 */
export async function outsideVat(
  tx: Transaction,
  companyId: string,
  /** The ranges a late registration declares in the first return after it (`lateCoverage`). */
  late: readonly { from: string; until: string }[],
  /** Only the periods that ended before this day. */
  before?: LocalDate,
  /** What a person confirms for the return in work. */
  given: readonly ConfirmedDifference[] = [],
): Promise<{ returns: OutsideVat[]; read: ReadSetEntry }> {
  const declared = await standingVatReturns(tx, companyId, { rejected: true, confirmed: given });
  const standing = declared.filter(inForce);
  const opening = await openingVat(tx, companyId);
  const [year] = await tx
    .select({ from: sql<string | null>`min(${fiscalYears.from})` })
    .from(fiscalYears)
    .where(and(eq(fiscalYears.companyId, companyId), eq(fiscalYears.kind, 'financial')));
  const began = opening.date ?? year?.from ?? null;
  const { loaded: company } = await loadState(tx, companyId, { profile: true });
  const outside = standing
    .filter(({ state }) => state === 'outside')
    .filter(({ period }) => began === null || vatPeriodEnd(period) > began)
    .map((row) => ({ ...row, end: vatPeriodStanding(company, row.period).end }))
    .filter(({ end }) => before === undefined || end < before)
    .sort((a, b) => (a.end < b.end ? -1 : 1));
  const returns: OutsideVat[] = [];
  if (outside.length) {
    const states = await decisionStates(tx, companyId);
    // A period filed outside itself keeps its VAT; one of the company's own has its own return.
    const declares = new Map(
      outside.map(({ period }) => [period, declaredRanges(company, period, standing)]),
    );
    const { loaded } = await loadState(tx, companyId, {
      taxPeriods: [...new Set([...declares.values()].flat().map((range) => range.period))].map(
        (period) => ({ tax: 'VAT', period }),
      ),
      profile: true,
    });
    const confirmed = standing.flatMap((row) => row.summary.outsideDifferences ?? []);
    for (const row of outside) {
      const { balances } = row.summary;
      const eve = addDays(vatPeriodStart(row.period), -1);
      const previous = standing.find(
        ({ period }) => vatPeriodStanding(company, period).end === eve,
      );
      const first = opening.date !== null && vatPeriodStart(row.period) <= opening.date;
      const answer = {
        period: row.period,
        answerId: row.answerId!,
        booksComplete: row.booksComplete,
        declares: declares.get(row.period)!,
        sums: row.filedSums && {
          ...sumsLeftOut(row.summary),
          carried: row.filedSums === 'unknown' ? null : row.filedSums === 'carried',
          stated: row.stated,
          part: row.part,
          asConfirmed: row.asConfirmed,
        },
        facility: row.underFacility,
        asked: row.filedSums === 'unknown' ? filedCarriedQuestion(row) : null,
      };
      if (!balances || previous?.summary.unstated || row.filedSums === 'unknown') {
        returns.push({ ...answer, compared: null, confirmed: null });
        continue;
      }
      const own = answer.declares.reduce((sum, range) => sum + periodVat(loaded, range, late), 0n);
      const { least, most } = await carriedInto(tx, companyId, {
        period: row.period,
        aside: setAside(states, filingDay(row)),
        filedOn: row.submittedOn!,
        previous,
        opening: first ? opening : null,
        // A difference confirmed as such stays one, for the return that seals it.
        standing: row.asConfirmed
          ? standing.filter((other) => other.period !== row.period)
          : standing,
        declared,
        company,
        opened: opening.date,
      });
      const filed = BigInt((balances.R41_2 ?? 0) - (balances.R42_2 ?? 0)) * 100n;
      // Where the opening leaves a range, the books are taken where they come nearest the return.
      const wanted = filed - own;
      const carried = wanted < least ? least : wanted > most ? most : wanted;
      const difference = wanted - carried;
      const end = vatPeriodEnd(row.period);
      const rounding = d300RoundingBani({
        year: Number(end.slice(0, 4)),
        month: Number(end.slice(5, 7)),
      });
      returns.push({
        ...answer,
        compared: {
          filed,
          books: own + carried,
          difference,
          beyondRounding: abs(difference) > rounding,
        },
        confirmed:
          confirmed.find(
            (item) => item.period === row.period && BigInt(item.difference) === difference,
          )?.reason ?? null,
      });
    }
  }
  return {
    returns,
    read: {
      kind: 'taxPeriod',
      id: `VAT|outside|${before ?? 'all'}`,
      version: hashOf(
        returns.map(({ answerId, compared, facility, sums }) => ({
          answerId,
          ...(facility ? { sums } : {}),
          difference: compared && String(compared.difference),
        })),
      ),
    },
  };
}

/** The period whose VAT an entry settles, null for any other entry. */
export const settledPeriod = (treatmentId: string | null, subject: string | null) =>
  treatmentId === 'vat.settle' ? subject!.split(':')[1]! : null;

/** What books on 4423 VAT that no D300 declares, each item with its own return and its own payment:
 * the consumer states' VAT under the Union scheme (D398, art. 315), also when the sale was in lei,
 * and the VAT of a buyer not registered under art. 316 (D301, art. 324 alin. (2)). */
const otherReturns = ['invoices.euConsumer', 'invoices.crossBorder'] as const;
/** Of these, the VAT paid in lei into the account of the D300's: a payment of VAT may be its. */
const specialReturn = 'invoices.crossBorder';

/** A line of the VAT a D300 declares (`otherReturns` aside), on what is owed (4423), to recover (4424),
 * accessories (4481) or a payment not distributed (4482), in lei, with what opened its item and what booked it: for a storno, what it takes back. */
export interface VatLine {
  item: string;
  account: string;
  /** Debit less credit. */
  bani: bigint;
  entryId: string;
  number: number;
  /** The entry a storno takes back. */
  reverses: string | null;
  postedAt: string;
  date: string;
  treatmentId: string;
  subject: string;
  tag: string | null;
  due: string | null;
  originTreatment: string;
  originSubject: string;
  /** What the payment that opened it was for (`tax.pay`). */
  paidTo: string | null;
}

export async function vatLines(
  tx: Transaction,
  companyId: string,
  through?: string,
  /** With the VAT of the D301 as well. */
  special = false,
): Promise<VatLine[]> {
  const rows = await tx.all<Omit<VatLine, 'bani'> & { bani: string }>(sql`
    select o.id as item, substr(o.control_account, 1, 4) as account,
      cast(case l.side when 'D' then l.bani else -l.bani end as text) as bani,
      e.id as entryId, e.number, re.id as reverses, e.created_at as postedAt, e.date,
      coalesce(rp.treatment_id, p.treatment_id) as treatmentId,
      coalesce(rp.subject_key, p.subject_key) as subject,
      (select ol.item from acc_lines ol where ol.company_id = o.company_id
        and ol.entry_id = o.origin_entry_id and ol.open_item_id = o.id limit 1) as tag,
      o.due_date as due, op.treatment_id as originTreatment, op.subject_key as originSubject,
      (select json_extract(v.input_json, '$.to') from acc_proposal_versions v
        where v.company_id = op.company_id and v.proposal_id = op.id
          and v.version = oe.version and op.treatment_id = 'tax.pay'
        ) as paidTo
    from acc_open_items o
    join acc_lines l on l.company_id = o.company_id and l.open_item_id = o.id
    join acc_entries e on e.company_id = l.company_id and e.id = l.entry_id
    join acc_proposals p on p.company_id = e.company_id and p.id = e.proposal_id
    join acc_entries oe on oe.company_id = o.company_id and oe.id = o.origin_entry_id
    join acc_proposals op on op.company_id = oe.company_id and op.id = oe.proposal_id
    left join acc_entries re on p.treatment_id = 'ledger.reverse'
      and re.company_id = e.company_id and re.id = substr(p.subject_key, 9)
    left join acc_proposals rp on rp.company_id = re.company_id and rp.id = re.proposal_id
    where o.company_id = ${companyId} and o.currency = 'RON'
      and substr(o.control_account, 1, 4) in ('4423', '4424', '4481', '4482')
      and op.treatment_id not in (${sql.join(
        otherReturns.filter((id) => !special || id !== specialReturn).map((id) => sql`${id}`),
        sql`, `,
      )})
      ${through === undefined ? sql`` : sql`and e.date <= ${through}`}
    order by e.seq, l.line_no`);
  return rows.map((row) => ({ ...row, number: Number(row.number), bani: BigInt(row.bani) }));
}

export const isAssessment = (tag: string | null) =>
  tag !== null && tag.startsWith('taxaccount:vat:') && tag.endsWith(':assessment');
export const isOpening = (treatmentId: string, subject: string) =>
  treatmentId === taxOpeningTreatment ||
  treatmentId === taxOpeningCorrection ||
  (treatmentId === 'ledger.general' && subject.startsWith('opening:'));

/** Whether an item is VAT paid ahead of what the books owe: what a payment of VAT left on 4482, or
 * the opening's, itemized as VAT. */
export const isPaidAhead = (line: VatLine) =>
  line.account === '4482'
    ? (line.tag === undistributedTag && line.paidTo === 'vat') || line.tag === vatPaidAheadTag
    : line.account === '4423' && parseTag(line.tag)?.kind === 'overpaid';
/** Whether an item is interest or a penalty on VAT. */
export const isVatAccessory = (line: VatLine) =>
  line.account === '4481' && parseTag(line.tag)?.type === 'vat';

/** The decision's document that opened an item, null for any other item. */
export const decisionOf = (line: VatLine) =>
  line.originTreatment === 'tax.decision' ? line.originSubject.replace(/^document:/, '') : null;

/** What a person last said of a decision that is, or was, not outstanding (`vat.decision`). */
export type DecisionState = Extract<VatDecisionAnswer, { outstanding: false }> & {
  answerId: string;
};
/** What people said of the decisions, by document: null for one they said is outstanding. */
export type DecisionStates = ReadonlyMap<string, DecisionState | null>;

export async function decisionStates(tx: Transaction, companyId: string): Promise<DecisionStates> {
  const rows = await tx.all<{ id: string; answerId: string; value: string }>(sql`
    select q.subject_id as id, r.id as answerId, r.value_json as value
    from acc_questions q
    join acc_question_answers r on r.company_id = q.company_id and r.question_id = q.id
    where q.company_id = ${companyId} and q.kind = 'vat.decision' and q.subject_kind = 'document'
    order by coalesce(r.engine_at, 0), q.id, r.seq`);
  return new Map(
    rows.map(({ id, answerId, value }) => {
      const answer = JSON.parse(value) as VatDecisionAnswer;
      return [id, answer.outstanding ? null : { ...answer, answerId }];
    }),
  );
}

/** When a return is filed, for what is outstanding then: the day it was, or for one still to be
 * prepared the last day it is due, for which every state a person gave has begun. */
export type FilingDay = { on: LocalDate } | { by: LocalDate };
export const filingDay = (row: Pick<StandingReturn, 'period' | 'submittedOn'>): FilingDay => ({
  on: (row.submittedOn as LocalDate | null) ?? vatPeriodEnd(row.period),
});

/** The state that keeps a sum a decision established off a return's rd. 39, null where the sum is
 * outstanding on the day of the filing (instructions of rd. 39, OPANAF nr. 174/2026). */
const stateOf = (states: DecisionStates, id: string | null, filed: FilingDay) => {
  const state = id === null ? null : states.get(id);
  if (!state) return null;
  const day = 'on' in filed ? filed.on : filed.by;
  const begun = 'by' in filed || state.from <= day;
  return begun && (state.until === undefined || state.until > day) ? state : null;
};
/** Whether an item is of a decision not outstanding for a return. */
export const setAside = (states: DecisionStates, filed: FilingDay) => (line: VatLine) =>
  stateOf(states, decisionOf(line), filed) !== null;

/** Whether a return left a decision's item out of its rd. 39 as not outstanding. */
const leftAside = (states: DecisionStates, row: StandingReturn, line: VatLine) =>
  row.state === 'outside'
    ? setAside(states, filingDay(row))(line)
    : (row.summary.decisionsLeftOut?.some((item) => item.documentId === decisionOf(line)) ?? false);

/** The VAT differences of decisions that a period's return leaves out of its rd. 39, in bani. */
export interface DecisionsAside {
  bani: bigint;
  /** `paid`: what payments settled of it, and of its accessories, in the books since the state
   * began. */
  decisions: {
    documentId: string;
    bani: bigint;
    paid: bigint;
    /** What put that money there: payments, distributions of what an earlier payment left. A
     * payment whose excess was distributed since cannot be reversed before that distribution. */
    by: { payment: boolean; distribution: boolean };
    /** What the last return before said was paid of it, as a person confirmed. */
    confirmed: bigint;
    state: DecisionState;
  }[];
  /** The decisions the return holds that nobody spoke of. */
  unasked: string[];
}
/** What puts money on a debt by the legal order. */
const payments: readonly string[] = ['tax.pay', 'tax.distribute'];

export async function decisionsAside(
  tx: Transaction,
  companyId: string,
  {
    period,
    filed,
    states,
    standing,
    taken,
  }: {
    period: string;
    filed: FilingDay;
    states: DecisionStates;
    standing: readonly StandingReturn[];
    /** What the returns' negative balances took of the decisions still open, by item (`takenOf`). */
    taken: ReadonlyMap<string, bigint>;
  },
): Promise<DecisionsAside> {
  const before = standing
    .filter((row) => vatPeriodStart(row.period) < vatPeriodStart(period))
    .sort((a, b) => (vatPeriodStart(a.period) < vatPeriodStart(b.period) ? -1 : 1));
  const confirmed = (documentId: string) =>
    parseMoney(
      before
        .flatMap((row) => row.summary.decisionsLeftOut ?? [])
        .findLast((item) => item.documentId === documentId)?.paid ?? '0.00',
      'RON',
    );
  type Item = { line: VatLine; bani: bigint; paid: bigint; entries: Map<string, bigint> };
  const items = new Map<string, Item>();
  // An entry's sum on the item less what its storno took back.
  const add = (entries: Map<string, bigint>, { entryId, reverses, bani }: VatLine) => {
    const id = reverses ?? entryId;
    entries.set(id, (entries.get(id) ?? 0n) + bani);
  };
  const lines = await vatLines(tx, companyId);
  const treatments = new Map(lines.map((line) => [line.entryId, line.treatmentId]));
  // The payments whose sum left on 4482 a distribution has used, by what is used of it.
  const openedBy = new Map<string, string>();
  const used = new Map<string, bigint>();
  for (const line of lines) {
    if (line.account !== '4482') continue;
    if (!openedBy.has(line.item)) openedBy.set(line.item, line.entryId);
    const payment = openedBy.get(line.item)!;
    if (line.treatmentId === 'tax.distribute')
      used.set(payment, (used.get(payment) ?? 0n) - line.bani);
  }
  for (const line of lines) {
    const assessed = line.account === '4423' && isAssessment(line.tag);
    if (!assessed && !isVatAccessory(line)) continue;
    const item = items.get(line.item) ?? { line, bani: 0n, paid: 0n, entries: new Map() };
    items.set(line.item, item);
    if (assessed) item.bani -= line.bani;
    const state = stateOf(states, decisionOf(line), filed);
    if (state && payments.includes(line.treatmentId) && line.date >= state.from) {
      item.paid += line.bani;
      add(item.entries, line);
    }
  }
  const aside = new Map<string, DecisionsAside['decisions'][number]>();
  const unasked = new Set<string>();
  for (const { line, bani, paid, entries } of items.values()) {
    const part = least(taken.get(line.item) ?? 0n, positive(bani));
    const documentId = decisionOf(line);
    if (documentId === null) continue;
    const left = positive(bani) - part;
    const state = stateOf(states, documentId, filed);
    if (!state) {
      if (left > 0n && !states.has(documentId)) unasked.add(documentId);
      continue;
    }
    if (left === 0n && paid <= 0n) continue;
    const known = aside.get(documentId) ?? {
      documentId,
      bani: 0n,
      paid: 0n,
      by: { payment: false, distribution: false },
      confirmed: confirmed(documentId),
      state,
    };
    known.bani += left;
    known.paid += positive(paid);
    for (const [entryId, sum] of entries) {
      if (sum <= 0n) continue;
      if (treatments.get(entryId) === 'tax.pay') known.by.payment = true;
      if (treatments.get(entryId) === 'tax.distribute' || (used.get(entryId) ?? 0n) > 0n)
        known.by.distribution = true;
    }
    aside.set(documentId, known);
  }
  const decisions = [...aside.values()];
  return {
    bani: decisions.reduce((sum, item) => sum + item.bani, 0n),
    decisions,
    unasked: [...unasked],
  };
}

/** VAT paid ahead beside a debt that money may have paid: the books do not say. */
export interface UnplacedVat {
  bani: bigint;
  /** Where the money is: on 4482, or on a debt of VAT the returns had taken off VAT to recover. */
  on: '4482' | '4423';
  /** The accounts that hold it: VAT paid in excess before an itemized opening stays on 4423. */
  held: string[];
  /** The debts that raise the doubt, in bani. */
  doubts: { what: 'assessed' | 'accessory' | 'opening' | 'special'; bani: bigint }[];
  /** The decisions among them, by document. */
  decisions: string[];
  /** What it settles, as the lines of a note on the open items: the VAT a return already counted
   * it for, then those debts. */
  note: { account: string; side: 'D' | 'C'; amount: string; openItem: string }[];
}

const decisionsIn = (lines: readonly VatLine[]) => [
  ...new Set(lines.flatMap((line) => decisionOf(line) ?? [])),
];

/**
 * VAT paid ahead (4482) beside a decision on VAT, or accessories of VAT, still open: a decision
 * booked after the money that paid it. On the first return kept here (`first`), beside a debt of
 * the opening too, and VAT of a D301, which no D300 shows. A decision not outstanding (`aside`)
 * raises no doubt. Null when nothing is in doubt. `rounding`: what whole lei leave
 * there. `unread`: what no return has counted yet (`owedByReturns`), null before any.
 */
export async function unplacedVat(
  tx: Transaction,
  companyId: string,
  {
    first,
    rounding,
    before,
    unread,
    aside,
  }: {
    first: boolean;
    rounding: bigint;
    before: string;
    unread: bigint | null;
    aside: (line: VatLine) => boolean;
  },
): Promise<UnplacedVat | null> {
  const items = new Map<string, { line: VatLine; bani: bigint }>();
  for (const line of await vatLines(tx, companyId, undefined, true)) {
    if (aside(line)) continue;
    const known = items.get(line.item);
    items.set(line.item, { line: known?.line ?? line, bani: (known?.bani ?? 0n) + line.bani });
  }
  const rows = [...items.values()];
  const paid = rows.filter(({ line, bani }) => bani > 0n && isPaidAhead(line));
  const bani = paid.reduce((sum, row) => sum + row.bani, 0n);
  const owed = rows.filter(({ line, bani: left }) => left < 0n && !isPaidAhead(line));
  const doubt = ({ line }: { line: VatLine }): UnplacedVat['doubts'][number]['what'] | null =>
    isVatAccessory(line)
      ? 'accessory'
      : line.account !== '4423'
        ? null
        : line.originTreatment === specialReturn
          ? 'special'
          : isAssessment(line.tag)
            ? 'assessed'
            : first && isOpening(line.originTreatment, line.originSubject)
              ? 'opening'
              : null;
  const doubts = owed.flatMap((row) => {
    const what = doubt(row);
    return what ? [{ what, bani: -row.bani }] : [];
  });
  if (bani <= rounding || !doubts.length) return null;
  // The debts booked after the money, principal before accessories, then VAT by its due date.
  const age = (row: { line: VatLine }) => {
    const what = doubt(row);
    return `${what === 'accessory' ? 1 : what ? 0 : 2}${row.line.due ?? row.line.date}`;
  };
  const debts = owed
    .filter((row) => {
      const settled = settledPeriod(row.line.originTreatment, row.line.originSubject);
      return (
        doubt(row) !== null ||
        (row.line.account === '4423' && (!settled || vatPeriodStart(settled) < before))
      );
    })
    .sort((a, b) => (age(a) < age(b) ? -1 : 1));
  const note: UnplacedVat['note'] = [];
  let rest = bani;
  const settle = (rows: typeof debts, most: bigint) => {
    for (const { line, bani: left } of rows) {
      const part = least(-left, most);
      if (part <= 0n) continue;
      note.push({ account: line.account, side: 'D', amount: lei(part), openItem: line.item });
      most -= part;
      rest -= part;
    }
  };
  // What a return already counted as paid of the VAT stays on the VAT.
  const counted = unread === null ? 0n : positive(bani - positive(unread));
  settle(
    debts.filter((row) => doubt(row) === null),
    counted,
  );
  settle(
    debts.filter((row) => doubt(row) !== null),
    rest,
  );
  let taken = bani - rest;
  for (const { line, bani: left } of paid) {
    const part = left < taken ? left : taken;
    if (part <= 0n) continue;
    note.push({ account: line.account, side: 'C', amount: lei(part), openItem: line.item });
    taken -= part;
  }
  return {
    bani,
    on: '4482',
    held: [...new Set(paid.map(({ line }) => line.account))].sort().reverse(),
    doubts,
    decisions: decisionsIn(owed.map(({ line }) => line)),
    note,
  };
}

/**
 * A payment above what the returns had to pay (`ahead`) beside accessories of VAT still open. The
 * books show it on the VAT of a month whose debt a later return had already taken off VAT to
 * recover, so nothing stays on 4482: it may be the accessories that were paid. The note takes it
 * off the debts the last payments settled, less what paid a sum left out of rd. 38 (`leftOutTaken`).
 */
export async function unplacedAccessory(
  tx: Transaction,
  companyId: string,
  ahead: bigint,
  aside: (line: VatLine) => boolean,
  leftOutTaken: ReadonlyMap<string, bigint>,
): Promise<UnplacedVat | null> {
  const accessories = new Map<string, bigint>();
  const lines: VatLine[] = [];
  const paid = new Map<string, bigint>();
  for (const line of await vatLines(tx, companyId)) {
    if (isVatAccessory(line)) {
      if (aside(line)) continue;
      lines.push(line);
      accessories.set(line.item, (accessories.get(line.item) ?? 0n) - line.bani);
    } else if (line.account === '4423' && !isAssessment(line.tag) && !isPaidAhead(line))
      if (line.treatmentId !== 'vat.settle' && !isOpening(line.treatmentId, line.subject)) {
        const before = paid.get(line.item) ?? 0n;
        // The latest payment last.
        paid.delete(line.item);
        paid.set(line.item, before + line.bani);
      }
  }
  for (const [item, bani] of paid) paid.set(item, bani - (leftOutTaken.get(item) ?? 0n));
  const owed = [...accessories.values()].reduce((sum, bani) => sum + positive(bani), 0n);
  const most = [...paid.values()].reduce((sum, bani) => sum + positive(bani), 0n);
  const bani = least(ahead, least(owed, most));
  if (bani <= 0n) return null;
  const note: UnplacedVat['note'] = [];
  const share = (items: Iterable<[string, bigint]>, account: string, side: 'D' | 'C') => {
    let rest = bani;
    for (const [openItem, has] of items) {
      const part = least(positive(has), rest);
      if (part <= 0n) continue;
      note.push({ account, side, amount: lei(part), openItem });
      rest -= part;
    }
  };
  share(accessories, '4481', 'D');
  share([...paid].reverse(), '4423', 'C');
  return {
    bani: ahead,
    on: '4423',
    held: ['4423'],
    doubts: [{ what: 'accessory', bani: owed }],
    decisions: decisionsIn(lines.filter((line) => (accessories.get(line.item) ?? 0n) > 0n)),
    note,
  };
}

/** What the opening holds on 4482 that nobody itemized, in bani: the tax it was paid for is not
 * known. */
export async function openingPaid(tx: Transaction, companyId: string) {
  let bani = 0n;
  for (const line of await vatLines(tx, companyId))
    if (
      line.account === '4482' &&
      line.tag === null &&
      isOpening(line.originTreatment, line.originSubject)
    )
      bani += line.bani;
  return bani;
}

/**
 * The VAT owed that the opening and the decisions left, in bani: of the opening, by obligation
 * and period (`payable`) or not itemized; `assessed`, the differences a decision established
 * (rd. 39), less those not outstanding (`aside`). `through` reads the books as of a day.
 */
async function openingAndAssessed(
  tx: Transaction,
  companyId: string,
  through: string,
  aside: (line: VatLine) => boolean,
) {
  const owed = new Map<string, { line: VatLine; bani: bigint }>();
  for (const line of await vatLines(tx, companyId, through)) {
    if (line.account !== '4423') continue;
    const known = owed.get(line.item);
    owed.set(line.item, { line, bani: (known?.bani ?? 0n) - line.bani });
  }
  let payable = 0n;
  let assessed = 0n;
  let unitemized = 0n;
  const decided: string[] = [];
  for (const { line, bani } of owed.values()) {
    if (bani <= 0n) continue;
    if (isAssessment(line.tag)) {
      if (aside(line)) continue;
      assessed += bani;
      decided.push(line.item);
    } else if (line.originTreatment === 'ledger.general') {
      if (isOpening(line.originTreatment, line.originSubject)) unitemized += bani;
    } else if (isOpening(line.originTreatment, line.originSubject)) payable += bani;
  }
  return { payable, assessed, unitemized, decided };
}

export type { StandingReturn };

/** Whether a return was prepared, or outside filed, once an entry was in the books. */
const read = (row: StandingReturn, line: VatLine) =>
  row.state === 'outside'
    ? row.submittedOn !== null && line.date <= row.submittedOn
    : line.postedAt <= row.preparedAt!;

/** What each return left out of its rd. 38 though the books still owe it, in bani by its period: a
 * debt under a payment facility, or entered in the table of the creditors (instructions of
 * rd. 38, OPANAF nr. 174/2026). */
export type LeftOut = ReadonlyMap<string, bigint>;
export const nothingLeftOut: LeftOut = new Map();

/** A payment of a debt a return carried in part: nothing in the books says which part it paid. */
export interface PaidInPart {
  /** The return that left the other part out. */
  period: string;
  entryId: string;
  openItem: string;
  number: number;
  date: string;
  /** In bani: the payment, and what was still owed of each part when it was paid. */
  paid: bigint;
  leftOut: bigint;
  carried: bigint;
  /** No facility bears on the return: nothing orders the two parts. */
  noFacility: boolean;
}

/** Of a payment, what a person said paid the part left out (`vat.leftOutPaid`), in bani by
 * `partKey`. */
export type LeftOutPaid = ReadonlyMap<string, bigint>;
const partKey = (period: string, entryId: string, openItem: string) =>
  `${period}/${entryId}/${openItem}`;

/** The question which part of a debt a payment extinguished. */
export const leftOutPaidQuestion = (part: PaidInPart) => ({
  kind: 'vat.leftOutPaid',
  subject: { kind: 'vatPeriod', id: part.period },
  params: {
    entryId: part.entryId,
    openItem: part.openItem,
    number: part.number,
    date: part.date,
    paid: lei(part.paid),
    leftOut: lei(part.leftOut),
    carried: lei(part.carried),
    ...(part.noFacility ? { noFacility: true as const } : {}),
  },
});

/** The latest answers to `vat.leftOutPaid`. */
export async function leftOutPaid(tx: Transaction, companyId: string): Promise<LeftOutPaid> {
  const rows = await tx.all<{ period: string; entryId: string; item: string; value: string }>(sql`
    select q.subject_id as period, json_extract(q.params_json, '$.entryId') as entryId,
      json_extract(q.params_json, '$.openItem') as item,
      json_extract(r.value_json, '$.ofLeftOut') as value
    from acc_questions q
    join acc_question_answers r on r.company_id = q.company_id and r.question_id = q.id
    where q.company_id = ${companyId} and q.kind = 'vat.leftOutPaid'
    order by coalesce(r.engine_at, 0), q.id, r.seq`);
  return new Map(
    rows.map((row) => [
      partKey(row.period, row.entryId, row.item),
      BigInt(row.value.replace('.', '')),
    ]),
  );
}

/** The sums left out, as the payments made after each return on the debts before it extinguish
 * them: those payments reduce rd. 38 only by what they have above. Where the return carried the
 * other part of the same debts, the law orders the two by the facility (Codul de procedură
 * fiscală, art. 165 alin. (4)-(6^1)), so a person says which part each payment paid. */
export function leftOutSums(
  standing: readonly StandingReturn[],
  leftOut: LeftOut,
  lines: readonly VatLine[],
  answers: LeftOutPaid = new Map(),
) {
  // Money paid ahead that a note puts on a debt, by the note, with what opened it.
  const opened = new Map<string, VatLine>();
  const moved = new Map<string, { from: VatLine; bani: bigint }[]>();
  for (const line of lines) {
    if (!isPaidAhead(line)) continue;
    const from = opened.get(line.item) ?? line;
    opened.set(line.item, from);
    if (line.bani < 0n)
      moved.set(line.entryId, [...(moved.get(line.entryId) ?? []), { from, bani: -line.bani }]);
  }
  const sums = standing
    .filter((row) => leftOut.has(row.period))
    .sort((a, b) => (vatPeriodStart(a.period) < vatPeriodStart(b.period) ? -1 : 1))
    .map((row) => ({
      row,
      bani: leftOut.get(row.period)!,
      paid: 0n,
      /** The part the return carried of the same debts, and what was paid of it. */
      carried: BigInt(row.summary.facility?.unpaid ?? 0) * 100n,
      carriedPaid: 0n,
      /** Of the money a note moved, by the note, what its lines before this one took. */
      moved: new Map<string, bigint>(),
    }));
  type Sum = (typeof sums)[number];
  const taken = (sum: Sum) => least(positive(sum.paid), sum.bani);
  const unclear: PaidInPart[] = [];
  /** What each payment took of each sum, for its storno. */
  const parts = new Map<string, { part: bigint; carried: bigint }>();
  const ofItems = new Map<string, bigint>();
  /** Of a line, the money paid ahead that the return had already counted: its balance before the
   * sum was left out is less by it, so putting it on the debt pays nothing more. */
  const countedBefore = (sum: Sum, line: VatLine, bani: bigint) => {
    const all = (moved.get(line.entryId) ?? [])
      .filter(({ from }) => read(sum.row, from))
      .reduce((total, item) => total + item.bani, 0n);
    const used = sum.moved.get(line.entryId) ?? 0n;
    const now = least(positive(bani), all - used);
    sum.moved.set(line.entryId, used + now);
    return now;
  };
  /** What a payment takes of a sum left out. */
  const ofSum = (sum: Sum, line: VatLine, bani: bigint) => {
    // A payment the return had read, taken back: the debt is owed again, and none of it left out.
    if (line.reverses !== null) return 0n;
    // Put back on the debt by a note: what was paid above the sum first.
    if (bani < 0n) return -least(positive(-bani - positive(sum.carriedPaid)), taken(sum));
    const key = partKey(sum.row.period, line.entryId, line.item);
    const left = sum.bani - taken(sum);
    const carried = positive(sum.carried - positive(sum.carriedPaid));
    const first = least(left, bani);
    // Whole lei on a return, the ban in the books: a leu apart is the whole debt.
    if (bani <= 0n || left <= 0n || carried <= 0n || bani + 100n >= left + carried) return first;
    const answer = answers.get(key);
    if (answer !== undefined && answer <= first && bani - answer <= carried) return answer;
    unclear.push({
      period: sum.row.period,
      entryId: line.entryId,
      openItem: line.item,
      number: line.number,
      date: line.date,
      paid: bani,
      leftOut: left,
      carried,
      noFacility: sum.row.onPaper,
    });
    return first;
  };
  return {
    /** What a payment of a debt (`from`: its period, null for one before the books) has above. */
    above(line: VatLine, from: string | null, bani: bigint) {
      let rest = bani;
      for (const sum of sums) {
        const start = vatPeriodStart(sum.row.period);
        if (read(sum.row, line) || (from !== null && vatPeriodStart(from) >= start)) continue;
        const key = partKey(sum.row.period, line.reverses ?? line.entryId, line.item);
        const undone = line.reverses === null ? undefined : parts.get(key);
        if (undone) {
          parts.delete(key);
          // Taken back, nobody has to say what it paid.
          const asked = unclear.findIndex(
            (item) =>
              item.period === sum.row.period &&
              item.entryId === line.reverses &&
              item.openItem === line.item,
          );
          if (asked !== -1) unclear.splice(asked, 1);
        }
        const counted = countedBefore(sum, line, rest);
        // What notes put on the debt above what was paid of it is made up first: no return left it out.
        const owing = least(positive(-sum.carriedPaid), positive(rest - counted));
        const again = line.reverses === null ? owing : 0n;
        // A storno gives back no more than notes left of it; the rest is such a debt too.
        const undoes = undone ? -least(undone.part, positive(sum.paid)) : 0n;
        let part = undone ? undoes : ofSum(sum, line, rest - counted - again);
        let carried = 0n;
        if (undone) {
          carried = -undone.carried - undone.part - part;
          // The other payments make it up in its place.
          const made = least(positive(-sum.carriedPaid - carried), positive(sum.paid + part));
          part -= made;
          carried += made;
        } else if (line.reverses === null) carried = rest - counted - part;
        if (line.reverses === null) {
          const known = parts.get(key);
          parts.set(key, {
            part: (known?.part ?? 0n) + part,
            carried: (known?.carried ?? 0n) + carried,
          });
        }
        sum.paid += part;
        rest -= part;
        sum.carriedPaid += carried;
        ofItems.set(line.item, (ofItems.get(line.item) ?? 0n) + part);
      }
      return rest;
    },
    /** What the books still owe of them. */
    left: () => sums.reduce((total, sum) => total + sum.bani - taken(sum), 0n),
    /** What was paid of them, by the item of the debt. */
    byItem: (): ReadonlyMap<string, bigint> => ofItems,
    /** The payments a person has to say it of. */
    unclear: () => unclear,
  };
}

/** The VAT to recover each return left out of its rd. 41, in bani by its period: in the books until
 * ANAF refunds it or sets it against a debt, which a settlement of VAT never does. */
export function uncarriedSums(
  standing: readonly StandingReturn[],
  negativeLeftOut: LeftOut,
  lines: readonly VatLine[],
) {
  const sums = standing.flatMap((row) => {
    const bani = negativeLeftOut.get(row.period);
    return bani ? [{ row, start: vatPeriodStart(row.period), bani }] : [];
  });
  const taken = new Map<string, bigint>();
  // What each item has taken in all for a sum, stornos and notes that put it back included: below
  // zero where they put back more, which the note that corrects them makes up first.
  const nets = new Map<string, bigint>();
  // The entries counted, by sum and item: a storno of one its return had read counts for nothing.
  const counted = new Set<string>();
  const took = new Map<string, bigint>();
  for (const line of lines) {
    if (line.account !== '4424' || line.treatmentId === 'vat.settle') continue;
    if (isPaidAhead(line) || isOpening(line.treatmentId, line.subject)) continue;
    const from = settledPeriod(line.originTreatment, line.originSubject);
    let rest = -line.bani;
    for (const sum of sums) {
      if (read(sum.row, line) || (from !== null && vatPeriodStart(from) >= sum.start)) continue;
      const item = `${sum.row.period}|${line.item}`;
      if (line.reverses === null) counted.add(partKey(sum.row.period, line.entryId, line.item));
      else if (!counted.has(partKey(sum.row.period, line.reverses, line.item))) continue;
      const known = took.get(item) ?? 0n;
      const net = (nets.get(item) ?? 0n) + rest;
      nets.set(item, net);
      const part = least(positive(net), known + sum.bani) - known;
      took.set(item, known + part);
      sum.bani -= part;
      rest -= part;
      taken.set(line.entryId, (taken.get(line.entryId) ?? 0n) + part);
    }
  }
  return {
    /** What an entry took of them, negative where it gave it back. */
    takenBy: (entryId: string) => taken.get(entryId) ?? 0n,
    /** What the books still hold of them. */
    left: () => sums.reduce((total, { bani }) => total + bani, 0n),
  };
}

/** A decision's item, through the returns. */
interface Assessment {
  line: VatLine;
  /** Following each return: what was set off against VAT to recover, and paid. */
  after: { offset: bigint; paid: bigint }[];
  /** What the returns' negative balances took of it while the books keep it open. */
  taken: bigint;
  /** What was paid on it above its own sum, for the VAT that was set against it. */
  beyond: bigint;
}

/** What a return left unpaid, as the next one carries it, and the periods it cannot be read for. */
export interface OwedByReturns {
  /** Rd. 38 of the next return, in bani. */
  unpaid: bigint;
  /** What was paid above the return's balance, for the next debt. */
  ahead: bigint;
  /** What was paid ahead that no return has read yet as paying a balance. */
  unread: bigint;
  /** Of the decisions still open in the books, what the negative balances of the returns already
   * took: the next rd. 39 leaves it out. */
  assessedTaken: bigint;
  /** The same, by the item of the decision. */
  takenOf: ReadonlyMap<string, bigint>;
  /** The periods declared with VAT to pay that the books have not settled (`vat.settle`), the
   * earliest first: nothing says what was paid of it. `round`: the settlement to propose. */
  unsettled: { period: string; round: number }[];
  /** The return's period is not the company's own, so `vat.settle` refuses it: a person closes
   * its accounts. */
  byHand: boolean;
  /** Entries on VAT a person booked for such a period, after the last return on which a person
   * stated what is unpaid: whether they paid it, the books do not say. */
  unclear: number;
  /** The payments of a debt carried in part: which part they paid is asked, the first one first. */
  inPart: PaidInPart[];
  /** What was paid of the sums left out of rd. 38, by the item of the debt. */
  leftOutTaken: ReadonlyMap<string, bigint>;
  /** The earliest payment of VAT dated before the first return kept here ended, which found no
   * debt, beside VAT owed now. `note`: what it settles, as the lines of 4423 = 4482 on both open
   * items. Null without any. */
  paidEarly: {
    entryId: string;
    date: string;
    bani: bigint;
    note: { account: string; side: 'D' | 'C'; amount: string; openItem: string }[];
  } | null;
}

/**
 * The balance of a return still unpaid (rd. 44 of the 2026 form, less what was paid of it): the next one's rd. 38.
 * It starts from the declared lei, which already hold the debts of the returns before it, less
 * what they had to recover and what a refund took: the books alone, by period, cannot tell a debt
 * a later return offset from one still owed. A payment counts once, in the first return prepared
 * (or, outside, filed) after it; what it pays ahead of a return is taken off the next ones.
 *
 * A return's balance also holds its rd. 39, the differences a decision established: the next return
 * reads them from the books again while they are open, so they are never part of its rd. 38, and
 * neither is their payment. A payment of an opening's debt counts as far as the first return kept
 * here carried that debt.
 *
 * What a payment of VAT has above the debts the books hold (4482) was paid for VAT all the same:
 * the rounding of a payable paid in whole lei, a payment booked before its period was settled, or
 * an overpayment, which goes to the next debt. VAT the opening holds as paid ahead counts the
 * same. Only a payment dated before the first return kept here ended may have paid a debt of
 * before the books (`paidEarly`).
 */
export async function owedByReturns(
  tx: Transaction,
  companyId: string,
  {
    standing,
    declared = standing,
    company,
    last,
    opened,
    through,
    leftOut = nothingLeftOut,
    paidOf = new Map(),
    negativeLeftOut = nothingLeftOut,
  }: {
    standing: readonly StandingReturn[];
    /** Those and the ones ANAF rejected, which left sums out as well. */
    declared?: readonly StandingReturn[];
    company: Loaded;
    /** The return whose balance is asked for. */
    last: StandingReturn;
    /** The day of the opening: the returns that ended before it were paid in other books. */
    opened: string | null;
    /** The day the next return is read on; now without one. */
    through?: string;
    leftOut?: LeftOut;
    paidOf?: LeftOutPaid;
    /** Of rd. 41: ANAF sets it against a debt as it does a refund asked for. */
    negativeLeftOut?: LeftOut;
  },
): Promise<OwedByReturns> {
  const chain = [last];
  for (;;) {
    const eve = addDays(vatPeriodStart(chain[0]!.period), -1);
    const row = standing.find(({ period }) => vatPeriodStanding(company, period).end === eve);
    if (!row || (opened !== null && eve < opened)) break;
    chain.unshift(row);
  }
  const start = vatPeriodStart(chain[0]!.period);
  const refunds = chain.filter((row) => row.summary.refundRequested);
  const paid = chain.map(() => 0n);
  let left = 0n;
  const { end } = vatPeriodStanding(company, last.period);
  const rounding = d300RoundingBani({
    year: Number(end.slice(0, 4)),
    month: Number(end.slice(5, 7)),
  });
  const own = async (row: StandingReturn) =>
    vatPeriodStanding(company, row.period).standing === 'own' ||
    (await unsettledVat(tx, companyId, row.period, through)) <= 0n;
  const others: string[] = [];
  for (const row of chain)
    if ((row.summary.balances?.R41_2 ?? 0) > 0 && !(await own(row))) others.push(row.period);
  const offsets = new Map<string, bigint>();
  const held = await vatLines(tx, companyId, through);
  const states = await decisionStates(tx, companyId);
  const begun = vatPeriodEnd(chain[0]!.period);
  /** The return a line follows: the one before the first that read it. */
  const follows = (line: VatLine) => {
    const first = chain.findIndex((row) => read(row, line));
    return first === -1 ? chain.length - 1 : Math.max(first - 1, 0);
  };
  const pay = (line: VatLine, bani: bigint) => {
    paid[follows(line)]! += bani;
  };
  const excepted = leftOutSums(declared, leftOut, held, paidOf);
  // The payments of VAT above the debts of the books, by the item (4482) that keeps them.
  const above = new Map<string, { line: VatLine; bani: bigint; kept: 'paid' | 'early' | 'none' }>();
  const opens = new Set(
    held
      .filter(
        (line) => line.account === '4423' && isOpening(line.originTreatment, line.originSubject),
      )
      .map(({ entryId }) => entryId),
  );
  // What a person stated of a return's unpaid balance covers all the entries it read.
  const stated = chain.findLast((row) => row.summary.statedUnpaid);
  let unclear = 0;
  const unsure = (line: VatLine) => {
    if (line.bani > 0n && !(stated && read(stated, line))) unclear++;
  };
  for (const line of held) {
    if (line.account === '4482') {
      // A sum a person put there by a note: a payment of such a period's VAT, or anything else.
      if (
        others.length &&
        line.treatmentId === 'ledger.general' &&
        line.originTreatment === 'ledger.general' &&
        !isOpening(line.originTreatment, line.originSubject)
      )
        unsure(line);
      if (!isPaidAhead(line)) continue;
      if (line.tag === vatPaidAheadTag) {
        pay(line, line.bani);
        continue;
      }
      let known = above.get(line.item);
      if (!known) {
        // The rounding of an opening's debt, which the first return read as paid.
        const rounded = opens.has(line.entryId) && line.bani <= rounding;
        known = {
          line,
          bani: 0n,
          kept: rounded
            ? read(chain[0]!, line)
              ? 'none'
              : 'paid'
            : line.date <= begun
              ? 'early'
              : 'paid',
        };
        above.set(line.item, known);
      }
      known.bani += line.bani;
      if (known.kept === 'paid') pay(line, line.bani);
      continue;
    }
    if (line.account !== '4424' || line.treatmentId === 'vat.settle') continue;
    // VAT to recover set against a debt: the returns did that themselves, unless its refund was
    // asked before, which ANAF then pays with.
    const from = settledPeriod(line.originTreatment, line.originSubject);
    const claimed =
      parseTag(line.tag)?.kind === refundRequested ||
      refunds.some(
        (row) =>
          !read(row, line) &&
          vatPeriodEnd(row.period) >= (from ? vatPeriodEnd(from) : (opened ?? '')),
      );
    if (!claimed && !isOpening(line.treatmentId, line.subject))
      offsets.set(line.entryId, (offsets.get(line.entryId) ?? 0n) - line.bani);
  }
  // What ANAF set against a debt of a balance no return carried is a payment of that debt.
  const uncarried = uncarriedSums(declared, negativeLeftOut, held);
  for (const [entryId, bani] of offsets) offsets.set(entryId, bani - uncarried.takenBy(entryId));
  const debts = new Map<string, bigint>();
  // The decisions' items, the oldest first.
  const assessments = new Map<string, Assessment>();
  // What the first return declared of the debts before it: their payments count up to it.
  const [firstReturn] = chain;
  const carriedDebt =
    firstReturn!.state === 'outside' ? null : BigInt(firstReturn!.summary.rows?.R35_2 ?? 0) * 100n;
  let openingPaidSoFar = 0n;
  const withinCarried = (bani: bigint) => {
    if (carriedDebt === null) return bani;
    const before = least(openingPaidSoFar, carriedDebt);
    openingPaidSoFar += bani;
    return least(openingPaidSoFar, carriedDebt) - before;
  };
  for (const line of held) {
    if (line.account !== '4423') continue;
    if (isAssessment(line.tag)) {
      const item = assessments.get(line.item) ?? {
        line,
        after: chain.map(() => ({ offset: 0n, paid: 0n })),
        taken: 0n,
        beyond: 0n,
      };
      assessments.set(line.item, item);
      // What the first return read of it is in its rd. 39 already, and the sum the decision
      // established is no payment taken back.
      if (read(chain[0]!, line)) continue;
      if (line.bani <= 0n && line.treatmentId === 'tax.decision') continue;
      const after = item.after[follows(line)]!;
      const offset = setOffWithin(offsets.get(line.entryId) ?? 0n, line.bani);
      after.offset += offset;
      after.paid += line.bani - offset;
      continue;
    }
    if (isPaidAhead(line)) {
      pay(line, line.bani);
      continue;
    }
    const from = settledPeriod(line.originTreatment, line.originSubject);
    debts.set(line.item, (debts.get(line.item) ?? 0n) - line.bani);
    if (from === null && !isOpening(line.originTreatment, line.originSubject)) {
      // An item a person opened to close such a period: a payment of VAT is one on it too.
      if (!others.length || line.bani === (offsets.get(line.entryId) ?? 0n)) continue;
      if (payments.includes(line.treatmentId)) pay(line, line.bani);
      else unsure(line);
      continue;
    }
    if (from === null || vatPeriodStart(from) <= vatPeriodStart(last.period)) left -= line.bani;
    if (line.treatmentId === 'vat.settle' || isOpening(line.treatmentId, line.subject)) continue;
    const offset = offsets.get(line.entryId) ?? 0n;
    const taken = setOffWithin(offset, line.bani);
    const bani = line.bani - taken;
    offsets.set(line.entryId, offset - taken);
    // What the first return read of the debts before it is in its rd. 38 already.
    if (read(chain[0]!, line) && (from === null || vatPeriodStart(from) < start)) continue;
    const rest = excepted.above(line, from, bani);
    pay(line, from === null ? withinCarried(rest) : rest);
  }
  // `paid[n]` follows return n; what was paid of the first one's own VAT before it was prepared
  // follows it too.
  let ahead = 0n;
  let unpaid = 0n;
  let unread = 0n;
  for (const [n, row] of chain.entries()) {
    // The part of its balance a decision established: what its negative balances took of the
    // debts came off the VAT payable first.
    const payable = BigInt(row.summary.balances?.R41_2 ?? 0) * 100n;
    const items = [...assessments.values()].map((item) => {
      const lines = held.filter((line) => line.item === item.line.item && read(row, line));
      return {
        item,
        after: item.after[n]!,
        open: lines.reduce((sum, { bani }) => sum - bani, 0n),
        on: lines.length > 0 && !leftAside(states, row, item.line),
      };
    });
    const assessed =
      row.state === 'outside'
        ? positive(
            items.reduce(
              (sum, { item, open, on }) => sum + (on ? positive(open - item.taken) : 0n),
              0n,
            ) -
              // What was paid ahead covered it before that return did.
              ahead,
          )
        : BigInt(row.summary.rows?.R36_2 ?? 0) * 100n;
    const assessedLeft = least(assessed, payable);
    // What the return's negative balance took of the decisions on it, the oldest first.
    let took = assessed - assessedLeft;
    for (const { item, open } of items.filter(({ on }) => on)) {
      const part = least(took, positive(open - item.taken));
      item.taken += part;
      took -= part;
    }
    // VAT to recover set against a decision by a note: the return had taken it off that one, off
    // another, or off the VAT payable, which is owed again.
    let moved = 0n;
    for (const { item, after } of items) {
      item.taken -= after.offset;
      moved += positive(-item.taken);
      item.taken = positive(item.taken);
    }
    for (const { item } of items) {
      const part = least(moved, item.taken);
      item.taken -= part;
      moved -= part;
    }
    if (payable <= 0n) moved = 0n;
    // The books keep a decision's item open after a negative balance took it: what is paid on it
    // above what the decision itself still holds, on the return's rd. 39 or not outstanding, pays
    // the VAT, and is the first to go when it is taken back.
    let beyond = 0n;
    for (const { item, after, open } of items) {
      const own = positive(open - after.offset - item.taken);
      const part =
        after.paid < 0n
          ? -least(item.beyond, -after.paid)
          : least(item.taken, positive(after.paid - own));
      item.taken -= part;
      item.beyond += part;
      beyond += part;
    }
    // What a person stated on this return took the payments before it.
    if (row.summary.statedUnpaid) ahead = 0n;
    unread = ahead + paid[n]!;
    unpaid = payable - assessedLeft + moved - paid[n]! - beyond - ahead;
    ahead = unpaid < 0n ? -unpaid : 0n;
  }
  if (unpaid < 0n) unpaid = 0n;
  const unsettled: OwedByReturns['unsettled'] = [];
  for (const { period, summary } of chain)
    if (
      (summary.balances?.R41_2 ?? 0) > 0 &&
      !others.includes(period) &&
      (await unsettledVat(tx, companyId, period, through)) > 0n
    )
      unsettled.push({ period, round: await nextRound(tx, companyId, period) });
  const byHand = others.includes(last.period);
  const early = [...above.values()].find(({ kept, bani }) => kept === 'early' && bani > 0n);
  let paidEarly: OwedByReturns['paidEarly'] = null;
  if (early && unpaid > 0n && (left > 0n || byHand)) {
    const { line, bani } = early;
    const note: NonNullable<OwedByReturns['paidEarly']>['note'] = [];
    let rest = bani;
    for (const [openItem, owed] of debts) {
      const part = owed < rest ? owed : rest;
      if (part <= 0n) continue;
      note.push({ account: '4423', side: 'D', amount: lei(part), openItem });
      rest -= part;
    }
    if (note.length)
      note.push({ account: '4482', side: 'C', amount: lei(bani - rest), openItem: line.item });
    paidEarly = { entryId: line.entryId, date: line.date, bani, note };
  }
  return {
    unpaid,
    ahead,
    unread,
    assessedTaken: [...assessments.values()].reduce((sum, { taken }) => sum + taken, 0n),
    takenOf: new Map([...assessments].map(([id, { taken }]) => [id, taken])),
    unsettled,
    byHand,
    unclear,
    inPart: excepted.unclear(),
    leftOutTaken: excepted.byItem(),
    paidEarly,
  };
}

/** The payments of VAT reversed whose bank movement nothing books again: the bank paid them, and
 * the books show their debt as owed. `reversedOn`: the date of the last reversal. */
export const reversedPayments = (tx: Transaction, companyId: string) =>
  tx.all<{
    movementId: string;
    date: string;
    reference: string;
    minor: string;
    reversedOn: string;
  }>(sql`
    select m.id as movementId, m.booking_date as date, m.reference,
      cast(-m.amount_minor as text) as minor,
      (select max(r.date) from acc_proposals p
        join acc_entries e on e.company_id = p.company_id and e.proposal_id = p.id
        join acc_proposals rp on rp.company_id = e.company_id
          and rp.subject_key = 'reverse:' || e.id
        join acc_entries r on r.company_id = rp.company_id and r.proposal_id = rp.id
        where p.company_id = m.company_id and p.subject_key = 'movement:' || m.id) as reversedOn
    from acc_bank_movements m
    where m.company_id = ${companyId} and m.amount_minor < 0
      and exists (select 1 from acc_proposals p
        join acc_entries e on e.company_id = p.company_id and e.proposal_id = p.id
        join acc_proposal_versions v on v.company_id = e.company_id
          and v.proposal_id = e.proposal_id and v.version = e.version
        where p.company_id = m.company_id and p.subject_key = 'movement:' || m.id
          and p.treatment_id = 'tax.pay' and json_extract(v.input_json, '$.to') = 'vat')
      and not exists (select 1 from acc_proposals p
        join acc_entries e on e.company_id = p.company_id and e.proposal_id = p.id
        where p.company_id = m.company_id and p.subject_key = 'movement:' || m.id
          and ${entryStands('e')})
    order by m.booking_date, m.id`);

/** The round of the next settlement of a period: one after the last that stands. */
async function nextRound(tx: Transaction, companyId: string, period: string) {
  const rows = await tx.all<{ subject: string }>(sql`
    select p.subject_key as subject from acc_proposals p
    join acc_entries e on e.company_id = p.company_id and e.proposal_id = p.id
    where p.company_id = ${companyId} and p.treatment_id = 'vat.settle'
      and p.subject_key glob ${`vat.settle:${period}:*`}
      and ${entryStands('e')}`);
  return 1 + Math.max(0, ...rows.map(({ subject }) => Number(subject.split(':')[2])));
}

/** The VAT to pay of a period that no settlement closed yet, dated until a day: negative to
 * recover. */
export async function unsettledVat(
  tx: Transaction,
  companyId: string,
  period: string,
  through?: string,
) {
  const [open] = await tx.all<{ bani: string }>(sql`
    select cast(coalesce(sum(bani), 0) as text) as bani from (
      select case t.direction when 'output' then t.ledger_bani else -t.ledger_bani end as bani
      from acc_tax_entries t
      where t.company_id = ${companyId} and t.tax = 'VAT' and t.tax_period = ${period}
        and t.exigibility is not null
      union all
      select case l.side when 'D' then -l.bani else l.bani end
      from acc_lines l join acc_entries e on e.company_id = l.company_id and e.id = l.entry_id
      where l.company_id = ${companyId} and l.tax_settlement_tax = 'VAT'
        and l.tax_settlement_period = ${period}
        and (l.account glob '4426*' or l.account glob '4427*')
        ${through === undefined ? sql`` : sql`and e.date <= ${through}`})`);
  return BigInt(open!.bani);
}

/**
 * What a return filed outside brings from before its period: the payable not paid on the day it
 * was filed (rd. 38) and the differences a decision established (rd. 39), less the balance
 * carried forward (rd. 41). An opening nobody itemized gives a range.
 */
export async function carriedInto(
  tx: Transaction,
  companyId: string,
  {
    period,
    aside,
    filedOn,
    previous,
    opening,
    standing,
    declared: declaredReturns,
    company,
    opened,
  }: {
    period: string;
    /** The decisions its rd. 39 leaves out. */
    aside: (line: VatLine) => boolean;
    filedOn: string;
    previous: Awaited<ReturnType<typeof standingVatReturns>>[number] | undefined;
    opening: Awaited<ReturnType<typeof openingVat>> | null;
    standing: readonly StandingReturn[];
    /** Those and the ones ANAF rejected. */
    declared: readonly StandingReturn[];
    company: Loaded;
    opened: string | null;
  },
): Promise<{ least: bigint; most: bigint; payable: bigint; negative: bigint }> {
  const owed = await openingAndAssessed(tx, companyId, filedOn, aside);
  const whole = (bani: bigint) => divRound(bani, 100n, 'halfAwayFromZero') * 100n;
  // What the return itself left out.
  const own = leftOutBefore(
    standing.filter((row) => row.period === period || row === previous),
    addDays(vatPeriodStart(period), 1),
  );
  if (previous) {
    const declared = BigInt(previous.summary.balances?.R41_2 ?? 0) * 100n;
    const negative = previous.summary.refundRequested
      ? 0n
      : BigInt(previous.summary.balances?.R42_2 ?? 0) * 100n;
    const held = whole(owed.payable + owed.unitemized);
    const start = vatPeriodStart(period);
    const before = leftOutBefore(declaredReturns, start);
    const left = opening
      ? null
      : await owedByReturns(tx, companyId, {
          standing,
          declared: declaredReturns,
          company,
          last: previous,
          opened,
          through: filedOn,
          leftOut: before.unpaid,
          paidOf: await leftOutPaid(tx, companyId),
          negativeLeftOut: before.negative,
        });
    const payable = left ? whole(left.unpaid) : least(held, declared);
    const assessed = whole(
      positive(
        owed.assessed -
          owed.decided.reduce((sum, item) => sum + (left?.takenOf.get(item) ?? 0n), 0n) -
          (left?.ahead ?? 0n),
      ),
    );
    const unpaid = positive(payable - (own.unpaid.get(period) ?? 0n));
    const recovered = positive(negative - (own.negative.get(period) ?? 0n));
    const carried = unpaid + assessed - recovered;
    return { least: carried, most: carried, payable: unpaid, negative: recovered };
  }
  if (!opening) {
    const assessed = whole(owed.assessed);
    return { least: assessed, most: assessed, payable: 0n, negative: 0n };
  }
  const payable = positive(owed.payable - (own.unpaid.get(period) ?? 0n));
  const negative = positive(opening.negative - (own.negative.get(period) ?? 0n));
  return {
    least: payable + owed.assessed - negative - opening.recoverable,
    most: payable + owed.unitemized + owed.assessed - negative,
    payable,
    negative,
  };
}

const balance = (bani: bigint) =>
  bani < 0n ? `${lei(-bani)} lei sold negativ` : `${lei(bani)} lei de plată`;

/** Whether a return filed outside carried the sums, or what part of them. */
export function carriedText(sums: NonNullable<OutsideVat['sums']>) {
  const { part } = sums;
  if (!part) return `${sums.carried ? 'a' : 'nu a'} preluat ${leftOutSumsText(sums)}`;
  const text = (item: CarriedPart | undefined, what: string, named: (lei: string) => string) =>
    !item
      ? []
      : item.carried === '0'
        ? [`nu a preluat ${named(item.of)}`]
        : item.leftOut === '0'
          ? [`a preluat ${named(item.of)}`]
          : [
              `a preluat numai ${item.carried} din ${theLei(item.of)} ${what}; ${leiInWords(item.leftOut)} ${item.leftOut === '1' ? 'a' : 'au'} rămas în afara lui`,
            ];
  return [
    ...text(part.unpaid, 'de TVA neachitată', theUnpaidVat),
    ...text(part.negative, 'din suma negativă a decontului precedent', theNegativeVat),
  ].join(' și ');
}
/** What a return filed outside is apart from the books, in bani, once the older debt a confirmed
 * difference stands for is taken out of them. */
export const apartFromBooks = ({ compared, sums }: OutsideVat) =>
  compared!.difference + (sums?.asConfirmed ? BigInt(sums.unpaid ?? '0') * 100n : 0n);

/** What a confirmed difference equal to the older debt is taken to mean; `row`: rd. 38 of the
 * return in work. */
export function olderDebtText({ period, sums }: OutsideVat, row: string) {
  const one = sums!.unpaid === '1';
  return `Diferența corespunde TVA neachitate din deconturile precedente, așa că se consideră că decontul depus nu a preluat ${one ? 'acel leu' : theLei(sums!.unpaid!)}, iar plata ${one ? 'lui' : 'lor'} nu scade rândul ${row}. Verificați rândul ${d300PrintedRow('R35_2', period)} din decontul depus: dacă ${one ? 'l' : 'i'}-a preluat, din registre lipsesc operațiuni cuprinse în el sau sunt înregistrate operațiuni pe care nu le cuprinde.`;
}
/** What a facility approved for older debts does not cover. */
const newerDebt: Partial<Record<string, string>> = {
  rescheduling: ' Eșalonarea nu acoperă o datorie mai nouă decât aprobarea ei.',
  deferral: ' Amânarea nu acoperă o datorie mai nouă decât aprobarea ei.',
};

/** That a return filed outside left out a sum a facility bears on, with what says it: the balances
 * compared, which operations missing from the books may bring together by chance, or a person. */
export function outsideLeftOutText({ period, compared, sums, facility }: OutsideVat) {
  const { filed, books } = compared!;
  const whole = (value = '0') => BigInt(value) * 100n;
  const withSums = books + whole(sums!.unpaid) - whole(sums!.negative);
  return `${facilityBegan(facility!.facility, facility!.since)} Decontul pentru ${periodName(period)}, depus în afara xFactura, ${carriedText(sums!)}${
    sums!.stated
      ? ', potrivit răspunsului dat de o persoană.'
      : `: s-a încheiat cu ${balance(filed)}, iar registrele dau ${balance(books)} fără această sumă și ${balance(withSums)} cu ea. Verificați rândurile 38 și 41 din decontul depus: dacă a preluat suma, din registre lipsesc operațiuni cuprinse în el sau sunt înregistrate operațiuni pe care nu le cuprinde; corectați întâi registrele.`
  }${sums!.unpaid ? (newerDebt[facility!.facility] ?? '') : ''} Ce se plătește sau se compensează din suma nepreluată nu schimbă soldurile preluate aici.`;
}

/** A difference as a person reads it, with what each side of it means and what ends it. */
export function outsideVatText({ period, compared, booksComplete, sums, facility }: OutsideVat) {
  const { filed, books, difference } = compared!;
  const [payable, negative] = ['R41_2', 'R42_2'].map((element) => d300PrintedRow(element, period));
  return `Decontul de TVA pentru ${periodName(period)}, depus în afara xFactura, s-a încheiat cu ${balance(filed)}${payable && negative ? ` (rd. ${payable} minus rd. ${negative})` : ''}, iar registrele dau ${balance(books)} pentru aceeași perioadă, cu soldul reportat: o diferență de ${lei(abs(difference))} lei. ${
    difference > 0n
      ? 'Decontul declară mai multă TVA decât registrele: lipsesc din registre vânzări cuprinse în el, sau sunt înregistrate în perioadă achiziții pe care nu le cuprinde.'
      : 'Registrele au mai multă TVA decât decontul: în perioadă sunt înregistrate vânzări pe care niciun decont nu le declară, sau lipsesc achiziții cuprinse în decont.'
  } ${
    booksComplete === false
      ? ''
      : 'Întâi completați din nou înregistrarea depunerii și răspundeți că nu toate operațiunile din decont sunt în registre: până atunci, operațiunile acelei perioade nu se înregistrează și nu se stornează. '
  }Pentru fiecare operațiune care nu se potrivește, spuneți dacă decontul o cuprinde și corectați răspunsul dat, dacă a fost greșit. Abia apoi înregistrați ce lipsește; ce este deja înregistrat în altă parte decât spune răspunsul se stornează și se înregistrează din nou. Verificați și regularizarea și plata TVA din perioada precedentă.${
    sums
      ? ` ${facility ? `${facilityBegan(facility.facility, facility.since)} ` : ''}S-a ținut seama că decontul depus ${carriedText(sums)}.`
      : ''
  }`;
}

/** The returns filed outside that wait on somebody: the books do not hold all they declare, or
 * their figures and the books' differ. */
export async function outsideVatWork(
  tx: Transaction,
  companyId: string,
  late: readonly { from: string; until: string }[],
): Promise<VatAdjustmentWorkItem[]> {
  const { returns } = await outsideVat(tx, companyId, late);
  const work: VatAdjustmentWorkItem[] = [];
  for (const row of await standingVatReturns(tx, companyId)) {
    if (!row.contradicted) continue;
    const { period } = row;
    work.push({
      kind: 'vat.filedOutside',
      subject: { kind: 'vatPeriod', id: period },
      severity: 'warn',
      period,
      message: contradictedMessage(row),
      details: {},
      labels: {},
      next: [
        {
          operation: 'questions.ask',
          by: 'agent',
          inputHint: {
            kind: 'obligation.filed',
            subject: { kind: 'obligation', id: `D300/${period}` },
            params: { kind: 'D300', period },
          },
        },
        { operation: 'questions.answer', by: 'human', inputHint: {} },
      ],
    });
  }
  const profile = (await loadState(tx, companyId, { profile: true })).loaded;
  for (const item of returns) {
    const { period, compared } = item;
    const differs = compared?.beyondRounding === true && item.confirmed === null;
    if (item.booksComplete === true && compared && !differs) continue;
    const ask = item.asked ?? {
      kind: 'obligation.filed',
      subject: { kind: 'obligation', id: `D300/${period}` },
      params: { kind: 'D300', period },
    };
    const answer = [
      { operation: 'questions.ask', by: 'agent' as const, inputHint: ask },
      { operation: 'questions.answer', by: 'human' as const, inputHint: {} },
    ];
    // The next return is where a person confirms a difference that is right.
    const confirm = {
      operation: 'declarations.prepare',
      by: 'agent' as const,
      inputHint: { kind: 'D300', period: nextVatPeriod(profile, period) },
    };
    work.push({
      kind: 'vat.filedOutside',
      subject: { kind: 'vatPeriod', id: period },
      severity: 'warn',
      period,
      message: [
        item.asked && item.sums
          ? `Decontul de TVA pentru ${periodName(period)}, depus în afara xFactura, nu se poate compara cu registrele: nu se știe dacă a preluat ${leftOutSumsText(item.sums)}. Verificați rd. 38 și rd. 41 din decontul depus și răspundeți la întrebare.`
          : !compared
            ? `Decontul de TVA pentru ${periodName(period)}, depus în afara xFactura, nu se poate compara cu registrele: lipsesc soldurile lui sau ale decontului precedent (TVA de plată sau suma negativă). Completați înregistrarea depunerii.`
            : differs
              ? outsideVatText(item)
              : `Decontul de TVA pentru ${periodName(period)}, depus în afara xFactura, este înregistrat ca având operațiuni care nu sunt încă în registre, dar soldurile se potrivesc${item.confirmed ? ' sau diferența este confirmată' : ''}.`,
        compared && differs
          ? 'Dacă ați verificat și diferența este justificată, confirmați-o cu un motiv la pregătirea decontului următor.'
          : '',
        compared && item.booksComplete !== true
          ? 'După ce toate operațiunile din decont sunt înregistrate, completați din nou înregistrarea depunerii și confirmați acest lucru.'
          : '',
      ]
        .filter(Boolean)
        .join(' '),
      details: {
        ...(compared
          ? {
              filed: lei(compared.filed),
              books: lei(compared.books),
              difference: lei(compared.difference),
            }
          : {}),
      } as { [key: string]: JsonValue },
      labels: compared
        ? {
            filed: amountLabel('Soldul din decontul depus', { currency: 'RON' }),
            books: amountLabel('Soldul din registre', { currency: 'RON' }),
            difference: amountLabel('Diferență', { currency: 'RON' }),
          }
        : {},
      next: [...answer, ...(differs ? [confirm] : [])],
    });
  }
  return work;
}

/** The periods filed outside whose VAT differs from the books' for a reason nobody confirmed, with
 * the difference: what is booked or taken out there may hide which of the two is wrong. */
export async function differingPeriods(
  tx: Transaction,
  companyId: string,
  late: readonly { from: string; until: string }[],
): Promise<ReadonlyMap<string, bigint>> {
  const { returns } = await outsideVat(tx, companyId, late);
  return new Map(
    returns.flatMap((row): [string, bigint][] =>
      row.compared?.beyondRounding && row.confirmed === null
        ? [[row.period, row.compared.difference]]
        : [],
    ),
  );
}
