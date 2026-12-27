import { holdsVatBeforeOpening } from './vat-before-opening';
import { and, asc, eq, inArray, isNull, like, or, sql } from 'drizzle-orm';
import {
  factInEffect,
  type Effect,
  type Issue,
  type Loaded,
  type PostedEntry,
  type ReadSetEntry,
} from 'xfactura-core/kernel';
import { hashOf } from 'xfactura-core/hash';
import { divRound, formatMoney } from 'xfactura-core/money';
import {
  questionIssue,
  type FiledVatReturn,
  type VatFiledContentAnswer,
} from 'xfactura-core/questions/kinds';
import {
  d300BalanceNames,
  d300PrintedRow,
  d300RoundingBani,
} from 'xfactura-core/ro/declarations/d300';
import {
  carriedFacilities,
  negativeLeftOutFrom,
  type CarriedFacility,
  type VatFiledCarriedAnswer,
} from 'xfactura-core/ro/declarations/questions';
import {
  carriedForward,
  parseTag,
  roDate,
  taxOpeningCorrection,
  taxOpeningTreatment,
} from 'xfactura-core/ro/taxaccount';
import { vatPeriodEnd, vatPeriodStart } from 'xfactura-core/ro/treatments/vat-settlement';
import {
  inSpecialReturn,
  regularizationRow,
  vatPeriodStanding,
  type FiledContent,
  type FilingState,
  type Regularized,
  type RegularizationStop,
  type VatFilings,
} from 'xfactura-core/ro/vat-regularization';
import { crossBorderCodes } from 'xfactura-core/ro/treatments/cross-border';
import { periodName } from 'xfactura-core/ro/vat-periods';
import { addDays, type LocalDate } from 'xfactura-core/time';
import type { Transaction } from '../db/database';
import { entries, lines, proposals } from '../db/schema';
import { entryStands } from './ledger';
import { carriedInto, decisionStates, filingDay, setAside } from './outside-vat';
import { declaredRanges, periodVat } from './period-vat';
import { loadState } from './state';

export const wholeLei = (bani: bigint) => Number(divRound(bani, 100n, 'halfAwayFromZero'));

/** What a D300 records of itself for the returns after it (its `prepared` step's detail). */
export interface VatReturnSummary {
  /** The payable (R41_2, rd. 44 of the 2026 form) and the negative balance (R42_2, rd. 45). */
  balances?: { R41_2?: number; R42_2?: number };
  refundRequested?: boolean;
  /** The rows it took from the returns and decisions before it: the VAT payable, the differences
   * a decision established and the negative balance, in lei. */
  rows?: { R35_2?: number; R36_2?: number; R38_2?: number };
  /** How far its balance stands from the accounts' (`vatBalance`), its less theirs, in lei, and
   * why: the reason a person gave, or the state that explains it. `lasting`: the part the next
   * return starts from, and `cause`, its reason as first given. */
  balanceDifference?: { difference: string; reason: string; lasting?: string; cause?: string };
  /** A difference of the returns before, in lei, which this one does not show while the money that
   * paid it waits for the next debt. */
  balanceKept?: { reason: string; lasting: string };
  /** What whole lei leave between its balance and the accounts', in bani. */
  balanceRest?: string;
  /** What a person confirmed of the returns filed outside that differ from the books: the
   * difference in bani, theirs less the books', and why. */
  outsideDifferences?: { period: string; difference: string; reason: string }[];
  /** What the filed figure a person gave for rd. 38 has above the books, by the previous return's
   * rounding, in lei: due while any of the opening's debt is. */
  roundedUnpaid?: number;
  /** What a person stated is unpaid of the return before, in lei, where the books could not say
   * it, and why. */
  statedUnpaid?: { period: string; unpaid: number; reason: string };
  /** The decisions a person says are not outstanding, whose VAT its rd. 39 leaves out, in lei.
   * `paid`: what payments made since then settled of each, as a person confirmed. */
  decisionsLeftOut?: {
    documentId: string;
    amount: string;
    ground: string;
    from: string;
    reason: string;
    paid?: string;
  }[];
  /** What a person says stays paid ahead beside debts it may have settled, in lei, and why. */
  statedAhead?: { amount: string; reason: string };
  /** The period before it without a return in force, whose balance this one does not carry: it is
   * not authorized until there is one. `rejected`: ANAF refused the one filed. */
  uncarried?: {
    period: string;
    amount: string;
    rejected?: true;
    /** Its VAT is paid or offset: nothing of it is owed, and no return declares it. */
    covered?: true;
    /** Whatever was paid of it: a later return is in force, or a person stated the balance. */
    undeclared?: true;
    /** Settled in part: `amount` is only the rest, not the balance of the accounts. */
    unsettled?: true;
    /** Its return was authorized, never filed, and its period reopened. */
    reopened?: true;
    /** Each such period with its own VAT, where there are several (`period` is the first) or the
     * one's VAT is not `amount`, which holds what the accounts carry as well. */
    periods?: { period: string; amount: string; rejected?: true; reopened?: true }[];
    /** Those that ended before the opening, with the documents that hold their VAT. */
    beforeOpening?: VatBeforeOpening[];
  };
  /** The entries a person said ended a debt of the opening. */
  extinguishedOpening?: string[];
  /** The opening's VAT balances as the first return kept here read them, in bani, and what it took
   * to rd. 41, in lei. Every later return repeats them. */
  openingVat?: DeclaredOpeningVat;
  /** What a person stated under a payment facility or insolvency, in whole lei: the unpaid VAT
   * (rd. 38) and the negative balance (rd. 41) of the return before that this one does not carry,
   * and the unpaid VAT it does. */
  facility?: {
    facility?: CarriedFacility;
    since?: string;
    unpaid?: string;
    leftOut?: string;
    negative?: string;
    negativeLeftOut?: string;
  };
  /** The return's figures are not known: a person recorded it as filed outside the engine without
   * its balances. */
  unstated?: true;
}
/** VAT, in lei, of a period of before the opening, booked here from documents that came later. */
export type VatBeforeOpening = { period: string; amount: string; documents: VatDocument[] };
/** A document with its VAT and the base, in lei. `reversed`: a storno a later return declares took
 * it out, and whether it is booked again. */
export type VatDocument = {
  name: string;
  net: string;
  vat: string;
  reversed?: 'out' | 'booked_again';
};
export type DeclaredOpeningVat = {
  owed: string;
  negative: string;
  recoverable: string;
  taken: number;
};

/** The states of a return ANAF holds: submitted, answered and accepted, or recorded by a person as
 * filed outside the engine (`obligation.filed`) whatever its steps here say. */
const filedStates: readonly string[] = ['submitted', 'accepted', 'outside'];
export const isFiled = (state: string | null | undefined) => filedStates.includes(state ?? '');
/** Whether a return stands: not one ANAF rejected, nor one never filed whose period was reopened
 * since. One ANAF holds stands until it is replaced. */
export const inForce = ({ state, locked }: { state: string; locked: boolean }) =>
  isFiled(state) || (state !== 'rejected' && locked);

/** The authorized returns of a kind that no later one replaced, the latest prepared first; `state`
 * is the latest step of each, or `outside` once a person recorded the period's as filed outside the
 * engine; `locked` holds while the tax period was not reopened since in
 * the name of a return of the kind: a D300 and a D301 share the tax and the period. */
export async function standingReturns(tx: Transaction, companyId: string, kind: string) {
  const rows = await tx.all<{
    id: string;
    period: string;
    detail: string | null;
    state: string;
    lock: string | null;
    preparedAt: string;
    outside: number;
  }>(sql`
    select a.id, a.period, a.created_at as preparedAt,
      (select e.detail from acc_artifact_events e
        where e.company_id = a.company_id and e.artifact_id = a.id order by e.seq limit 1) as detail,
      (select e.state from acc_artifact_events e
        where e.company_id = a.company_id and e.artifact_id = a.id
        order by e.seq desc limit 1) as state,
      (select t.kind from acc_tax_period_events t
        join acc_artifacts o on o.company_id = t.company_id and o.id = t.reference
        where t.company_id = a.company_id and t.tax = a.tax and t.period = a.period
          and o.kind = a.kind
        order by t.seq desc limit 1) as lock,
      exists (select 1 from acc_questions q
        join acc_question_answers r on r.company_id = q.company_id and r.question_id = q.id
        where q.company_id = a.company_id and q.kind = 'obligation.filed'
          and q.subject_kind = 'obligation' and q.subject_id = a.kind || '/' || a.period) as outside
    from acc_artifacts a
    where a.company_id = ${companyId} and a.kind = ${kind}
      and exists (select 1 from acc_artifact_events e
        where e.company_id = a.company_id and e.artifact_id = a.id and e.state = 'authorized')
      and not exists (select 1 from acc_artifact_events e
        where e.company_id = a.company_id and e.artifact_id = a.id and e.state = 'superseded')
    order by a.created_at desc`);
  return rows.map((row) => ({
    artifactId: row.id,
    period: row.period,
    state: row.outside && !filedStates.includes(row.state) ? 'outside' : row.state,
    locked: row.lock === 'lock',
    preparedAt: row.preparedAt as string | null,
    summary: JSON.parse(row.detail ?? '{}') as VatReturnSummary,
  }));
}

/** The VAT returns a person recorded as filed outside the engine (`obligation.filed`), by period:
 * the latest answer of each, with the balances it states. */
async function outsideVatReturns(tx: Transaction, companyId: string) {
  const rows = await tx.all<{ period: string; answerId: string; value: string }>(sql`
    select substr(q.subject_id, 6) as period, r.id as answerId, r.value_json as value
    from acc_questions q
    join acc_question_answers r on r.company_id = q.company_id and r.question_id = q.id
    where q.company_id = ${companyId} and q.kind = 'obligation.filed'
      and q.subject_kind = 'obligation' and q.subject_id glob 'D300/*'
    order by coalesce(r.engine_at, 0), q.id, r.seq`);
  return new Map(
    rows.map((row) => [
      row.period,
      { answerId: row.answerId, stated: JSON.parse(row.value) as Partial<FiledVatReturn> },
    ]),
  );
}

/** The balances a person recorded of a return filed here as if filed outside, when they are not
 * its own: which of the two ANAF holds nobody can tell from the books. */
function contradicts(
  { balances, refundRequested }: VatReturnSummary,
  stated: Partial<FiledVatReturn> | undefined,
) {
  if (stated?.payable === undefined || stated.negative === undefined) return null;
  return stated.payable === (balances?.R41_2 ?? 0) &&
    stated.negative === (balances?.R42_2 ?? 0) &&
    (stated.refundRequested ?? false) === (refundRequested ?? false)
    ? null
    : { payable: stated.payable, negative: stated.negative };
}

/** What a return says of its two records when they differ. */
export const contradictedMessage = (row: {
  period: string;
  summary: VatReturnSummary;
  contradicted: { payable: number; negative: number } | null;
}) => {
  const { payable, negative } = d300BalanceNames(row.period);
  return `Decontul de TVA pentru ${row.period} are două înregistrări care se contrazic: cel depus din xFactura are ${payable} ${row.summary.balances?.R41_2 ?? 0} lei și ${negative} ${row.summary.balances?.R42_2 ?? 0} lei, iar cel înregistrat ca depus în afara xFactura are ${row.contradicted!.payable} lei și ${row.contradicted!.negative} lei (sau altă alegere la rambursare). ANAF primește un singur decont pentru o perioadă: verificați recipisa și completați din nou înregistrarea depunerii cu datele decontului depus din xFactura.`;
};

/**
 * The VAT returns that stand: those authorized here, and those filed outside the engine, one
 * prepared here or not. One filed outside carries on the figures the person took from it, never
 * those of a return prepared here that ANAF does not hold; `filedOtherwise` says
 * its figures are others, and `filedSums` whether it carried what that one left out. One ANAF
 * rejected, or reopened before it was filed, is in force no more (`inForce`); `rejected` keeps it,
 * for what it declared of the books. Of several authorized for a period, only the one that counts
 * (`versionOf`).
 */
export async function standingVatReturns(
  tx: Transaction,
  companyId: string,
  {
    rejected = false,
    confirmed = [],
  }: {
    rejected?: boolean;
    /** The differences of returns filed outside that a person confirms for the return in work. */
    confirmed?: readonly ConfirmedDifference[];
  } = {},
) {
  const outside = await outsideVatReturns(tx, companyId);
  const figures = (period: string): VatReturnSummary => {
    const { payable, negative, refundRequested } = outside.get(period)!.stated;
    return payable === undefined || negative === undefined
      ? { unstated: true }
      : {
          balances: { R41_2: payable, R42_2: negative },
          refundRequested: refundRequested ?? false,
        };
  };
  const prepared = (await standingReturns(tx, companyId, 'D300'))
    .filter((row, _, rows) => row === versionOf(rows, row.period))
    .map((row) =>
      row.state === 'outside'
        ? {
            ...row,
            version: `${row.artifactId}/${outside.get(row.period)!.answerId}`,
            answerId: outside.get(row.period)!.answerId,
            submittedOn: outside.get(row.period)!.stated.submittedOn ?? null,
            booksComplete: outside.get(row.period)!.stated.booksComplete ?? null,
            contradicted: null,
            filedOtherwise: contradicts(row.summary, outside.get(row.period)!.stated) !== null,
            // What the opening gave it was read here, whoever filed it.
            summary: { ...row.summary, unstated: undefined, ...figures(row.period) },
          }
        : {
            ...row,
            version: row.artifactId,
            answerId: null,
            submittedOn: null,
            booksComplete: null,
            contradicted: contradicts(row.summary, outside.get(row.period)?.stated),
            filedOtherwise: false,
          },
    );
  const elsewhere = [...outside]
    .filter(([period]) => !prepared.some((row) => row.period === period))
    .map(([period, answer]) => ({
      artifactId: null,
      version: answer.answerId,
      answerId: answer.answerId,
      submittedOn: answer.stated.submittedOn ?? null,
      period,
      state: 'outside',
      locked: false,
      booksComplete: answer.stated.booksComplete ?? null,
      contradicted: null,
      filedOtherwise: false,
      preparedAt: null,
      summary: figures(period),
    }));
  const returns = [...prepared, ...elsewhere];
  const found: StandingReturn[] = [];
  for (const row of returns)
    found.push({
      ...row,
      underFacility: null,
      onPaper: false,
      asConfirmed: false,
      ...(row.state === 'outside'
        ? await filedSumsOf(tx, companyId, { ...row, otherwise: row.filedOtherwise }, returns)
        : untold),
    });
  await leftOutOnPaper(tx, companyId, found, confirmed);
  return found.filter((row) => rejected || inForce(row));
}

type PreparedReturn = Awaited<ReturnType<typeof standingReturns>>[number];
/** A confirmed difference of a return filed outside from the books, theirs less the books', in bani. */
export interface ConfirmedDifference {
  period: string;
  difference: string;
}
/** Whether a return filed outside carried sums that a facility or insolvency bears on. */
type FiledSums = 'carried' | 'leftOut' | 'unknown';
export type StandingReturn = Omit<PreparedReturn, 'artifactId'> & {
  /** Null for one never prepared here. */
  artifactId: string | null;
  version: string;
  answerId: string | null;
  submittedOn: string | null;
  booksComplete: boolean | null;
  contradicted: { payable: number; negative: number } | null;
  filedOtherwise: boolean;
  filedSums: FiledSums | null;
  /** For one filed outside whose sums no return prepared here left out: the state that bears on
   * them. */
  underFacility: { facility: CarriedFacility; since: string } | null;
  /** Whether the sums are the older debt that a confirmed difference is about, with no facility. */
  onPaper: boolean;
  /** Whether that difference is the whole of them, so that they are left out as confirmed. */
  asConfirmed: boolean;
  /** Of the sums, the part a person said it carried, in whole lei, and the sum it is of. */
  part: { unpaid?: CarriedPart; negative?: CarriedPart } | null;
  /** Whether its balance agrees with the books with the sums and without them. */
  fitsBoth: boolean;
  /** Whether the books hold in it VAT of before the opening, which it may have left out instead. */
  olderVat?: boolean;
  /** Whether a person said what it carried of them (`vat.filedCarried`). */
  stated: boolean;
};

export interface CarriedPart {
  carried: string;
  of: string;
  leftOut: string;
}

/** Of the authorized returns of a period, latest first, the one that counts: the one ANAF holds,
 * else the latest. */
function versionOf<Row extends { period: string; state: string }>(
  rows: readonly Row[],
  period: string,
) {
  const versions = rows.filter((row) => row.period === period);
  return versions.find(({ state }) => isFiled(state)) ?? versions[0];
}

/**
 * What the returns filed outside left out under a facility or insolvency, where no return prepared
 * here says it: the unpaid VAT carried into the period when the facility began in it or by the day
 * of the filing, or the negative balance when the insolvency was opened in it. Only the first return
 * filed after a facility leaves a debt out: not one after a return that did, or that was itself
 * filed after the facility began, as is any whose period had not ended then. The books with the sum
 * or without it give the balance filed; when neither does, or both do, a person says
 * (`vat.filedCarried`). Each counts what those before it left out.
 *
 * Without a facility, a difference a person confirmed that is, within the rounding, the whole unpaid
 * VAT of the returns before it is that VAT left out; any other below the books' is asked about.
 */
async function leftOutOnPaper(
  tx: Transaction,
  companyId: string,
  returns: StandingReturn[],
  given: readonly ConfirmedDifference[],
) {
  const asked = returns
    .filter(
      (row) =>
        row.state === 'outside' &&
        (row.artifactId === null || row.filedOtherwise) &&
        row.filedSums === null &&
        row.submittedOn !== null &&
        !row.summary.unstated,
    )
    .sort((a, b) => (vatPeriodStart(a.period) < vatPeriodStart(b.period) ? -1 : 1));
  if (!asked.length) return;
  const { loaded: company } = await loadState(tx, companyId, { profile: true });
  const facts = company.profile.filter(
    (fact) => fact.axis === 'tax.facilities' && fact.value !== 'state_aid',
  );
  const confirmed = [
    ...given,
    ...returns.flatMap((row) => (inForce(row) ? (row.summary.outsideDifferences ?? []) : [])),
  ];
  const answered = new Set(
    (
      await tx.all<{ period: string }>(sql`
        select distinct q.subject_id as period from acc_questions q
        join acc_question_answers r on r.company_id = q.company_id and r.question_id = q.id
        where q.company_id = ${companyId} and q.kind = 'vat.filedCarried'`)
    ).map(({ period }) => period),
  );
  if (!facts.length && !confirmed.length && !answered.size) return;
  const states = await decisionStates(tx, companyId);
  const opening = await openingVat(tx, companyId);
  const standing = returns.filter(inForce);
  for (const row of asked) {
    const [start, end] = [vatPeriodStart(row.period), vatPeriodEnd(row.period)];
    const began = facts.findLast(
      (fact) =>
        start >= negativeLeftOutFrom.insolvency &&
        fact.effectiveFrom >= start &&
        fact.effectiveFrom <= row.submittedOn! &&
        (carriedFacilities as readonly string[]).includes(fact.value),
    );
    const applied = returns.some(
      (other) =>
        began !== undefined &&
        vatPeriodStart(other.period) < start &&
        ((other.submittedOn !== null && other.submittedOn > began.effectiveFrom) ||
          (!carriedAfterAll(other) &&
            other.summary.facility?.facility === began.value &&
            other.summary.facility.since === began.effectiveFrom &&
            (other.summary.facility.leftOut ?? '0') !== '0')),
    );
    const inForce = applied ? undefined : began;
    const covering = inForce?.value as CarriedFacility | undefined;
    const opened = facts.find(
      (fact) =>
        start >= negativeLeftOutFrom.insolvency &&
        fact.value === 'insolvency' &&
        fact.effectiveFrom >= start &&
        fact.effectiveFrom <= end,
    );
    const bears = covering !== undefined || opened !== undefined;
    const said = confirmed.filter(({ period }) => period === row.period);
    if (!bears && !said.length && !answered.has(row.period)) continue;
    const eve = addDays(start, -1);
    const previous = standing.find(({ period }) => vatPeriodStanding(company, period).end === eve);
    const first = opening.date !== null && start <= opening.date;
    if (previous ? previous.summary.unstated || previous.filedSums === 'unknown' : !first) continue;
    const into = await carriedInto(tx, companyId, {
      period: row.period,
      aside: setAside(states, filingDay(row)),
      filedOn: row.submittedOn!,
      previous,
      opening: first ? opening : null,
      standing,
      declared: returns,
      company,
      opened: opening.date,
    });
    const unpaid = covering || !bears ? into.payable / 100n : 0n;
    const negative = opened ? into.negative / 100n : 0n;
    // Where the opening leaves a range, nothing says what a return took of it.
    if ((unpaid <= 0n && negative <= 0n) || into.least !== into.most) continue;
    const own = await declaredVat(tx, companyId, company, row.period, returns);
    if (!bears) {
      const sums = {
        ...row,
        onPaper: true,
        olderVat: await holdsVatBeforeOpening(tx, companyId, row.period, opening.date),
        summary: {
          ...row.summary,
          facility: { ...row.summary.facility, unpaid: '0', leftOut: String(unpaid) },
        },
      };
      const told = await statedOf(tx, companyId, sums);
      const difference = filedBalance(row) - own - into.least;
      const about = difference < 0n && said.some((item) => BigInt(item.difference) === difference);
      if (!told && !about) continue;
      const apart = difference + unpaid * 100n;
      const whole =
        !told && !sums.olderVat && apart <= roundingOf(row) && -apart <= roundingOf(row);
      Object.assign(
        row,
        sums,
        { asConfirmed: whole },
        told ?? { filedSums: whole ? 'leftOut' : 'unknown' },
      );
      continue;
    }
    const facility =
      unpaid > 0n
        ? { facility: covering!, since: inForce!.effectiveFrom }
        : { facility: 'insolvency' as const, since: opened!.effectiveFrom };
    row.underFacility = facility;
    row.summary = {
      ...row.summary,
      facility: {
        ...facility,
        ...(unpaid > 0n ? { unpaid: '0', leftOut: String(unpaid) } : {}),
        ...(negative > 0n ? { negative: '0', negativeLeftOut: String(negative) } : {}),
      },
    };
    Object.assign(
      row,
      await agreement(tx, companyId, row, own + into.least - unpaid * 100n + negative * 100n),
    );
  }
}

/** Whether a return filed outside carried the sums the one prepared here left out. */
export const carriedAfterAll = (row: { filedSums: string | null }) => row.filedSums === 'carried';

/** The sums a return's summary says it left out, in whole lei; null without any. */
export function sumsLeftOut({ facility }: VatReturnSummary) {
  const { leftOut = '0', negativeLeftOut = '0' } = facility ?? {};
  if (leftOut === '0' && negativeLeftOut === '0') return null;
  return {
    ...(leftOut === '0' ? {} : { unpaid: leftOut }),
    ...(negativeLeftOut === '0' ? {} : { negative: negativeLeftOut }),
  };
}

/** The question whether a return filed outside carried the sums left out here. */
export const filedCarriedQuestion = (
  row: Pick<
    StandingReturn,
    'period' | 'summary' | 'underFacility' | 'fitsBoth' | 'onPaper' | 'olderVat'
  >,
) => ({
  kind: 'vat.filedCarried',
  subject: { kind: 'vatPeriod', id: row.period },
  params: {
    ...sumsLeftOut(row.summary),
    ...(row.underFacility ? { underFacility: row.underFacility } : {}),
    ...(row.fitsBoth ? { fitsBoth: true as const } : {}),
    ...(row.onPaper ? { onPaper: true as const } : {}),
    ...(row.olderVat ? { olderVat: true as const } : {}),
    filed: {
      payable: String(row.summary.balances?.R41_2 ?? 0),
      negative: String(row.summary.balances?.R42_2 ?? 0),
    },
  },
});

/**
 * Whether a return filed outside carried the sums the one prepared here left out: the period's VAT
 * in the books, by the days it declares, and the other balances carried in, with the sums or without
 * them, give its balance.
 * When both do or neither, a person says (`vat.filedCarried`). Null for a return without such sums.
 */
async function filedSumsOf(
  tx: Transaction,
  companyId: string,
  row: { period: string; summary: VatReturnSummary; otherwise: boolean },
  returns: readonly { period: string }[],
): Promise<Told> {
  const sums = sumsLeftOut(row.summary);
  if (!sums) return untold;
  const { balances, rows } = row.summary;
  if (!row.otherwise || !balances) return { ...untold, filedSums: 'leftOut' };
  const { loaded: company } = await loadState(tx, companyId, { profile: true });
  const own = await declaredVat(tx, companyId, company, row.period, returns);
  return agreement(
    tx,
    companyId,
    { ...row, underFacility: null, fitsBoth: false, onPaper: false },
    own + inBani(rows?.R35_2) + inBani(rows?.R36_2) - inBani(rows?.R38_2),
  );
}

const inBani = (lei: number | string | undefined) => BigInt(lei ?? 0) * 100n;

/** The VAT in the books that a period's return declares, by the days it holds. */
async function declaredVat(
  tx: Transaction,
  companyId: string,
  company: Loaded,
  period: string,
  returns: readonly { period: string }[],
) {
  const ranges = declaredRanges(company, period, returns);
  const { loaded } = await loadState(tx, companyId, {
    taxPeriods: ranges.map((range) => ({ tax: 'VAT', period: range.period })),
    profile: true,
  });
  return ranges.reduce((sum, range) => sum + periodVat(loaded, range, []), 0n);
}

/** What is known of the sums a return filed outside may have carried; `summary` where it carried a
 * part of them. */
type Told = Pick<StandingReturn, 'filedSums' | 'fitsBoth' | 'stated' | 'part'> &
  Partial<Pick<StandingReturn, 'summary'>>;
const untold: Told = { filedSums: null, fitsBoth: false, stated: false, part: null };
type Asked = Parameters<typeof filedCarriedQuestion>[0];

/** What a return closed with, in bani: to pay, or below zero to recover. */
const filedBalance = ({ summary: { balances } }: Pick<StandingReturn, 'summary'>) =>
  inBani(balances?.R41_2) - inBani(balances?.R42_2);
/** The return's own rounding, and half a leu for each balance it carried in. */
const roundingOf = ({ period }: Pick<StandingReturn, 'period'>) => {
  const end = vatPeriodEnd(period);
  return 150n + d300RoundingBani({ year: Number(end.slice(0, 4)), month: Number(end.slice(5, 7)) });
};

/** Which of the two a filed balance agrees with, the books `without` the sums left out or with
 * them; what a person answered where it is both or neither. */
async function agreement(
  tx: Transaction,
  companyId: string,
  row: Asked,
  without: bigint,
): Promise<Told> {
  const sums = sumsLeftOut(row.summary)!;
  const [filed, rounding] = [filedBalance(row), roundingOf(row)];
  const agrees = (books: bigint) => filed - books <= rounding && books - filed <= rounding;
  const left = agrees(without);
  if (left !== agrees(without + inBani(sums.unpaid) - inBani(sums.negative)))
    return { ...untold, filedSums: left ? 'leftOut' : 'carried' };
  const told = await statedOf(tx, companyId, row);
  return { ...(told ?? { ...untold, filedSums: 'unknown' }), fitsBoth: left };
}

/** What a person answered about the sums; null while nobody has. */
async function statedOf(tx: Transaction, companyId: string, row: Asked): Promise<Told | null> {
  const sums = sumsLeftOut(row.summary)!;
  const asked = hashOf(filedCarriedQuestion({ ...row, fitsBoth: false, olderVat: false }).params);
  const answers = await tx.all<{ params: string; value: string }>(sql`
    select q.params_json as params, r.value_json as value
    from acc_questions q
    join acc_question_answers r on r.company_id = q.company_id and r.question_id = q.id
    where q.company_id = ${companyId} and q.kind = 'vat.filedCarried' and q.subject_id = ${row.period}
    order by coalesce(r.engine_at, 0), q.id, r.seq`);
  // The question about the same sums, whichever way its text put the comparison.
  const found = answers.findLast(({ params }) => {
    const {
      fitsBoth: _,
      olderVat: __,
      ...rest
    } = JSON.parse(params) as {
      fitsBoth?: true;
      olderVat?: true;
    };
    return hashOf(rest) === asked;
  });
  if (!found) return null;
  const answer = JSON.parse(found.value) as VatFiledCarriedAnswer;
  const told = { ...untold, stated: true };
  if (!answer.carried) return { ...told, filedSums: 'leftOut' };
  // What it left out after all: the rest of a sum it carried a part of.
  const rest = (sum = '0', part = sum) => BigInt(sum) - BigInt(part);
  const unpaid = rest(sums.unpaid, answer.unpaid);
  const negative = rest(sums.negative, answer.negative);
  if (unpaid === 0n && negative === 0n) return { ...told, filedSums: 'carried' };
  const { facility } = row.summary;
  const plus = (carried = '0', sum = '0', left: bigint) =>
    String(BigInt(carried) + BigInt(sum) - left);
  const part = (of: string, left: bigint) => ({
    carried: plus('0', of, left),
    of,
    leftOut: String(left),
  });
  return {
    ...told,
    filedSums: 'leftOut',
    part: {
      ...(sums.unpaid ? { unpaid: part(sums.unpaid, unpaid) } : {}),
      ...(sums.negative ? { negative: part(sums.negative, negative) } : {}),
    },
    summary: {
      ...row.summary,
      facility: {
        ...facility,
        ...(sums.unpaid
          ? { unpaid: plus(facility?.unpaid, sums.unpaid, unpaid), leftOut: String(unpaid) }
          : {}),
        ...(sums.negative
          ? {
              negative: plus(facility?.negative, sums.negative, negative),
              negativeLeftOut: String(negative),
            }
          : {}),
      },
    },
  };
}

/**
 * The day a restructuring agreement was confirmed or a plan homologated, by the period whose
 * question (`vat.carried`) a person answered last: null for „not yet”. Only the question about the
 * company as it is now counts: the restructuring recorded, and the negative balance of the return
 * that stands before the period.
 */
export async function confirmationDays(
  tx: Transaction,
  companyId: string,
  profile: Loaded['profile'],
  standing: readonly StandingReturn[],
) {
  const rows = await tx.all<{
    period: string;
    since: string;
    negative: string;
    confirmedOn: string | null;
  }>(sql`
    select q.subject_id as period, json_extract(q.params_json, '$.since') as since,
      json_extract(q.params_json, '$.negative') as negative,
      json_extract(r.value_json, '$.confirmedOn') as confirmedOn
    from acc_questions q
    join acc_question_answers r on r.company_id = q.company_id and r.question_id = q.id
    where q.company_id = ${companyId} and q.kind = 'vat.carried'
      and json_extract(q.params_json, '$.facility') = 'restructuring'
      and json_extract(q.params_json, '$.negative') is not null
    order by coalesce(r.engine_at, 0), q.id, r.seq`);
  const days = new Map<string, { period: string; since: string; confirmedOn: string | null }>();
  for (const { negative, ...row } of rows) {
    const recorded = profile.some(
      (fact) =>
        fact.axis === 'tax.facilities' &&
        fact.value === 'restructuring' &&
        fact.effectiveFrom === row.since,
    );
    const eve = addDays(vatPeriodStart(row.period), -1);
    const before = standing.find((item) => vatPeriodEnd(item.period) === eve)?.summary;
    const balance = before && (before.refundRequested ? 0 : (before.balances?.R42_2 ?? 0));
    if (recorded && (balance === undefined || String(balance) === negative))
      days.set(row.period, row);
  }
  return days;
}

/** What the returns of the periods that start before a day left out, each its own sum: of rd. 38
 * (`unpaid`) and of rd. 41 (`negative`), the balance that stays to recover in the books and in no
 * later return. A return filed outside that seems to carry them after all left out nothing, and a
 * refund the return before asked for claims its balance itself. One ANAF rejected counts, when it is
 * among them, until its period is opened again: the returns after it were made with those sums out. */
export function leftOutBefore(standing: readonly StandingReturn[], day: string) {
  const unpaid = new Map<string, bigint>();
  const negative = new Map<string, bigint>();
  for (const row of standing) {
    const { period, summary } = row;
    if (vatPeriodStart(period) >= day || carriedAfterAll(row)) continue;
    const { leftOut = '0', negativeLeftOut = '0' } = summary.facility ?? {};
    if (leftOut !== '0') unpaid.set(period, BigInt(leftOut) * 100n);
    const eve = addDays(vatPeriodStart(period), -1);
    const before = standing.find((row) => vatPeriodEnd(row.period) === eve);
    if (negativeLeftOut !== '0' && !before?.summary.refundRequested)
      negative.set(period, BigInt(negativeLeftOut) * 100n);
  }
  return { unpaid, negative };
}

/**
 * The periods whose D300 ANAF holds, as the VAT booked after it is placed. For one filed outside
 * its record decides, whatever was authorized here: while the books do not hold all it declares,
 * each operation says whether the return held it.
 */
export async function vatFilings(
  tx: Transaction,
  companyId: string,
  /** The periods filed outside that differ from the books. */
  differing: () => Promise<ReadonlyMap<string, bigint>>,
): Promise<VatFilings> {
  const filings = new Map<string, FilingState>();
  const returns = (await standingVatReturns(tx, companyId)).reverse();
  const differ = returns.some((row) => row.booksComplete) ? await differing() : null;
  for (const row of returns) {
    if (!isFiled(row.state)) continue;
    if (row.state === 'submitted') filings.set(row.period, 'waiting');
    else if (row.booksComplete && differ?.has(row.period)) filings.set(row.period, 'differs');
    else if (row.state === 'accepted' || row.booksComplete) filings.set(row.period, 'final');
    else filings.set(row.period, row.booksComplete === null ? 'unknown' : 'open');
  }
  return filings;
}

/** The operation a proposal is about, as the question `vat.filedContent` names it. */
export const operationSubject = (subject: string) => ({
  kind: 'operation',
  id: subject.length <= 200 ? subject : hashOf(subject),
});

/**
 * Whether the returns filed outside held an operation, by period: the latest answer a person gave
 * about it. An operation booked in such a period, then taken out by a storno declared later, was
 * declared once and withdrawn: what books it again is no longer in that return.
 */
export async function filedContents(
  tx: Transaction,
  companyId: string,
  /** The subject of the operation: for a storno, that of the entry it reverses. */
  subject: string,
  reversal: boolean,
  filings: VatFilings,
): Promise<{ said: ReadonlyMap<string, FiledContent>; readSet: ReadSetEntry[] }> {
  const said = new Map<string, FiledContent>();
  const readSet: ReadSetEntry[] = [];
  const open = [...filings].filter(([, state]) => state === 'open').map(([period]) => period);
  if (!open.length) return { said, readSet };
  const operation = operationSubject(subject);
  const answers = await tx.all<{
    period: string;
    questionId: string;
    answerId: string;
    value: string;
  }>(sql`
    select json_extract(q.params_json, '$.period') as period, q.id as questionId, r.id as answerId,
      r.value_json as value
    from acc_questions q
    join acc_question_answers r on r.company_id = q.company_id and r.question_id = q.id
    where q.company_id = ${companyId} and q.kind = 'vat.filedContent'
      and q.subject_kind = ${operation.kind} and q.subject_id = ${operation.id}
    order by coalesce(r.engine_at, 0), q.id, r.seq`);
  for (const period of open) {
    const answer = answers.findLast((row) => row.period === period);
    if (answer) {
      const { held } = JSON.parse(answer.value) as VatFiledContentAnswer;
      said.set(period, held ? 'held' : 'left_out');
      readSet.push({ kind: 'answer', id: answer.questionId, version: answer.answerId });
    }
  }
  if (reversal) return { said, readSet };
  const withdrawn = await tx.all<{ period: string }>(sql`
    select distinct json_extract(t.attributes_json, '$.correctsTaxPeriod') as period
    from acc_proposals p
    join acc_entries e on e.company_id = p.company_id and e.proposal_id = p.id
    join acc_proposals rp on rp.company_id = p.company_id and rp.subject_key = 'reverse:' || e.id
    join acc_entries re on re.company_id = rp.company_id and re.proposal_id = rp.id
    join acc_tax_entries t on t.company_id = re.company_id and t.entry_id = re.id
    where p.company_id = ${companyId} and p.subject_key = ${subject} and t.tax = 'VAT'
      and t.tax_period <> json_extract(t.attributes_json, '$.correctsTaxPeriod')
      and json_extract(t.attributes_json, '$.regularizes')
        = json_extract(t.attributes_json, '$.correctsTaxPeriod')`);
  for (const { period } of withdrawn) if (open.includes(period)) said.set(period, 'left_out');
  return { said, readSet };
}

/** The filed returns of a kind and period, whatever was prepared for it since. */
export async function filedReturns(
  tx: Transaction,
  companyId: string,
  kind: string,
  period: string,
) {
  const returns: { period: string; state: string }[] =
    kind === 'D300'
      ? await standingVatReturns(tx, companyId)
      : await standingReturns(tx, companyId, kind);
  return returns.filter((row) => row.period === period && isFiled(row.state));
}

/** Whether ANAF accepted a return of the kind for the period before, here or filed outside the
 * engine: the next one rectifies it, whatever was prepared or replaced in between. `waiting` counts
 * one submitted, its answer not recorded yet, too; `here` leaves out those filed outside. */
export async function rectifiesFiled(
  tx: Transaction,
  companyId: string,
  kind: string,
  period: string,
  { waiting = false, here = false } = {},
) {
  const [found] = await tx.all<{ one: number }>(sql`
    select 1 as one from acc_artifacts a
    join acc_artifact_events e on e.company_id = a.company_id and e.artifact_id = a.id
    where a.company_id = ${companyId} and a.kind = ${kind} and a.period = ${period}
      and (e.state = 'accepted' or (${waiting ? 1 : 0} and e.state = 'submitted'
        and not exists (select 1 from acc_artifact_events l
          where l.company_id = e.company_id and l.artifact_id = e.artifact_id and l.seq > e.seq)))
    union all
    select 1 from acc_questions q
    join acc_question_answers r on r.company_id = q.company_id and r.question_id = q.id
    where q.company_id = ${companyId} and q.kind = 'obligation.filed'
      and q.subject_kind = 'obligation' and q.subject_id = ${`${kind}/${period}`}
      and ${here ? 0 : 1}
    limit 1`);
  return found !== undefined;
}

/** The periods of filed returns whose answer is still to be recorded, and of the others. */
export function filedPeriods(returns: { period: string; state: string }[]) {
  const named = (waiting: boolean) =>
    [
      ...new Set(
        returns.filter((row) => (row.state === 'submitted') === waiting).map((row) => row.period),
      ),
    ]
      .sort()
      .join(', ');
  return { waiting: named(true), final: named(false) };
}

/**
 * The storno of an operation said to be in a return filed outside, whose books hold more than it
 * declares by as much: the operation is likely the one the return left out. Declared as taken back
 * it would leave its VAT in the period for good, so the answers are put right first.
 */
export function doubtfulStorno(
  moved: readonly Regularized[],
  filings: VatFilings,
  differences: ReadonlyMap<string, bigint>,
): Issue[] {
  const taken = new Map<string, bigint>();
  for (const { entry, from } of moved)
    if (filings.get(from) === 'open')
      taken.set(
        from,
        (taken.get(from) ?? 0n) +
          (entry.direction === 'output' ? -entry.taxBani : entry.deductibleBani),
      );
  const size = (bani: bigint) => (bani < 0n ? -bani : bani);
  return [...taken].flatMap(([period, vat]): Issue[] => {
    const difference = differences.get(period);
    if (difference === undefined || size(difference + vat) >= size(difference)) return [];
    return [
      {
        code: 'VAT_FILED_CONTENT_DOUBT',
        severity: 'block',
        message: `Operațiunea stornată este declarată ca fiind cuprinsă în decontul de TVA pentru ${period}, depus în afara xFactura, dar fără ea registrele s-ar apropia de acel decont (diferență acum: ${lei(size(difference))} lei). Dacă decontul nu o cuprinde, corectați întâi răspunsul, apoi stornați-o. Dacă o cuprinde, rezolvați întâi diferența: găsiți operațiunea din registre pe care decontul nu o cuprinde.`,
        details: { period, difference: lei(difference) },
      },
    ];
  });
}

/** A period whose return was authorized here and is not known to be filed: what to do. */
export const lockedPeriodMessage = (period: string) =>
  `Declarația de TVA pentru ${period} este autorizată în xFactura, dar nu este înregistrată ca depusă. Dacă ați depus-o, înregistrați depunerea și răspunsul ANAF: operațiunea intră apoi în primul decont nedepus. Dacă nu ați depus-o sau ANAF a respins-o, redeschideți perioada pentru corectare, înregistrați operațiunea, apoi pregătiți și autorizați declarația care o înlocuiește.`;

/** A month whose special return (D301) was authorized here: it is corrected by another one, never
 * by a later return. */
export const lockedSpecialMessage = (month: string) =>
  `Decontul special de TVA (D301) pentru ${periodName(month)} este autorizat în xFactura, iar operațiunea ține de el, nu de decontul de TVA. Redeschideți perioada decontului special pentru corectare, înregistrați operațiunea, apoi pregătiți și autorizați decontul special care îl înlocuiește.`;

/** The storno, in a later month, of an acquisition of the special return. It takes an entry posted by
 * mistake out of the acquisition's month (OPANAF nr. 592/2016: a D301 is corrected by a rectifying
 * one). A price reduced or a contract cancelled since is another matter: its VAT is adjusted on the
 * day of the event (Codul fiscal art. 282 alin. (9), art. 287), and the form takes no negative
 * amount, so whoever approves says which of the two it is. */
export function specialStornoIssues(effect: Effect, loaded: Loaded): Issue[] {
  const months = new Set(
    effect.taxEntries.filter(inSpecialReturn).flatMap((entry) => {
      const origin = loaded.entries.get(entry.originTaxEntry?.split(':')[0] ?? '');
      const point = origin?.taxEntries.find(inSpecialReturn)?.taxPoint.slice(0, 7);
      return point && point < effect.date.slice(0, 7) ? [point] : [];
    }),
  );
  const union = effect.taxEntries.some(
    (entry) => inSpecialReturn(entry) && entry.code === crossBorderCodes.purchase.eu,
  );
  return [...months].map((month) => ({
    code: 'SPECIAL_RETURN_RECTIFICATION',
    severity: 'ack',
    message: `Stornarea scoate achiziția din decontul special de TVA (D301) pentru ${periodName(month)}. Dacă decontul nu este depus încă, se pregătește fără ea; dacă este depus, depuneți pentru aceeași lună un decont special rectificativ. Niciun alt decont nu preia diferența.${union ? ' Se schimbă și D390 pentru aceeași lună: dacă este depusă, depuneți una rectificativă.' : ''}\nConfirmați că achiziția a fost înregistrată din greșeală. Dacă furnizorul a redus prețul sau a anulat factura mai târziu, nu o stornați: TVA se ajustează la data acelui eveniment (art. 282 alin. (9) și art. 287 din Codul fiscal), iar decontul special nu admite valori negative. Întrebați organul fiscal cum se declară reducerea.`,
    details: { month },
  }));
}

/** The storno, on a day of registration, of a service booked as a VAT payer's, chargeable on a day
 * outside VAT, that no filed D300 declared: a D300 leaves the service out and takes the storno. Its
 * own date is the right one, and no filed return refuses it, since the service's period is not
 * filed. An entry itself dated on a day of registration has no such date: its storno is confirmed.
 */
export function undeclaredStornoIssues(
  reversed: PostedEntry | undefined,
  effect: Effect,
  registered: (day: LocalDate) => boolean,
  filed: (period: string) => boolean,
): Issue[] {
  const services: readonly string[] = Object.values(crossBorderCodes.purchase);
  const found = reversed?.taxEntries.some(
    (entry) =>
      services.includes(entry.code) &&
      !inSpecialReturn(entry) &&
      !registered(entry.taxPoint) &&
      !(entry.taxPeriod && filed(entry.taxPeriod)),
  );
  if (!found || !registered(effect.date)) return [];
  const own = roDate(reversed!.date);
  if (registered(reversed!.date)) {
    const outside = reversed!.taxEntries.find(({ taxPoint }) => !registered(taxPoint))!.taxPoint;
    return [
      {
        code: 'SERVICE_NOT_DECLARED',
        severity: 'ack',
        message: `Serviciul stornat nu este cuprins în niciun decont de TVA depus, iar la data exigibilității lui (${roDate(outside)}) firma nu era înregistrată în scopuri de TVA. La data înregistrării (${own}) firma era însă înregistrată, deci nici stornarea la acea dată nu evită diferența: următorul decont de TVA va scădea o sumă pe care niciun decont nu a cuprins-o. Întrebați contabilul cum se corectează, apoi confirmați.`,
        details: { taxPoint: outside },
      },
    ];
  }
  return [
    {
      code: 'SERVICE_NOT_DECLARED',
      severity: 'block',
      message: `Serviciul stornat nu este cuprins în niciun decont de TVA depus, iar la data lui firma nu era înregistrată în scopuri de TVA: datată la ${roDate(effect.date)}, stornarea ar scădea din decontul de TVA o sumă pe care niciun decont nu a cuprins-o. Datați-o la ${own}, data înregistrării. Dacă luna aceea sau una de după ea este închisă, redeschideți-o întâi.`,
      details: { date: reversed!.date },
    },
  ];
}

/** The services bought from abroad, chargeable until a day, whose return is not the one of the
 * company's status on their day, as recorded now: the registration was recorded, or moved, after
 * they were booked. The return an entry was booked for (`inSpecialReturn`) declares it, holds its
 * lock and takes its storno, so the entry is put right by a storno and a new booking. `registered`:
 * the D300's, booked for the D301; the others are the D301's, booked as a VAT payer's. `reversed`:
 * the storno is posted, the new booking is not. An invoice's last booking counts. Once the D300 that
 * holds a service is filed, a later one takes the storno only if dated on a day of registration.
 */
export async function misbookedServices(
  tx: Transaction,
  companyId: string,
  profile: Loaded['profile'],
  until: string,
) {
  const rows = await tx.all<{
    number: string | null;
    date: string;
    taxPoint: LocalDate;
    taxPeriod: string;
    special: number;
    reversed: number;
  }>(sql`
    with bought as (
      select t.*, e.seq, e.date, row_number() over (
          partition by coalesce(t.document_id, t.entry_id) order by e.seq desc, t.tax_no) as nth,
        exists (select 1 from acc_tax_entries r
          where r.company_id = t.company_id and r.key like 'reversal:%'
            and r.origin_tax_entry = t.entry_id || ':' || t.key) as reversed
      from acc_tax_entries t
      join acc_entries e on e.company_id = t.company_id and e.id = t.entry_id
      where t.company_id = ${companyId} and t.tax = 'VAT' and t.direction = 'output'
        and t.code in (${crossBorderCodes.purchase.eu}, ${crossBorderCodes.purchase.nonEu})
        and t.key not like 'reversal:%')
    select d.number, b.date, b.tax_point as taxPoint, b.tax_period as taxPeriod, b.reversed,
      coalesce(json_extract(b.attributes_json, '$.return'), '') = 'D301' as special
    from bought b
    left join acc_documents d on d.company_id = b.company_id and d.id = b.document_id
    where b.nth = 1 and b.tax_point <= ${until}
      and not (b.reversed and exists (select 1 from acc_proposals p
        join acc_entries n on n.company_id = p.company_id and n.proposal_id = p.id
        where p.company_id = b.company_id and p.subject_key = 'document:' || b.document_id
          and ${entryStands('n')}))
    order by b.seq`);
  if (!rows.length) return [];
  const payer = (day: string) =>
    factInEffect(profile, 'vat.status', day as LocalDate)?.value === 'normal_vat';
  const filed = new Set(
    (await standingVatReturns(tx, companyId))
      .filter(({ state }) => isFiled(state))
      .map(({ period }) => period),
  );
  const way = (row: (typeof rows)[number]) => {
    const reopen = `Dacă o oprește un decont autorizat, redeschideți întâi perioada lui. Dacă ați plătit furnizorul${row.special ? ' sau TVA din decontul special' : ''}, stornați întâi plata.`;
    if (row.special || !filed.has(row.taxPeriod))
      return `Stornați înregistrarea la data ei (${roDate(row.date)}), apoi înregistrați factura din nou. ${reopen}`;
    const next = profile
      .map(({ effectiveFrom }) => effectiveFrom)
      .filter((day) => day > row.taxPoint && payer(day))
      .sort()[0];
    return next
      ? `Decontul de TVA în care este cuprins este depus: stornați înregistrarea într-o zi în care firma este înregistrată în scopuri de TVA (începând cu ${roDate(next)}), ca stornarea să intre în primul decont nedepus, apoi înregistrați factura din nou. ${reopen}`
      : `Decontul de TVA în care este cuprins este depus, iar firma nu mai este înregistrată în scopuri de TVA după acea dată: stornați înregistrarea după ${roDate(vatPeriodEnd(row.taxPeriod))}, apoi înregistrați factura din nou. ${reopen} Niciun decont de TVA nu mai preia stornarea: întrebați organul fiscal cum se corectează decontul depus.`;
  };
  return rows.flatMap((row) => {
    const registered = payer(row.taxPoint);
    if (registered !== Boolean(row.special)) return [];
    const name = `Serviciul din factura ${row.number ?? 'fără număr'}, cu TVA exigibilă la ${roDate(row.taxPoint)},`;
    const belongs = registered
      ? 'decontul de TVA (D300), cu taxare inversă'
      : 'decontul special (D301), fără deducere';
    const { taxPoint } = row;
    if (row.reversed)
      return [
        {
          registered,
          reversed: true,
          taxPoint,
          code: 'SERVICE_REVERSED',
          message: `${name} a fost stornat și nu este înregistrat din nou, deci nu este cuprins în niciun decont. El ține de ${belongs}: înregistrați factura din nou. Dacă factura nu trebuie înregistrată, nu aveți nimic de făcut.`,
        },
      ];
    const booked = registered
      ? 'decontul special (D301), deși la acea dată firma era înregistrată'
      : 'decontul de TVA (D300), deși la acea dată firma nu era înregistrată';
    return [
      {
        registered,
        reversed: false,
        taxPoint,
        code: 'SERVICE_OTHER_RETURN',
        message: `${name} este înregistrat pentru ${booked} în scopuri de TVA. El ține de ${belongs}, și nu este cuprins acolo. ${way(row)}`,
      },
    ];
  });
}

const lei = (bani: bigint) => formatMoney(bani, 'RON');

/** What the approver of an entry reads when its VAT goes in a later return than its period's. */
export function regularizationIssues(
  {
    moved,
    stop,
    held,
  }: { moved: Regularized[]; stop: RegularizationStop | null; held: string | null },
  /** The operation a statement is asked about: its subject, and its entry's description. */
  operation: { subject: string; description: string },
  /** Whether the company is a VAT payer on a day: a D300 leaves out what is dated on another. */
  registered: (day: LocalDate) => boolean,
  /** Whether a period's D300 is filed: it declared what is recorded in its period. */
  filed: (period: string) => boolean,
): Issue[] {
  if (stop) {
    const { period } = stop;
    if (stop.reason === 'content')
      return [
        questionIssue(
          'VAT_FILED_CONTENT',
          `Decontul de TVA pentru ${period} este depus în afara xFactura, iar registrele nu cuprind încă tot ce declară el. Spuneți dacă ${stop.reversal ? 'operațiunea stornată' : 'operațiunea'} este cuprinsă în acel decont: ${
            stop.reversal
              ? `dacă este, stornarea se declară în primul decont nedepus; dacă nu, stornarea o anulează în ${period}.`
              : `dacă este, TVA rămâne în ${period}; dacă a fost omisă, TVA intră în primul decont nedepus.`
          }`,
          {
            kind: 'vat.filedContent',
            subject: operationSubject(operation.subject),
            params: { period, operation: operation.description.slice(0, 300) },
          },
        ),
      ];
    if (stop.reason === 'waiting')
      return [
        {
          code: 'VAT_RETURN_WAITING',
          severity: 'block',
          message: `Decontul de TVA pentru ${period} este depus, dar răspunsul ANAF nu este înregistrat: înregistrați întâi răspunsul. Dacă ANAF l-a acceptat, TVA din această operațiune intră în primul decont nedepus; dacă l-a respins, redeschideți perioada și cuprindeți operațiunea în decontul ei.`,
          details: { period },
        },
      ];
    if (stop.reason === 'unknown') {
      const { payable, negative } = d300BalanceNames(period);
      return [
        {
          code: 'VAT_RETURN_CONTENT',
          severity: 'block',
          message: `Decontul de TVA pentru ${period} este înregistrat ca depus în afara xFactura, fără să se știe dacă această operațiune este cuprinsă în el. Completați înregistrarea depunerii: ${payable} și ${negative}, dacă s-a cerut rambursarea și dacă toate operațiunile din decont sunt deja înregistrate.`,
          details: { period },
        },
      ];
    }
    if (stop.reason === 'differs')
      return [
        {
          code: 'VAT_RETURN_DIFFERS',
          severity: 'block',
          message: `Decontul de TVA pentru ${period}, depus în afara xFactura, diferă de registre, deși este înregistrat ca având toate operațiunile în ele. Completați întâi din nou înregistrarea depunerii și răspundeți că nu toate operațiunile din decont sunt în registre; apoi spuneți dacă decontul cuprinde ${stop.reversal ? 'operațiunea stornată' : 'operațiunea'}. Dacă diferența este justificată, confirmați-o cu un motiv în decontul următor.`,
          details: {
            period,
            question: {
              kind: 'obligation.filed',
              subject: { kind: 'obligation', id: `D300/${period}` },
              params: { kind: 'D300', period },
            },
          },
        },
      ];
    if (stop.reason === 'prorata_year')
      return [
        {
          code: 'PRORATA_LATE_YEAR',
          severity: 'block',
          message: `Decontul pentru ${period} este depus, iar TVA s-ar deduce în ${stop.to}, în alt an: deducerea pe bază de pro rata între doi ani (art. 300 alin. (11) și (14) din Codul fiscal) nu este încă acoperită.`,
          details: { period, to: stop.to },
        },
      ];
    return [
      {
        code: 'VAT_NO_LATER_RETURN',
        severity: 'block',
        message: `Decontul de TVA pentru ${period} este depus, iar din ${stop.to} compania nu mai este înregistrată în scopuri de TVA: nu există un decont ulterior care să cuprindă TVA din această operațiune. xFactura nu acoperă încă declararea ei: cereți sfatul unui consultant fiscal.`,
        details: { period, to: stop.to },
      },
    ];
  }
  if (!moved.length)
    return held === null
      ? []
      : [
          {
            code: 'VAT_IN_FILED_RETURN',
            severity: 'info',
            message: `TVA din această înregistrare rămâne în ${held}, al cărui decont este depus în afara xFactura: niciun decont pregătit aici nu o mai declară.`,
            details: { period: held },
          },
        ];
  const { from, to } = moved[0]!;
  const release = moved.find((item) => item.release)?.release;
  const corrects = moved.some((item) => item.corrects);
  const storno = moved.some(({ entry }) => entry.key.startsWith('reversal:'));
  // A purchase that deducts nothing changes no row of the return.
  const declared = moved.filter(
    ({ entry }) => entry.direction === 'output' || entry.deductibleBani !== 0n,
  );
  // By their numbers on the 2026 form, the order's; the text names them by the return's own form.
  const rows = [
    ...new Set(declared.flatMap(({ entry }) => regularizationRow(entry)?.row ?? [])),
  ].sort((a, b) => Number(a) - Number(b));
  const sum = (direction: 'output' | 'input') =>
    declared.reduce(
      (total, { entry }) =>
        entry.direction !== direction
          ? total
          : total + (direction === 'output' ? entry.taxBani : entry.deductibleBani),
      0n,
    );
  const [collected, deducted] = [sum('output'), sum('input')];
  const amounts = [
    collected && `TVA colectată ${lei(collected)} lei`,
    deducted && `TVA dedusă ${lei(deducted)} lei`,
  ].filter(Boolean);
  const union = moved.some(({ entry }) => /^(AIC-|RC-EU-SERV|EXP-EU-SERV|EX-IC)/.test(entry.code));
  const where = rows.length
    ? `la ${rows.length === 1 ? 'rândul' : 'rândurile'} ${rows.map((row) => d300PrintedRow(row, to) ?? row).join(', ')}`
    : 'la rândul obișnuit al operațiunii';
  const undeclared =
    storno &&
    declared.length > 0 &&
    declared.every(({ entry }) => regularizationRow(entry) && !registered(entry.taxPoint));
  // The operation taken back waits for a return not filed, which leaves it out as well.
  const absent =
    undeclared &&
    declared.every(({ entry }) => {
      const origin = entry.attributes.correctsTaxPeriod;
      return origin !== undefined && !filed(origin);
    });
  const takes = (day: LocalDate): boolean =>
    day <= vatPeriodEnd(to) && (registered(day) || takes(addDays(day, 1)));
  return [
    {
      code: 'VAT_REGULARIZED',
      severity: storno ? 'ack' : 'info',
      message: [
        absent
          ? `Decontul de TVA pentru ${from} este depus fără operațiunea stornată: datată la ${roDate(declared[0]!.entry.taxPoint)}, când firma nu era înregistrată în scopuri de TVA, stornarea nu schimbă niciun decont de TVA.`
          : undeclared
            ? `Decontul de TVA pentru ${from} este depus, iar la data stornării (${roDate(declared[0]!.entry.taxPoint)}) firma nu era înregistrată în scopuri de TVA: niciun decont nu preia corectarea${amounts.length ? ` (${amounts.join(', ')})` : ''}. ${
                takes(vatPeriodStart(to) as LocalDate)
                  ? `Ca să intre în decontul pentru ${to}, ${where}, datați stornarea într-o zi din ${periodName(to)} în care firma este înregistrată.`
                  : 'Întrebați organul fiscal cum se corectează decontul depus.'
              }`
            : declared.length
              ? `Decontul de TVA pentru ${from} este depus: ${corrects ? 'corectarea' : 'operațiunea'} intră în decontul pentru ${to}, ${where} (Codul fiscal, art. 323 alin. (2) și (3))${amounts.length ? `: ${amounts.join(', ')}` : ''}.`
              : `Decontul de TVA pentru ${from} este depus. Operațiunea nu dă drept de deducere, deci nu schimbă TVA de declarat.`,
        // More VAT due for the period than its return said, whichever side it comes from.
        collected > deducted
          ? `TVA datorată pentru ${from} se declară cu întârziere: ANAF calculează dobânzi și penalități de întârziere de la scadența ei (Codul de procedură fiscală, art. 173, 174 și 176), pe care xFactura nu le calculează.`
          : '',
        union
          ? 'În D394 și D390 rămâne în luna ei: dacă declarațiile acelei luni sunt depuse, pregătiți-le din nou, ca rectificative.'
          : 'În D394 rămâne în luna ei: dacă declarația acelei luni este depusă, pregătiți-o din nou, ca rectificativă.',
        release
          ? `Confirmați că ${release === 'collection' ? 'încasarea' : 'plata'} a fost înregistrată greșit sau a fost returnată. Factura rămâne ${release === 'collection' ? 'de încasat' : 'de plătit'}, iar TVA redevine neexigibilă până la ${release === 'collection' ? 'încasarea' : 'plata'} ei (Codul fiscal, art. 282 alin. (3)${release === 'payment' ? ' și art. 297 alin. (2) și (3)' : ''}).`
          : storno
            ? 'Confirmați că stornați o greșeală de înregistrare. Pentru o reducere de preț, un retur sau o anulare a operațiunii (Codul fiscal, art. 287), înregistrați nota de credit: aceea ține de luna ei, nu de cea corectată.'
            : '',
      ]
        .filter(Boolean)
        .join(' '),
      details: {
        period: from,
        taxPeriod: to,
        rows: undeclared ? [] : rows.map((row) => d300PrintedRow(row, to) ?? row),
        clauses: [
          'ANAF/Cod-fiscal-consolidat:art.323(2),(3)',
          ...rows.map((row) => `OPANAF174/2026:rd.${row}`),
        ],
      },
    },
  ];
}
/**
 * What to do about a VAT return ANAF holds: no second one is filed for its period, since its
 * errors are corrected as the Codul fiscal says (Codul de procedură fiscală art. 105 alin. (4)),
 * on the regularization rows of a later return (Codul fiscal art. 323 alin. (3)), and material
 * errors by ANAF, on request.
 */
export function filedVatReturnMessage(returns: { period: string; state: string }[]) {
  const { waiting, final } = filedPeriods(returns);
  return [
    waiting &&
      `Decontul de TVA pentru ${waiting} este depus, dar răspunsul ANAF nu este înregistrat: înregistrați întâi răspunsul.`,
    final &&
      `Decontul de TVA pentru ${final} este depus, iar pentru aceeași perioadă nu se mai depune altul: erorile se corectează potrivit Codului fiscal (Codul de procedură fiscală, art. 105 alin. (4)). Înregistrați ce lipsește, sau stornați și înregistrați din nou ce este greșit, la data operațiunii: xFactura trece TVA în primul decont nedepus, la rândurile de regularizări (Codul fiscal, art. 323 alin. (3)). O factură de achiziție primită mai târziu se deduce în perioada în care a fost primită. Dacă sunt greșite soldurile preluate din decontul precedent, cereți ANAF îndreptarea erorii materiale: rezultatul intră în decont după decizia ANAF, pe care xFactura nu o acoperă încă, la fel ca rambursarea refuzată sau la care ați renunțat.`,
  ]
    .filter(Boolean)
    .join(' ');
}

/** The settlements that stand and offset VAT to recover, with what they took of the balances that
 * count: by the period settled, and the last day of the one the balance comes from. */
async function vatOffsets(
  tx: Transaction,
  companyId: string,
  counts: (settled: string, age: string) => boolean,
) {
  const rows = await tx.all<{
    entryId: string;
    number: number;
    date: string;
    subject: string;
    bani: string;
    origin: string | null;
    originSubject: string | null;
    originDate: string;
    tag: string | null;
  }>(sql`
    select e.id as entryId, e.number, e.date, p.subject_key as subject, cast(l.bani as text) as bani,
      op.treatment_id as origin, op.subject_key as originSubject, oe.date as originDate,
      (select ol.item from acc_lines ol where ol.company_id = o.company_id
        and ol.entry_id = o.origin_entry_id and ol.open_item_id = o.id limit 1) as tag
    from acc_entries e
    join acc_proposals p on p.company_id = e.company_id and p.id = e.proposal_id
    join acc_lines l on l.company_id = e.company_id and l.entry_id = e.id
    join acc_open_items o on o.company_id = l.company_id and o.id = l.open_item_id
    join acc_entries oe on oe.company_id = o.company_id and oe.id = o.origin_entry_id
    left join acc_proposals op on op.company_id = oe.company_id and op.id = oe.proposal_id
    where e.company_id = ${companyId} and p.treatment_id = 'vat.settle'
      and l.account glob '4424*' and l.side = 'C' and ${entryStands('e')}
    order by e.seq, l.line_no`);
  const found = new Map<
    number,
    { entryId: string; number: number; date: string; period: string; bani: bigint }
  >();
  for (const row of rows) {
    const settled = row.subject.split(':')[1]!;
    const from =
      parseTag(row.tag)?.period ??
      (row.origin === 'vat.settle' ? row.originSubject!.split(':')[1]! : null);
    const age = from && /^\d{4}-(\d{2}|Q[1-4])$/.test(from) ? vatPeriodEnd(from) : row.originDate;
    if (!counts(settled, age)) continue;
    const known = found.get(row.number);
    found.set(row.number, {
      entryId: row.entryId,
      number: row.number,
      date: row.date,
      period: settled,
      bani: (known?.bani ?? 0n) + BigInt(row.bani),
    });
  }
  return [...found.values()];
}

/**
 * The standing settlements of later periods that offset VAT to recover of this period or an
 * earlier one: a refund asked for by this period's return claims the same sums again.
 */
export function laterOffsets(tx: Transaction, companyId: string, period: string) {
  const end = vatPeriodEnd(period);
  return vatOffsets(tx, companyId, (settled, age) => vatPeriodEnd(settled) > end && age <= end);
}

/** The settlements of later periods that offset a balance of the periods before this one. */
export const laterOffsetsBefore = (tx: Transaction, companyId: string, period: string) =>
  vatOffsets(
    tx,
    companyId,
    (settled, age) => vatPeriodEnd(settled) > vatPeriodEnd(period) && age < vatPeriodStart(period),
  );

/** The settlements of a period that offset a balance of the periods before it. */
export const offsetsOf = (tx: Transaction, companyId: string, period: string) =>
  vatOffsets(tx, companyId, (settled, age) => settled === period && age < vatPeriodStart(period));

/**
 * The VAT balances the opening carried in, as the first return reads them: what was stated to be
 * carried forward (`tax.opening`, 4424) at its opening amount, since settling a later period may
 * offset it before the return is prepared; and what nobody itemized on 4423 (`owed`) and 4424
 * (`recoverable`), which no row may take. A correction of an itemization (`tax.correctOpening`)
 * counts whatever its date: it says what the opening's balance always was. `gross` is the whole
 * debt, itemized or not, sums overpaid aside. `reads` binds the itemizations to the return.
 */
export async function openingVat(tx: Transaction, companyId: string) {
  const rows = await tx
    .select({
      itemId: lines.openItemId,
      account: lines.account,
      tag: lines.item,
      treatmentId: proposals.treatmentId,
      entryId: entries.id,
      seq: entries.seq,
      date: entries.date,
      bani: sql<bigint>`sum(case ${lines.side} when 'D' then ${lines.bani} else -${lines.bani} end)`.mapWith(
        BigInt,
      ),
    })
    .from(entries)
    .innerJoin(
      proposals,
      and(eq(proposals.companyId, entries.companyId), eq(proposals.id, entries.proposalId)),
    )
    .innerJoin(lines, and(eq(lines.companyId, entries.companyId), eq(lines.entryId, entries.id)))
    .where(
      and(
        eq(entries.companyId, companyId),
        or(
          eq(proposals.treatmentId, taxOpeningCorrection),
          and(
            eq(entries.journalCode, 'DESCHIDERE'),
            sql`${proposals.subjectKey} glob 'opening:*'`,
            inArray(proposals.treatmentId, ['ledger.general', taxOpeningTreatment]),
          ),
        ),
        or(like(lines.account, '4423%'), like(lines.account, '4424%')),
        // What is owed in a currency (the Union scheme's VAT) is in no D300.
        isNull(lines.currency),
        entryStands('"acc_entries"'),
      ),
    )
    .groupBy(lines.openItemId, lines.account, lines.item, proposals.treatmentId, entries.id)
    .orderBy(asc(entries.seq), asc(lines.openItemId));
  let negative = 0n;
  let debts = 0n;
  let itemized = false;
  const left = new Map<string, { account: string; bani: bigint }>();
  const reads = new Map<string, ReadSetEntry>();
  for (const row of rows) {
    if (row.treatmentId !== 'ledger.general') {
      const tag = parseTag(row.tag);
      reads.set(row.entryId, { kind: 'entry', id: row.entryId, version: String(row.seq) });
      if (tag) {
        itemized = true;
        if (tag.kind === carriedForward) negative += row.bani;
        else if (row.account.startsWith('4423') && tag.kind !== 'overpaid') debts -= row.bani;
        continue;
      }
    }
    // The general opening's item, less what each round took out of it.
    const known = left.get(row.itemId!);
    left.set(row.itemId!, { account: row.account, bani: (known?.bani ?? 0n) + row.bani });
  }
  const unitemized = (account: string) =>
    [...left.values()]
      .filter((item) => item.account.startsWith(account))
      .reduce((sum, { bani }) => sum + (bani < 0n ? -bani : bani), 0n);
  const owed = unitemized('4423');
  const date = rows[0]?.date ?? null;
  return {
    date,
    // What the return before the opening may differ by from the books, for its rounded rows.
    rounding: date ? d300RoundingBani(monthBefore(date)) : 0n,
    negative,
    itemized,
    owed,
    gross: debts + owed,
    recoverable: unitemized('4424'),
    reads: [...reads.values()],
  };
}
/** The month before a day's. */
function monthBefore(date: string) {
  const [year, month] = [Number(date.slice(0, 4)), Number(date.slice(5, 7))];
  return month === 1 ? { year: year - 1, month: 12 } : { year, month: month - 1 };
}
export type OpeningVat = Awaited<ReturnType<typeof openingVat>>;

/** How far a filed figure may stand from a sum of the books: the return's rounding, never more
 * than the sum itself. */
export const roundingBound = (rounding: bigint, sum: bigint) => (sum < rounding ? sum : rounding);

/** What a return records of the opening's balances it read. */
export const declaredOpening = (opening: OpeningVat, taken: number): DeclaredOpeningVat => ({
  owed: String(opening.gross),
  negative: String(opening.negative),
  recoverable: String(opening.recoverable),
  taken,
});

/**
 * Whether the returns that read the opening still say what the books do: the same debt, and a sum
 * at rd. 41 that what is itemized as carried forward does not contradict. Itemizing later what the
 * person had stated agrees, up to the rounding of the return they read it from; a refund become a
 * balance carried forward, or the reverse, does not.
 */
export function openingAgrees(
  declared: DeclaredOpeningVat,
  now: Pick<OpeningVat, 'gross' | 'negative' | 'recoverable' | 'rounding'>,
) {
  const negative = BigInt(declared.negative);
  const most = negative + BigInt(declared.recoverable);
  const highest = now.negative + now.recoverable;
  const bound = roundingBound(now.rounding, highest);
  if (BigInt(declared.owed) !== now.gross) return false;
  if (negative === now.negative && most === highest) return true;
  // The person gave the filed figure of a balance not all itemized, or the same balance is itemized
  // or no longer: only then is a small difference its rounding.
  const slack = most !== negative || most === highest ? bound : 0n;
  const taken = BigInt(declared.taken) * 100n;
  // Owed and carried forward together: rd. 41 took what was left of the two, not the balance.
  if (now.gross > 0n && most > 0n)
    return now.negative >= negative && highest <= most && taken - highest <= upTo(slack);
  return now.negative - taken <= upTo(slack) && taken - highest <= upTo(slack);
}
/** A whole-leu figure is always within half a leu of the sum it rounds. */
const upTo = (slack: bigint) => (slack > 50n ? slack : 50n);

/**
 * The standing returns an entry about the opening's VAT would contradict: an itemization, its
 * correction, or a reversal of either. None for any other entry. Reopening the period frees a
 * return not filed yet; one ANAF holds stays as it was filed.
 */
export async function contradictedReturns(
  tx: Transaction,
  companyId: string,
  treatmentId: string,
  input: unknown,
  effect: Effect,
) {
  const vat = effect.lines.filter((line) => /^442[34]/.test(line.account));
  if (!vat.length) return [];
  let about: string | undefined = treatmentId;
  if (treatmentId === 'ledger.reverse')
    [{ about } = { about: undefined }] = await tx
      .select({ about: proposals.treatmentId })
      .from(entries)
      .innerJoin(
        proposals,
        and(eq(proposals.companyId, entries.companyId), eq(proposals.id, entries.proposalId)),
      )
      .where(
        and(
          eq(entries.companyId, companyId),
          eq(entries.id, (input as { entryId: string }).entryId),
        ),
      );
  if (about !== taxOpeningTreatment && about !== taxOpeningCorrection) return [];
  const returns = (await standingVatReturns(tx, companyId, { rejected: true })).filter(
    (row) => row.summary.openingVat,
  );
  if (!returns.length) return [];
  const after = await openingVat(tx, companyId);
  for (const line of vat) {
    const bani = line.side === 'D' ? line.bani : -line.bani;
    const kind = parseTag(line.analytics?.item ?? null)?.kind;
    if (line.account.startsWith('4423')) {
      if (kind !== 'overpaid') after.gross -= bani;
    } else if (kind === carriedForward) after.negative += bani;
    else if (kind === undefined) after.recoverable += bani;
  }
  return returns
    .filter((row) => !openingAgrees(row.summary.openingVat!, after))
    .map(({ period, state, locked }) => ({ period, state, locked, filed: isFiled(state) }))
    .sort((a, b) => (a.period < b.period ? -1 : 1));
}
