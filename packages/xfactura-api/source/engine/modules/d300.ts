import {
  and,
  asc,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  like,
  lte,
  notLike,
  or,
  sql,
} from 'drizzle-orm';
import { hashOf } from 'xfactura-core/hash';
import { z } from 'zod';
import type { Party } from 'xfactura-core/einvoice';
import {
  profileAt,
  vatPeriodOf,
  type Loaded,
  type ReadSetEntry,
  type TaxLedgerEntry,
} from 'xfactura-core/kernel';
import { divRound, formatMoney, parseMoney } from 'xfactura-core/money';
import {
  calculateD300,
  checkD300,
  d300Namespace,
  d300BalanceNames,
  d300PrintedRow,
  writeD300,
  type D300,
  type D300InputElement,
  d300RoundingBani,
} from 'xfactura-core/ro/declarations/d300';
import { counties } from 'xfactura-core/ro/geo';
import { obligationDue } from 'xfactura-core/ro/obligations';
import { regimeCodes } from 'xfactura-core/ro/treatments/vat-registration';
import { isReversalTaxEntry, standingTaxEntries } from 'xfactura-core/ro/treatments/ledger';
import { adjustmentCodes, exemptCodes, provisionalProrata } from 'xfactura-core/ro/exempt';
import {
  decisionGroundText,
  isItemizedOpening,
  isUnitemizedOpening,
  taxOpeningCorrection,
  taxOpeningTreatment,
  roDate,
} from 'xfactura-core/ro/taxaccount';
import { vatFiledCarried, vatLeftOutPaid } from 'xfactura-core/ro/declarations/questions';
import { vatPeriodEnd } from 'xfactura-core/ro/treatments/vat-settlement';
import {
  formerRateRow,
  inSpecialReturn,
  regularizationRow,
  vatPeriodStanding,
} from 'xfactura-core/ro/vat-regularization';
import { RuleGapError, type RuleContext } from 'xfactura-core/rules';
import { addDays, type LocalDate } from 'xfactura-core/time';
import type { Transaction } from '../db/database';
import { companies, documents, entries, parties, partyVersions, taxEntries } from '../db/schema';
import { entryStands } from '../kernel/ledger';
import {
  beforeOpeningList,
  beforeOpeningSteps,
  booksOpened,
  filedReturnQuestion,
  owedBesideOpening,
  vatBeforeOpening,
  vatCorrectedByNote,
} from '../kernel/vat-before-opening';
import { closedMonths } from '../kernel/periods';
import {
  misbookedServices,
  contradictedMessage,
  declaredOpening,
  filedVatReturnMessage,
  filedReturns,
  isFiled,
  laterOffsets,
  laterOffsetsBefore,
  openingAgrees,
  openingVat,
  roundingBound,
  filedCarriedQuestion,
  leftOutBefore,
  offsetsOf,
  standingReturns,
  standingVatReturns,
  inForce,
  type ConfirmedDifference,
  wholeLei,
  type OpeningVat,
  type VatBeforeOpening,
  type VatDocument,
  type VatReturnSummary,
} from '../kernel/vat-returns';
import {
  decisionsAside,
  decisionStates,
  setAside,
  outsideVat,
  apartFromBooks,
  olderDebtText,
  outsideLeftOutText,
  outsideVatText,
  openingPaid,
  leftOutPaid,
  leftOutPaidQuestion,
  owedByReturns,
  reversedPayments,
  unplacedAccessory,
  unplacedVat,
  type LeftOut,
  type OutsideVat,
  type UnplacedVat,
} from '../kernel/outside-vat';
import {
  explained,
  besideBooks,
  keptAhead,
  knownDifferences,
  lastingOf,
  roundingOf,
  vatBalance,
  vatBalanceText,
  withinRounding,
} from '../kernel/vat-balance';
import { loadState } from '../kernel/state';
import { periodName, treatmentName } from '../kernel/work-names';
import { returnFormats, type ReturnFormats } from 'xfactura-core/ro/declarations/formats';
import { verifiedFormat, type DeclarationKind, type DeclarationProblem } from './declarations';
import { standing } from './questions';
import { reverseChargeFlags } from './receipts';
import { schemeCodes } from 'xfactura-core/ro/schemes';
import { ossCode, type OssDeclarations } from 'xfactura-core/ro/oss';
import { distanceInformation } from './d398';
import { carriedAnswers, facilityBalances } from './d300-facilities';
import { heldVat, outsideProblem, vatOutsideReturns } from './vat-held';
import { tradeCodes } from 'xfactura-core/ro/trade';

const vatPeriod = z.string().regex(/^\d{4}-(0[1-9]|1[0-2]|Q[1-4])$/);
export const d300Options = z
  .object({
    declarant: z
      .object({
        lastName: z.string().trim().min(1).max(75),
        firstName: z.string().trim().min(1).max(75),
        role: z.string().trim().min(1).max(50),
      })
      .strict(),
    caen: z.string().regex(/^\d{4}$/),
    bank: z.string().trim().min(1).max(50),
    account: z.string().trim().min(1).max(50),
    phone: z.string().trim().min(1).max(15).optional(),
    email: z.string().trim().min(1).max(200).optional(),
    /** The printed form pre-fills 100; a company with mixed operations records its own. */
    proRata: z
      .string()
      .regex(/^(100|\d{1,2})(\.\d{1,2})?$/)
      .default('100'),
    /** Whether a negative balance above 5,000 lei is claimed back (art. 303 alin. (7));
     * without it, the answer a person gave to `vat.refund` for the period decides. */
    refundRequested: z.boolean().optional(),
    /**
     * For the first period kept in the engine only: the previous return's VAT payable still
     * unpaid when this one is filed (rd. 38) and its negative balance carried forward (rd. 41).
     * Later periods take them from the previous return in the engine.
     */
    previous: z
      .object({
        unpaid: z.number().int().min(0).optional(),
        negative: z.number().int().min(0).optional(),
      })
      .strict()
      .refine((given) => given.unpaid !== undefined || given.negative !== undefined, {
        message:
          'Scrieți soldul din decontul precedent, chiar dacă este zero: TVA de plată neachitată sau soldul sumei negative reportat.',
      })
      .optional(),
    /** The entries that carry VAT of periods already declared, as the person read them (the
     * problem `VAT_REGULARIZATIONS` lists them) and confirms they belong on this return. */
    confirmedRegularizations: z.array(z.uuid()).max(2000).optional(),
    /** The returns filed outside the engine that differ from the books beyond their rounding (the
     * problem `OUTSIDE_VAT_DIFFERS` lists them), each difference as listed, in lei, and why the
     * person who checked it says it is right. */
    confirmedOutside: z
      .array(
        z
          .object({
            period: vatPeriod,
            difference: z.string().regex(/^-?\d+\.\d{2}$/),
            reason: z.string().trim().min(10).max(500),
          })
          .strict(),
      )
      .max(50)
      .optional(),
    /** The difference between the return's balance and what the accounts say is owed for VAT (the
     * problem `VAT_BALANCE_DIFFERS` gives it), in lei, and why the person who checked it says the
     * return is right. */
    confirmedBalance: z
      .object({
        difference: z.string().regex(/^-?\d+\.\d{2}$/),
        reason: z.string().trim().min(10).max(500),
      })
      .strict()
      .optional(),
    /** The VAT paid ahead beside debts it may have settled (the problem `VAT_PAYMENT_UNPLACED` gives
     * the sum), in lei, which a person says paid none of them and stays paid ahead, and why. A
     * decision that is not outstanding is said of itself (`vat.decision`). */
    keptAhead: z
      .object({
        amount: z.string().regex(/^\d+\.\d{2}$/),
        reason: z.string().trim().min(10).max(500),
      })
      .strict()
      .optional(),
    /** What payments settled of a decision that is not outstanding (the problem `VAT_DECISION_PAID`
     * gives the sum), in lei, where ANAF's records show the same, and how the person knows. */
    decisionPaid: z
      .array(
        z
          .object({
            documentId: z.uuid(),
            amount: z.string().regex(/^\d+\.\d{2}$/),
            reason: z.string().trim().min(10).max(500),
          })
          .strict(),
      )
      .max(100)
      .optional(),
    /** What is unpaid of the previous return's VAT payable, in lei, where a person closed its accounts by
     * hand and the books do not say it (`PREVIOUS_BY_HAND`), and how the person knows. */
    statedUnpaid: z
      .object({
        period: vatPeriod,
        unpaid: z.number().int().min(0),
        reason: z.string().trim().min(10).max(500),
      })
      .strict()
      .optional(),
    /** Entries that closed VAT carried in with the opening without paying or offsetting it, which
     * the person states extinguished the debt (cancelled, prescribed): rd. 38 leaves it out. */
    extinguishedOpening: z.array(z.uuid()).max(50).optional(),
  })
  .strict();

/**
 * Where the books' tax entries go on the return, as the base and VAT elements of each row, named
 * here and below by its number on the 2026 form:
 * - collected VAT by rate on rows 9–10 (9.1 at 19% for 2025 periods);
 * - services bought from abroad with reverse charge on row 7, and also on its subset 7.1 when
 *   the supplier is in the EU; the return repeats them as deductible on rows 20 and 20.1;
 * - services supplied abroad under the general rule on row 3, and on 3.1 when the customer is
 *   in the EU (base only);
 * - purchases by rate on rows 24–25 (24.1 for 2025) with all their VAT.
 * Row 31 holds the VAT actually deducted. That purchases enter rows 24–25 with all their VAT
 * while row 31 holds only the deductible part is an interpretation for the expert's review.
 * `null` marks entries the return derives itself (the deductible side of reverse charge).
 * Domestic VAT deducted in a later period than its tax point's, because its invoice was held only
 * then (`heldOn` on its entry), goes on row 33: rows 24–25 take the purchases "pentru care
 * exigibilitatea intervine în perioada de raportare", and row 33 "orice alte sume rezultate din
 * regularizările prevăzute de legislaţia în vigoare" (OPANAF nr. 174/2026).
 * Under VAT on collection an invoice's entries have no exigibility and stay out of the rows: the
 * collection or payment that releases them is declared, at the invoice's code, in its period.
 * A change of regime: the VAT of a late registration on the regularization rows 16 (collected)
 * and 33 (deducted), by `ro.vat.late_registration`; the capital goods' adjustment on row 34
 * (R31_2), signed, by `ro.vat.capital_goods`. Those input entries are not part of row 31.
 */
const rowsByCode: Record<
  'output' | 'input',
  Record<string, [string | null, string | null][] | null>
> = {
  output: {
    'S-21': [['R9_1', 'R9_2']],
    'S-11': [['R10_1', 'R10_2']],
    'S-19': [['R69_1', 'R69_2']],
    'S-9': [['R70_1', 'R70_2']],
    'S-5': [['R71_1', 'R71_2']],
    'RC-EU-SERV': [
      ['R7_1', 'R7_2'],
      ['R7_1_1', 'R7_1_2'],
    ],
    'RC-NONEU-SERV': [['R7_1', 'R7_2']],
    [regimeCodes.late]: [['R16_1', 'R16_2']],
    'EXP-EU-SERV': [
      ['R3_1', null],
      ['R3_1_1', null],
    ],
    'EXP-NONEU-SERV': [['R3_1', null]],
    // The domestic reverse charge (art. 331): acquisitions on rd. 12 by rate (repeated as
    // deductible on rd. 26), supplies on rd. 13, base only.
    'TI-A-21': [
      ['R12_1', 'R12_2'],
      ['R12_1_1', 'R12_1_2'],
    ],
    'TI-A-11': [
      ['R12_1', 'R12_2'],
      ['R12_2_1', 'R12_2_2'],
    ],
    'TI-A-19': [
      ['R12_1', 'R12_2'],
      ['R12_3_1', 'R12_3_2'],
    ],
    'TI-A-9': [
      ['R12_1', 'R12_2'],
      ['R72_1', 'R72_2'],
    ],
    'TI-A-5': [
      ['R12_1', 'R12_2'],
      ['R73_1', 'R73_2'],
    ],
    'TI-L': [['R13_1', null]],
  },
  input: {
    'S-21': [['R22_1', 'R22_2']],
    'S-11': [['R23_1', 'R23_2']],
    'S-19': [['R74_1', 'R74_2']],
    'S-9': [['R75_1', 'R75_2']],
    'S-5': [['R24_1', 'R24_2']],
    'RC-EU-SERV': null,
    'RC-NONEU-SERV': null,
    'TI-A-21': null,
    'TI-A-11': null,
    'TI-A-19': null,
    'TI-A-9': null,
    'TI-A-5': null,
    [regimeCodes.late]: [['R30_1', 'R30_2']],
    [regimeCodes.capitalGoods]: [],
  },
};
// Exempt operations (V2), base only: an intra-community supply of goods on rd. 1, exempt with
// the right of deduction (exports, art. 294 alin. (1), 295, 296, 297 alin. (4) lit. d)) on rd.
// 14, without it (art. 292) on rd. 15, and purchases exempt or not taxable on rd. 29, those from
// a supplier not registered for VAT (category O, outside the scope of VAT or under the special
// scheme: "neimpozabilă sau supusă unui regim special de taxă") among them (OPANAF nr. 174/2026,
// instructions of rd. 1, 14, 15 and 29); the year-end pro-rata adjustment and the adjustment of
// stock and services on rd. 34, signed, as the capital goods'.
Object.assign(rowsByCode.output, {
  [exemptCodes.intraCommunity]: [['R1_1', null]],
  [exemptCodes.withDeduction]: [['R14_1', null]],
  [exemptCodes.export]: [['R14_1', null]],
  [exemptCodes.noDeduction]: [['R15_1', null]],
});
Object.assign(rowsByCode.input, {
  [exemptCodes.purchase]: [['R26_1', null]],
  O: [['R26_1', null]],
  [adjustmentCodes.prorata]: [],
  [adjustmentCodes.stock]: [],
});
// The special schemes (V4): the margins' VAT of travel agencies and dealers on rd. 9, base and
// VAT ("operaţiunile supuse regimurilor speciale ... determinate pe baza situaţiilor de calcul",
// OPANAF nr. 174/2026); a travel agency's sales at their price carry no VAT of their own (the
// period's margin does); purchases under a scheme on rd. 29, base only; the agricultural flat
// rate's compensation on rd. 27, VAT column only, and its deduction in rd. 31.
Object.assign(rowsByCode.output, {
  [schemeCodes.travel('21')]: [['R9_1', 'R9_2']],
  [schemeCodes.goods('21')]: [['R9_1', 'R9_2']],
  [schemeCodes.travelSale]: [],
});
Object.assign(rowsByCode.input, {
  [schemeCodes.travelPurchase]: [['R26_1', null]],
  [schemeCodes.goodsPurchase]: [['R26_1', null]],
  // The farmer's supply is under a special regime (rd. 29), its compensation on rd. 27.
  [schemeCodes.flatRate]: [
    ['R26_1', null],
    [null, 'R43_2'],
  ],
});
// Goods across the border (G3, core ro/trade), by rate: an intra-community acquisition on rd. 5
// and its subset 5.1 (a supplier registered in the Member State of dispatch, as every AIC the
// engine books is), repeated as deductible on rd. 20 and 20.1; an import whose VAT was not paid at
// customs (art. 326 alin. (4)–(5)) on rd. 7, repeated on rd. 22; an import whose VAT was paid at
// customs on rd. 24 (21%, 19% on 24.1) or 25 (11%) (OPANAF nr. 174/2026, rd. 5, 7, 20, 22, 24, 25).
for (const rate of ['21', '11', '19']) {
  Object.assign(rowsByCode.output, {
    [tradeCodes.acquisition(rate)]: [
      ['R5_1', 'R5_2'],
      ['R5_1_1', 'R5_1_2'],
    ],
    [tradeCodes.importDeferred(rate)]: [['R7_1', 'R7_2']],
  });
  Object.assign(rowsByCode.input, {
    [tradeCodes.acquisition(rate)]: null,
    [tradeCodes.importDeferred(rate)]: null,
    [tradeCodes.importPaid(rate)]: rowsByCode.input[`S-${rate}`],
  });
}
/** Input entries declared on rd. 34 (`R31_2`), signed. */
const adjustments: readonly string[] = [
  regimeCodes.capitalGoods,
  adjustmentCodes.prorata,
  adjustmentCodes.stock,
];

/** Input entries declared on their own rows, not in the deducted subtotal (row 31). */
const regularizations: readonly string[] = [regimeCodes.late, ...adjustments];

/**
 * The row of rd. 30's total (R27_2) whose VAT an input entry deducts, as the key its deduction is
 * summed under: the VAT element the entry is declared on or, for VAT the buyer self-assesses (no
 * input row), the collected one the return repeats as deductible (R5_2 on R18_2, R7_2 on R20_2,
 * R12_2 on R25_2). The first VAT element of a code is its row; the later ones are subsets (5.1,
 * 7.1, 12.1–12.5) outside the total. An entry without a VAT row deducts on a key of its own.
 */
function deductedRow(code: string, rows: [string | null, string | null][] | null) {
  return (rows ?? rowsByCode.output[code] ?? []).find(([, vat]) => vat)?.[1] ?? `code:${code}`;
}

function returnPeriod(period: string): D300['period'] {
  const quarter = /^(\d{4})-Q([1-4])$/.exec(period);
  if (quarter) return { year: Number(quarter[1]), month: Number(quarter[2]) * 3 };
  return { year: Number(period.slice(0, 4)), month: Number(period.slice(5, 7)) };
}

/** The row number the period's form prints for an element. */
function printedRow(element: string, period: string) {
  return d300PrintedRow(element, period) ?? element;
}

export function periodStart(period: string): LocalDate {
  const { year, month } = returnPeriod(period);
  const first = period.includes('Q') ? month - 2 : month;
  return `${year}-${String(first).padStart(2, '0')}-01` as LocalDate;
}

/** How bani round to the whole lei the return is in, from the rule register. */
export async function rounding(
  rules: (tx: Transaction, companyId: string) => Promise<RuleContext>,
  tx: Transaction,
  companyId: string,
  date: LocalDate,
  problems: DeclarationProblem[],
) {
  try {
    const rule = (await rules(tx, companyId)).param<string>(
      'ro.declaration.rounding',
      'reporting_period_start',
      date,
    );
    if (rule !== 'half_up_leu') throw new Error(`Unknown rounding ${rule}.`);
    return (bani: bigint) => divRound(bani, 100n, 'halfAwayFromZero');
  } catch (error) {
    if (!(error instanceof RuleGapError)) throw error;
    problems.push({ code: 'RULE_GAP', message: error.message });
    return null;
  }
}

/** The standing return, prepared here or filed outside, of the last period that ended before this
 * one, whether the company filed monthly or quarterly then (art. 322). */
async function previousReturn(
  tx: Transaction,
  companyId: string,
  loaded: Loaded,
  period: string,
  confirmed: readonly ConfirmedDifference[] = [],
) {
  const eve = addDays(periodStart(period), -1);
  const found = (await standingVatReturns(tx, companyId, { confirmed })).find(
    (row) => vatPeriodStanding(loaded, row.period).end === eve,
  );
  return (
    found && {
      period: found.period,
      artifactId: found.artifactId,
      version: found.version,
      state: found.state,
      standing: found,
      ...found.summary,
    }
  );
}

/** Whether a standing return is of any period that starts before a day. */
const earlierReturn = async (tx: Transaction, companyId: string, start: string) =>
  (await standingVatReturns(tx, companyId)).some((row) => periodStart(row.period) < start);

/**
 * The previous return's balances as this one carries them: the part of its payable the books
 * still owe, and its negative balance unless a refund was requested; for the first return, what
 * the company states (`previous`) or the opening carried in.
 */
function carried(
  previous: Awaited<ReturnType<typeof previousReturn>>,
  given: { unpaid: number; negative: number } | undefined,
  /** `unpaid`: what is left of the previous return's balance; `opening`: the debts itemized. */
  books: { unpaid: bigint; assessed: bigint; opening: bigint },
  /** VAT to recover carried in with the opening, for the first return without a previous one. */
  openingNegative: bigint,
): Partial<Record<D300InputElement, number>> {
  const negative = previous
    ? previous.refundRequested
      ? 0
      : (previous.balances?.R42_2 ?? 0)
    : (given?.negative ?? Number(divRound(openingNegative, 100n, 'halfAwayFromZero')));
  // With the previous return in the engine, what is still unpaid of its payable (`owedByReturns`).
  const unpaid = previous
    ? wholeLei(books.unpaid)
    : (given?.unpaid ?? Number(divRound(books.opening, 100n, 'halfAwayFromZero')));
  // VAT differences established by a decision communicated and not paid (rd. 39).
  const assessed = Number(divRound(books.assessed, 100n, 'halfAwayFromZero'));
  return {
    ...(unpaid > 0 ? { R35_2: unpaid } : {}),
    ...(assessed > 0 ? { R36_2: assessed } : {}),
    ...(negative ? { R38_2: negative } : {}),
  };
}

/** What the books still owe of VAT on the day the return is prepared: the payable of earlier
 * periods' settlements, and the differences decisions established (tagged by tax.decision);
 * `opening`, the part of the payable carried in with the opening, by its period; `unitemized`,
 * what is left of the part nobody itemized. */
function unpaidVat(loaded: Awaited<ReturnType<typeof inputsOf>>['loaded'], period: string) {
  let unpaid = 0n;
  let assessed = 0n;
  let opening = 0n;
  let unitemized = 0n;
  for (const item of loaded.openItems.values()) {
    if (item.kind !== 'tax.payable' || item.balanceBani >= 0n) continue;
    const owed = -item.balanceBani;
    if (item.origin?.tag?.startsWith('taxaccount:vat:') && item.origin.tag.endsWith(':assessment'))
      assessed += owed;
    else if (
      item.origin?.treatmentId === 'vat.settle' &&
      periodStart(item.origin.subject.split(':')[1]!) < periodStart(period)
    )
      unpaid += owed;
    else if (isItemizedOpening(item)) {
      unpaid += owed;
      opening += owed;
    } else if (isUnitemizedOpening(item)) unitemized += owed;
  }
  return { unpaid, assessed, opening, unitemized };
}

const ron = (bani: bigint) => formatMoney(bani, 'RON');

/**
 * What the first return kept here needs of the balances the opening carried in: they are read
 * from the books once itemized by period. What nobody itemized is stated by the person, as the
 * previous return's balances, within what the books hold and never below what is itemized. The
 * filed figure adds rows rounded one by one, so it may stand beside the books' by that much
 * (`opening.rounding`), also where all is itemized. Owed and carried forward together met in the
 * previous return (its rd. 38 and rd. 41), which closed with one of the two: that one is stated.
 */
function openingProblem(
  opening: OpeningVat,
  /** The itemized VAT still owed. */
  owed: bigint,
  stated: { unpaid?: number | undefined; negative?: number | undefined } | undefined,
  /** The return's period. */
  period: string,
): DeclarationProblem | null {
  const given = stated && { unpaid: stated.unpaid ?? 0, negative: stated.negative ?? 0 };
  const unitemized = opening.owed + opening.recoverable;
  const most = { unpaid: owed + opening.owed, negative: opening.negative + opening.recoverable };
  const both = most.unpaid > 0n && most.negative > 0n;
  /** The rounding admitted on a sum: never more than the sum. */
  const bound = (sum: bigint) => roundingBound(opening.rounding, sum);
  const admitted = bound(most.unpaid > most.negative ? most.unpaid : most.negative);
  const rounded = `Diferența admisă este de cel mult ${admitted % 100n ? ron(admitted) : admitted / 100n} lei${admitted < opening.rounding ? ', cât soldul însuși' : ', cât pot aduna rotunjirile rândurilor din decont'}.`;
  /** Whether a filed figure is a sum of the books' range, up to the rounding of a sum they hold. */
  const within = (value: number, least: bigint, highest: bigint) => {
    const bani = BigInt(value) * 100n;
    const slack = bound(highest);
    return bani >= least - slack && bani <= highest + slack;
  };
  if (!given && unitemized > 0n)
    return {
      code: 'OPENING_VAT_UNITEMIZED',
      message: `TVA de plată sau de recuperat preluată la deschidere (${ron(unitemized)} lei) nu este defalcată pe obligații și perioade: nu se știe ce se trece la rândurile ${printedRow('R35_2', period)} și ${printedRow('R38_2', period)}. Defalcați-o (Preluarea obligațiilor fiscale) sau indicați soldurile din decontul precedent.`,
    };
  if (both) {
    // Both at zero only where what is known cancels out.
    const apart = owed - opening.negative;
    const one =
      given && (given.unpaid === 0) !== (given.negative === 0)
        ? true
        : given?.unpaid === 0 &&
          given.negative === 0 &&
          (apart < 0n ? -apart : apart) <=
            bound(most.unpaid < most.negative ? most.unpaid : most.negative);
    return one &&
      within(given!.unpaid, 0n, most.unpaid) &&
      within(given!.negative, 0n, most.negative)
      ? null
      : {
          code: 'PREVIOUS_BOTH',
          message: `La deschidere sunt preluate și TVA de plată neachitată (${ron(most.unpaid)} lei), și TVA de recuperat (${ron(most.negative)} lei). Indicați soldul cu care s-a încheiat decontul precedent, unul singur: TVA de plată rămasă neachitată sau suma negativă, mai mare decât zero și cel mult egal cu suma preluată. ${rounded}`,
        };
  }
  if (!given || most.unpaid + most.negative === 0n)
    return given && opening.itemized
      ? {
          code: 'PREVIOUS_ITEMIZED',
          message:
            'Soldurile de TVA ale perioadelor anterioare sunt preluate în registre, pe perioade, și nu rămâne nimic de plată sau de reportat; nu se introduc și manual.',
        }
      : null;
  // A figure left out is not a statement of zero.
  if (most.unpaid > 0n ? stated?.unpaid === undefined : stated?.negative === undefined)
    return {
      code: 'PREVIOUS_UNSTATED',
      message:
        most.unpaid > 0n
          ? `Scrieți TVA de plată din decontul precedent rămasă neachitată, chiar dacă este zero: la deschidere sunt preluați ${ron(most.unpaid)} lei.`
          : `Scrieți soldul sumei negative reportat din decontul precedent, chiar dacă este zero: la deschidere sunt preluați ${ron(most.negative)} lei de recuperat.`,
    };
  if (
    within(given.unpaid, owed, most.unpaid) &&
    within(given.negative, opening.negative, most.negative)
  )
    return null;
  return unitemized === 0n
    ? {
        code: 'PREVIOUS_ITEMIZED',
        message: `Soldurile de TVA ale perioadelor anterioare sunt preluate în registre, pe perioade: ${most.unpaid > 0n ? `TVA de plată neachitată ${ron(most.unpaid)} lei` : `TVA de recuperat reportată ${ron(most.negative)} lei`}. Soldul din decontul depus nu se potrivește cu ele. ${rounded}`,
      }
    : {
        code: 'PREVIOUS_RANGE',
        message: `Soldurile din decontul precedent nu se potrivesc cu cele preluate la deschidere: TVA de plată neachitată este între ${wholeLei(owed)} și ${wholeLei(most.unpaid)} lei, iar TVA de recuperat reportată între ${wholeLei(opening.negative)} și ${wholeLei(most.negative)} lei. ${rounded}`,
      };
}

/** What money paid ahead (4482) may have settled, as a message names it. */
const doubtNames = {
  assessed: 'o diferență de TVA stabilită prin decizie (4423)',
  accessory: 'accesorii ale TVA (4481)',
  opening: 'TVA preluată la deschidere (4423)',
  special: 'TVA din decontul special (D301), pe 4423,',
} as const;
const inWords = (items: readonly string[]) =>
  items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} și ${items.at(-1)}`;
/** The money the books cannot place, and the debts beside it. */
const unplacedText = ({ bani, doubts, on, held }: UnplacedVat) =>
  `Din TVA plătită, ${ron(bani)} lei ${on === '4482' ? `stau pe ${inWords(held)} ca plată în avans` : 'depășesc TVA de plată din deconturi'}, iar în registre ${doubts.length > 1 || doubts[0]!.what === 'accessory' ? 'sunt neachitate' : 'este neachitată'} ${inWords(doubts.map((item) => `${doubtNames[item.what]} de ${ron(item.bani)} lei`))}.`;
const unplacedNote = ({ doubts, on, note }: UnplacedVat) => {
  const accessory = doubts.some(({ what }) => what === 'accessory');
  const from = inWords([
    ...new Set(note.filter(({ side }) => side === 'C').map(({ account }) => account)),
  ]);
  if (!accessory) return `4423 = ${from}`;
  return on === '4482' && doubts.length > 1
    ? `4481 = ${from} pentru accesorii, 4423 = ${from} pentru TVA`
    : `4481 = ${from}`;
};
/** The way back of money the books put on a decision: a distribution before the payment that left
 * it the money. */
const takenBack = ({ payment, distribution }: { payment: boolean; distribution: boolean }) => {
  const paid = `plata (${treatmentName('tax.pay')})`;
  const distributed = `distribuirea (${treatmentName('tax.distribute')})`;
  if (!distribution)
    return `stornați plata și înregistrați-o din nou (${treatmentName('tax.pay')}), cu răspunsul despre decizie ca temei`;
  return payment
    ? `stornați întâi ${distributed}, apoi ${paid}, și înregistrați din nou plata, apoi, dacă mai rămâne o sumă de distribuit, distribuirea, fiecare cu răspunsul despre decizie ca temei`
    : `stornați ${distributed}, nu și plata, și înregistrați-o din nou, cu răspunsul despre decizie ca temei`;
};
/** A return's balance in bani, to pay or, negative, to recover. */
const balanceText = (bani: bigint) =>
  bani < 0n ? `o sumă negativă de ${ron(-bani)} lei` : `${ron(bani)} lei TVA de plată`;
const owedText = (amount: string) =>
  amount.startsWith('-') ? `${amount.slice(1)} lei de recuperat` : `${amount} lei de plată`;
const lei = (amount: string) => parseMoney(amount, 'RON');

/** What a return prepared before those of earlier periods does not carry. */
const uncarriedText = ({
  period,
  amount,
  rejected,
  reopened,
  covered,
  undeclared,
  unsettled,
  periods = [],
  beforeOpening = [],
}: NonNullable<VatReturnSummary['uncarried']>) => {
  const steps = `${rejected ? 'Redeschideți întâi perioada fiscală respinsă, corectați decontul, autorizați-l și depuneți-l din nou' : 'Autorizați întâi decontul acelei perioade'} sau înregistrați depunerea lui, apoi pregătiți-l din nou pe acesta.`;
  if (periods.length < 2 && beforeOpening.length)
    return `Decontul pentru ${periodName(period)} nu este înregistrat ca depus, dar registrele au TVA din acea perioadă, de dinaintea preluării:\n${beforeOpeningList(beforeOpening)}\nDecontul de față nu o cuprinde și nu se poate autoriza așa.\n${beforeOpeningSteps(beforeOpening, false)}`;
  const state = rejected
    ? 'a fost respins de ANAF și nu s-a depus altul'
    : reopened
      ? 'a fost redeschis și nu s-a autorizat din nou'
      : 'nu este nici autorizat, nici înregistrat ca depus';
  if (periods.length < 2 && (covered || undeclared)) {
    const vat = periods[0]!.amount;
    if (undeclared)
      return `Decontul pentru ${periodName(period)} ${state}. TVA ${vat.startsWith('-') ? 'de recuperat ' : ''}a perioadei, de ${vat.replace('-', '')} lei, nu este declarată în niciun decont în vigoare: decontul de față nu se poate autoriza așa. ${steps}`;
    return `Decontul pentru ${periodName(period)} ${state}. ${
      vat.startsWith('-')
        ? `TVA de recuperat a perioadei, de ${vat.slice(1)} lei, este rambursată sau compensată`
        : `TVA a perioadei, de ${vat} lei, este plătită sau compensată`
    }, dar nu este declarată: decontul de față nu se poate autoriza așa. ${steps}`;
  }
  if (reopened && !periods.length && lei(amount) === 0n)
    return `Decontul pentru ${periodName(period)} ${state}: decontul de față pornește de la el și nu se poate autoriza așa. ${steps}`;
  if (unsettled && periods.length === 1) {
    // Settled in part: only the rest is in no balance a return could carry.
    const [vat, rest] = [lei(periods[0]!.amount), lei(amount)];
    const within = vat > 0n === rest > 0n && (vat > 0n ? rest <= vat : rest >= vat);
    const sum = `${amount.replace('-', '')} lei`;
    return `Decontul pentru ${periodName(period)} ${state}. TVA a perioadei este de ${owedText(periods[0]!.amount)}, ${within ? `din care ${sum}` : `iar ${owedText(amount)}`} nu sunt încă regularizați: decontul de față nu cuprinde acești ${sum} și nu se poate autoriza așa. ${steps}`;
  }
  // The accounts hold what is left of every period, not of this one alone.
  const part =
    periods[0] && lei(amount) > 0n && lei(periods[0].amount) > 0n
      ? `${periods[0].amount} lei, iar conturile de TVA mai au în total ${owedText(amount)}`
      : null;
  if (periods.length < 2)
    return `Decontul pentru ${periodName(period)} ${state}, ${periods[0] ? `iar TVA a perioadei este de ${part ?? owedText(periods[0].amount)}` : `iar conturile de TVA au din perioadele precedente ${owedText(amount)}`}: decontul de față nu cuprinde suma și nu se poate autoriza așa. ${steps}`;
  const named = periods.map(
    (item) =>
      `${periodName(item.period)} (TVA a perioadei: ${(covered || undeclared) && !item.amount.startsWith('-') ? `${item.amount} lei` : owedText(item.amount)}${item.rejected ? '; decont respins de ANAF' : item.reopened ? '; decont redeschis' : ''})`,
  );
  return `Mai multe perioade precedente au TVA în registre, dar nu au decont autorizat sau înregistrat ca depus: ${named.join(', ')}. ${covered ? 'Sumele sunt plătite sau compensate, dar nu sunt declarate. Decontul de față' : undeclared ? 'Sumele nu sunt declarate în niciun decont în vigoare. Decontul de față' : unsettled ? 'Decontul de față nu cuprinde TVA încă neregularizată a acestor perioade și' : 'Decontul de față nu cuprinde aceste sume și'} nu se poate autoriza așa. Începeți cu ${periodName(period)}: autorizați decontul fiecărei perioade sau înregistrați depunerea lui (pentru un decont respins, redeschideți întâi perioada fiscală), apoi pregătiți-l din nou pe acesta.${
    beforeOpening.length
      ? `\nDe dinaintea preluării sunt:\n${beforeOpeningList(beforeOpening)}\n${beforeOpeningSteps(beforeOpening, false)}`
      : ''
  }`;
};
/** With the question that records the first of those returns as filed; one ANAF rejected is filed
 * again, not recorded. */
const uncarriedNotice = (
  uncarried: NonNullable<VatReturnSummary['uncarried']>,
): DeclarationProblem => ({
  code: 'PREVIOUS_NOT_IN_FORCE',
  message: uncarriedText(uncarried),
  ...(uncarried.rejected ? {} : { details: { question: filedReturnQuestion(uncarried.period) } }),
});
const least = (a: bigint, b: bigint) => (a < b ? a : b);
const positive = (bani: bigint) => (bani > 0n ? bani : 0n);
const leu = (lei: number) => (lei === 1 ? '1 leu' : `${lei} lei`);

/** Where a filed balance stands beside the books' by its return's rounding: said to the person who
 * authorizes the return that carries it on. */
function openingRounding(
  opening: OpeningVat,
  debts: bigint,
  given: { unpaid?: number | undefined; negative?: number | undefined },
  period: string,
): DeclarationProblem[] {
  const found: DeclarationProblem[] = [];
  const most = { unpaid: debts + opening.owed, negative: opening.negative + opening.recoverable };
  const say = (element: 'R35_2' | 'R38_2', value: number, least: bigint, highest: bigint) => {
    const near = value > wholeLei(highest) ? highest : value < wholeLei(least) ? least : null;
    if (near === null || highest === 0n) return;
    const apart = value - wholeLei(near);
    found.push({
      code: 'PREVIOUS_ROUNDING',
      message: `Soldul din decontul precedent (${leu(value)}) este cu ${leu(Math.abs(apart))} ${apart > 0 ? 'mai mare' : 'mai mic'} decât cel din registre (${ron(near)} lei), în limita rotunjirilor din decont. Rândul ${printedRow(element, period)} preia suma din decontul depus.${element === 'R35_2' && apart > 0 ? ' Ce plătiți peste soldul din registre apare separat la înregistrarea plății.' : ''}`,
    });
  };
  if (most.unpaid > 0n && most.negative > 0n) {
    const apart = debts - opening.negative;
    if (!given.unpaid && !given.negative && apart !== 0n)
      found.push({
        code: 'PREVIOUS_ROUNDING',
        message: `Decontul precedent s-a încheiat cu sold zero, iar TVA de plată și TVA de recuperat preluate la deschidere diferă cu ${ron(apart < 0n ? -apart : apart)} lei, în limita rotunjirilor din decont. Rândurile ${printedRow('R35_2', period)} și ${printedRow('R38_2', period)} rămân zero.`,
      });
    if (given.unpaid) say('R35_2', given.unpaid, 0n, most.unpaid);
    if (given.negative) say('R38_2', given.negative, 0n, most.negative);
    return found;
  }
  if (given.unpaid !== undefined) say('R35_2', given.unpaid, debts, most.unpaid);
  if (given.negative !== undefined) say('R38_2', given.negative, opening.negative, most.negative);
  return found;
}

/**
 * Entries that closed itemized VAT of the opening (4423) by neither paying nor offsetting it: no
 * credit of money, of VAT to recover or of a payment not distributed covers what they take off
 * it. Rd. 38 would lose the amount without a word.
 */
async function openingClosures(tx: Transaction, companyId: string) {
  return tx.all<{ id: string; number: number; date: string; bani: string }>(sql`
    select id, number, date, cast(taken as text) as bani from (
      select e.id, e.number, e.date, e.seq,
        sum(case l.side when 'D' then l.bani else -l.bani end) as taken,
        (select coalesce(sum(case c.side when 'C' then c.bani else -c.bani end), 0)
          from acc_lines c where c.company_id = e.company_id and c.entry_id = e.id
            and (c.account glob '5*' or c.account glob '4424*' or c.account glob '4482*')) as covered
      from acc_open_items o
      join acc_entries oe on oe.company_id = o.company_id and oe.id = o.origin_entry_id
      join acc_proposals op on op.company_id = oe.company_id and op.id = oe.proposal_id
      join acc_lines l on l.company_id = o.company_id and l.open_item_id = o.id
      join acc_entries e on e.company_id = l.company_id and e.id = l.entry_id
      join acc_proposals p on p.company_id = e.company_id and p.id = e.proposal_id
      where o.company_id = ${companyId} and o.control_account glob '4423*'
        and op.treatment_id in (${taxOpeningTreatment}, ${taxOpeningCorrection})
        and p.treatment_id not in (${taxOpeningTreatment}, ${taxOpeningCorrection}, 'tax.decision')
        and p.subject_key not like 'reverse:%' and ${entryStands('e')}
      group by e.id)
    where taken > 0 and covered < taken
    order by seq`);
}

export async function sellerDetails(tx: Transaction, companyId: string) {
  const [row] = await tx
    .select({
      partyId: partyVersions.partyId,
      version: partyVersions.version,
      details: partyVersions.details,
      hash: partyVersions.detailsHash,
    })
    .from(partyVersions)
    .innerJoin(
      parties,
      and(eq(parties.companyId, partyVersions.companyId), eq(parties.id, partyVersions.partyId)),
    )
    .where(and(eq(partyVersions.companyId, companyId), eq(parties.kind, 'self')))
    .orderBy(desc(partyVersions.version))
    .limit(1);
  return row;
}

/**
 * The VAT still deferred at the end of a period under VAT on collection: every tax entry without
 * exigibility in the period or an earlier one, monthly or quarterly. The whole set is one read:
 * an entry landing in any of those periods changes its count or its last sequence.
 */
export async function deferredVat(tx: Transaction, companyId: string, period: string) {
  const end = vatPeriodEnd(period);
  const year = Number(end.slice(0, 4));
  const quarter = Math.floor(Number(end.slice(5, 7)) / 3);
  const lastQuarter = quarter === 0 ? `${year - 1}-Q4` : `${year}-Q${quarter}`;
  const rows = await tx
    .select({ tax: taxEntries, seq: entries.seq })
    .from(taxEntries)
    .innerJoin(
      entries,
      and(eq(entries.companyId, taxEntries.companyId), eq(entries.id, taxEntries.entryId)),
    )
    .where(
      and(
        eq(taxEntries.companyId, companyId),
        eq(taxEntries.tax, 'VAT'),
        isNull(taxEntries.exigibility),
        isNotNull(taxEntries.taxPeriod),
        or(
          and(notLike(taxEntries.taxPeriod, '%Q%'), lte(taxEntries.taxPeriod, end.slice(0, 7))),
          and(like(taxEntries.taxPeriod, '%Q%'), lte(taxEntries.taxPeriod, lastQuarter)),
        ),
      ),
    )
    .orderBy(asc(entries.seq), asc(taxEntries.taxNo));
  const last = Math.max(0, ...rows.map((row) => Number(row.seq)));
  return {
    entries: rows.map((row) => ({
      ...row.tax,
      attributes: JSON.parse(row.tax.attributes) as Record<string, string>,
    })),
    read: {
      kind: 'taxPeriod' as const,
      id: `VAT|deferred|${period}`,
      version: `${rows.length}/${last}`,
    },
  };
}

/**
 * The informative rows A, A1, B and B1 of the return: what VAT on collection leaves deferred at
 * the period's end, per invoice, sales (A) and purchases (B), with the base still to collect or
 * pay and, for purchases, the VAT whose deduction waits. A1 and B1 hold the invoices whose tax
 * point falls in the last 6 months, or 2 quarters for a quarterly payer, including this period.
 */
function deferredRows(
  deferred: Awaited<ReturnType<typeof deferredVat>>['entries'],
  period: string,
  problems: DeclarationProblem[],
) {
  const groups = new Map<
    string,
    { direction: string; base: bigint; vat: bigint; taxPoint: string | null }
  >();
  for (const entry of deferred) {
    const invoice = entry.attributes.invoice;
    if (!invoice) {
      problems.push({
        code: 'D300_DEFERRED',
        message: `TVA neexigibilă din nota cu documentul ${entry.documentId ?? '–'} nu provine din sistemul TVA la încasare: rândurile informative A și B nu o pot cuprinde.`,
      });
      continue;
    }
    const group = groups.get(invoice) ?? {
      direction: entry.direction,
      base: 0n,
      vat: 0n,
      taxPoint: null,
    };
    group.base += entry.baseBani;
    group.vat += entry.direction === 'output' ? entry.taxBani : entry.deductibleBani;
    // The invoice's own entry gives the supply's date.
    if (entry.documentId === invoice && !entry.attributes.release)
      group.taxPoint =
        group.taxPoint === null || entry.taxPoint < group.taxPoint
          ? entry.taxPoint
          : group.taxPoint;
    groups.set(invoice, group);
  }
  const quarterly = period.includes('Q');
  const start = periodStart(period);
  const back = Number(start.slice(0, 4)) * 12 + Number(start.slice(5, 7)) - 1 - (quarterly ? 3 : 5);
  const since = `${Math.floor(back / 12)}-${String((back % 12) + 1).padStart(2, '0')}-01`;
  const totals: Partial<Record<D300InputElement, bigint>> = {};
  const add = (element: D300InputElement, bani: bigint) =>
    (totals[element] = (totals[element] ?? 0n) + bani);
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
 * The ranges a posted late registration (vat.lateRegistration, art. 310 alin. (6^3)) declares in
 * the first return after registration: the entries of those days are the regularization's, not
 * their period's. Read as one input: a late registration posted or reversed changes it.
 */
export async function lateCoverage(tx: Transaction, companyId: string) {
  const rows = await tx
    .select({
      attributes: taxEntries.attributes,
      base: taxEntries.baseBani,
      key: taxEntries.key,
      seq: entries.seq,
    })
    .from(taxEntries)
    .innerJoin(
      entries,
      and(eq(entries.companyId, taxEntries.companyId), eq(entries.id, taxEntries.entryId)),
    )
    .where(
      and(
        eq(taxEntries.companyId, companyId),
        eq(taxEntries.tax, 'VAT'),
        eq(taxEntries.code, regimeCodes.late),
      ),
    )
    .orderBy(asc(entries.seq));
  // A reversal mirrors the entries with negative amounts: a range counts while its entries add
  // up to something.
  const net = new Map<string, bigint>();
  for (const row of rows) {
    const attributes = JSON.parse(row.attributes) as { from?: string; until?: string };
    if (!attributes.from || !attributes.until) continue;
    const key = `${attributes.from}|${attributes.until}`;
    const one = isReversalTaxEntry(row) ? -1n : 1n;
    net.set(key, (net.get(key) ?? 0n) + (row.base === 0n ? one : row.base));
  }
  return {
    ranges: [...net]
      .filter(([, value]) => value !== 0n)
      .map(([key]) => {
        const [from, until] = key.split('|') as [string, string];
        return { from, until };
      }),
    read: {
      kind: 'taxPeriod' as const,
      id: 'VAT|late-registration',
      version: `${rows.length}/${Math.max(0, ...rows.map((row) => Number(row.seq)))}`,
    },
  };
}

/** Sales booked without VAT on days the company is recorded as registered (a registration
 * recorded back to the threshold's crossing): the late registration's to declare. */
async function salesWithoutVat(
  tx: Transaction,
  companyId: string,
  from: string,
  to: string,
): Promise<{ id: string; number: string | null; date: string }[]> {
  return tx
    .select({ id: documents.id, number: documents.number, date: documents.docDate })
    .from(documents)
    .where(
      and(
        eq(documents.companyId, companyId),
        eq(documents.kind, 'invoice.issued'),
        sql`${documents.docDate} >= ${from} and ${documents.docDate} <= ${to}`,
        sql`exists (select 1 from acc_proposals p join acc_entries e on e.company_id = p.company_id
          and e.proposal_id = p.id where p.company_id = ${documents.companyId}
          and p.subject_key = 'document:' || ${documents.id})`,
        sql`not exists (select 1 from ${taxEntries} t where t.company_id = ${documents.companyId}
          and t.document_id = ${documents.id} and t.direction = 'output'
          and (t.code like 'S-%' or t.code like 'EXP-%' or t.code like 'EX-%'
            or t.code like 'TI-%' or t.code like 'MS-%'))`,
      ),
    );
}

/** The number and date of each decision, by document. */
async function decisionNames(tx: Transaction, companyId: string, ids: readonly string[]) {
  if (!ids.length) return new Map<string, { number: string | null; date: string }>();
  const rows = await tx
    .select({ id: documents.id, number: documents.number, date: documents.docDate })
    .from(documents)
    .where(and(eq(documents.companyId, companyId), inArray(documents.id, [...new Set(ids)])));
  return new Map(rows.map(({ id, ...named }) => [id, named]));
}

/** VAT to pay less to recover, in bani, of a period no return in force declares. */
interface UndeclaredVat {
  period: string;
  vat: bigint;
  /** What no settlement closed of it: in no balance of 4423 or 4424. */
  unsettled: bigint;
  /** Its return was rejected, or reopened before it was filed, and no other stands. */
  dropped: boolean;
}
/**
 * The company's own periods before a day that hold VAT and have no return in force, the earliest
 * first: those with a part not settled, those settled after the last return in force, and those
 * since the opening whose return is in force no more. Of a settled one before a return in force,
 * with none prepared here, nobody said it is undeclared.
 */
async function undeclaredVat(
  tx: Transaction,
  companyId: string,
  loaded: Loaded,
  start: string,
  opened: string | null,
): Promise<UndeclaredVat[]> {
  const open = new Map(
    (await heldVat(tx, companyId, () => Promise.resolve(loaded))).map((item) => [
      item.period,
      item.output - item.input,
    ]),
  );
  const rows = await tx.all<{ period: string; vat: string }>(sql`
    select tax_period as period,
      cast(sum(case direction when 'output' then ledger_bani else -ledger_bani end) as text) as vat
    from acc_tax_entries
    where company_id = ${companyId} and tax = 'VAT' and tax_period is not null
      and exigibility is not null
    group by tax_period`);
  const returns = (await standingVatReturns(tx, companyId, { rejected: true })).filter(
    ({ period }) => periodStart(period) < start,
  );
  const stands = returns.filter(inForce).map(({ period }) => period);
  const dropped = (period: string) =>
    (opened === null || vatPeriodEnd(period) >= opened) &&
    returns.some((row) => row.period === period && !inForce(row));
  return rows
    .map(({ period, vat }) => ({
      period,
      vat: BigInt(vat),
      unsettled: open.get(period) ?? 0n,
      dropped: dropped(period),
    }))
    .filter(
      ({ period, vat, unsettled, dropped: gone }) =>
        periodStart(period) < start &&
        !stands.includes(period) &&
        (unsettled !== 0n ||
          (vat !== 0n &&
            (gone || !stands.some((other) => periodStart(other) > periodStart(period))))) &&
        vatPeriodStanding(loaded, period).standing === 'own' &&
        payerIn(loaded, periodStart(period), vatPeriodEnd(period)),
    )
    .sort((a, b) => periodStart(a.period).localeCompare(periodStart(b.period)));
}

/** The VAT of before the opening that a difference from the books is: of one period or of all, less
 * the documents whose VAT a note already took out. */
function differenceBeforeOpening(
  items: readonly VatBeforeOpening[],
  corrected: bigint,
  matches: (bani: bigint) => boolean,
): VatBeforeOpening[] {
  const documents = items.flatMap((item) => item.documents);
  const sum = (of: readonly VatDocument[]) => of.reduce((all, { vat }) => all + lei(vat), 0n);
  let left = [...items];
  if (corrected !== 0n && documents.length <= 12)
    for (let chosen = 1; chosen < 2 ** documents.length; chosen += 1) {
      const settled = documents.filter((_, at) => (chosen >> at) & 1);
      if (sum(settled) !== corrected) continue;
      left = items.flatMap((item) => {
        const kept = item.documents.filter((document) => !settled.includes(document));
        return kept.length ? [{ ...item, amount: ron(sum(kept)), documents: kept }] : [];
      });
      break;
    }
  const one = left.find((item) => matches(sum(item.documents)));
  if (one) return [one];
  return left.length > 1 && matches(sum(left.flatMap((item) => item.documents))) ? left : [];
}

/** Of them, those no return filed outside holds: one whose difference from the books a person
 * confirmed holds the periods before it when it is their VAT, within its rounding. */
function heldByNone(undeclared: readonly UndeclaredVat[], confirmed: readonly OutsideVat[]) {
  let left = [...undeclared];
  for (const row of confirmed) {
    const end = vatPeriodEnd(row.period);
    const rounding = d300RoundingBani({
      year: Number(end.slice(0, 4)),
      month: Number(end.slice(5, 7)),
    });
    const before = left.filter(({ period }) => periodStart(period) < periodStart(row.period));
    const apart =
      row.compared!.difference - before.reduce((sum, { unsettled }) => sum + unsettled, 0n);
    if (apart <= rounding && -apart <= rounding)
      left = left.filter((item) => !before.includes(item));
  }
  return left;
}

async function inputsOf(
  tx: Transaction,
  companyId: string,
  period: string,
  rules: (tx: Transaction, companyId: string) => Promise<RuleContext>,
  /** The differences of returns filed outside that a person confirms for this one. */
  confirmed: readonly ConfirmedDifference[] = [],
) {
  const { loaded, readSet } = await loadState(tx, companyId, {
    taxPeriods: [{ tax: 'VAT', period }],
    profile: true,
    // The VAT payable of earlier periods and of decisions: what is paid of it (rd. 38–39).
    openItems: [{ accounts: ['4423'], kind: 'tax.payable', origins: true }],
  });
  const seller = await sellerDetails(tx, companyId);
  const previous = await previousReturn(tx, companyId, loaded, period, confirmed);
  const opening = await openingVat(tx, companyId);
  const opened = await booksOpened(tx, companyId);
  const closures = await openingClosures(tx, companyId);
  const deferred = await deferredVat(tx, companyId, period);
  const late = await lateCoverage(tx, companyId);
  // Distance sales and TBE services to EU consumers (core ro/oss): the information section.
  const distance = await distanceInformation(tx, companyId, vatPeriodEnd(period));
  // The returns filed outside before this one, beside the books of their periods.
  const filedOutside = await outsideVat(tx, companyId, late.ranges, periodStart(period), confirmed);
  // VAT in periods that are not the company's own, which none of those returns declares.
  const offPeriod = await vatOutsideReturns(
    tx,
    companyId,
    loaded,
    vatPeriodEnd(period),
    filedOutside.returns,
  );
  const declared = await standingVatReturns(tx, companyId, { rejected: true, confirmed });
  const standingReturns = declared.filter(inForce);
  // Authorized, never filed, and opened again: none stands in their place yet.
  const reopened = declared
    .filter((row) => !inForce(row) && row.state !== 'rejected')
    .map((row) => row.period);
  // What the returns before this one left out of rd. 38 and rd. 41 under a facility.
  const { unpaid: leftOut, negative: negativeLeftOut } = leftOutBefore(
    declared,
    periodStart(period),
  );
  // Which part of a debt carried in part each payment extinguished, as a person said.
  const paidOf = await leftOutPaid(tx, companyId);
  // Whether a return filed outside carried what the one prepared here left out: asked.
  const filedUnknown = standingReturns.filter(
    (row) => row.filedSums === 'unknown' && vatPeriodEnd(row.period) < vatPeriodEnd(period),
  );
  const undeclared = await undeclaredVat(tx, companyId, loaded, periodStart(period), opening.date);
  // What is still unpaid of the previous return's balance.
  const owed = previous
    ? await owedByReturns(tx, companyId, {
        standing: standingReturns,
        declared,
        company: loaded,
        last: previous.standing,
        opened: opening.date,
        leftOut,
        paidOf,
        negativeLeftOut,
      })
    : null;
  const reversed = await reversedPayments(tx, companyId);
  const start = periodStart(period);
  const first =
    opening.date !== null && start <= opening.date && opening.date <= vatPeriodEnd(period);
  // The decisions a person says are not outstanding, out of both balances.
  const states = await decisionStates(tx, companyId);
  // Only a decision a person spoke of asks for the day the return is due by.
  const filed = {
    by: states.size
      ? obligationDue('D300', { start, end: vatPeriodEnd(period) }, await rules(tx, companyId)).due
      : vatPeriodEnd(period),
  };
  const aside = setAside(states, filed);
  const decisions = await decisionsAside(tx, companyId, {
    period,
    filed,
    states,
    standing: standingReturns,
    taken: owed?.takenOf ?? new Map(),
  });
  /** The balance the accounts give, less what this return itself leaves out, in lei. */
  const balanceOfBooks = (own: { leftOut?: string; negativeLeftOut?: string }) => {
    const and = (before: LeftOut, lei = '0') => new Map(before).set(period, BigInt(lei) * 100n);
    return vatBalance(tx, companyId, {
      period,
      standing: standingReturns,
      declared,
      opening,
      elsewhere: offPeriod.declared,
      decisions: { bani: decisions.bani, aside },
      leftOut: and(leftOut, own.leftOut),
      paidOf,
      negativeLeftOut: and(negativeLeftOut, own.negativeLeftOut),
    });
  };
  const accounts = await balanceOfBooks({});
  // What the books cannot place: money beside a decision, or paid before they began, above the
  // leu a payment in whole lei may have over the VAT to the ban.
  // Paid above the returns and above the decisions still on rd. 39, which it covers first.
  const above = owed
    ? owed.ahead -
      accounts.annulled -
      least(owed.ahead, positive(accounts.assessed - owed.assessedTaken))
    : 0n;
  const unplaced =
    (await unplacedVat(tx, companyId, {
      first,
      rounding: accounts.rounding.above + 100n,
      before: start,
      unread: owed ? owed.unread : null,
      aside,
    })) ??
    (above > accounts.rounding.above + 100n
      ? await unplacedAccessory(tx, companyId, above, aside, owed!.leftOutTaken)
      : null);
  const openedPaid = await openingPaid(tx, companyId);
  const inputs: ReadSetEntry[] = [
    ...readSet,
    deferred.read,
    late.read,
    distance.read,
    filedOutside.read,
    ...offPeriod.reads,
    ...(undeclared.length
      ? [
          {
            kind: 'taxPeriod' as const,
            id: 'VAT|undeclared',
            version: hashOf(
              undeclared.map(({ period, vat, unsettled }) => [
                period,
                String(vat),
                String(unsettled),
              ]),
            ),
          },
        ]
      : []),
    ...(owed === null
      ? []
      : [
          {
            kind: 'taxPeriod' as const,
            id: `VAT|owed|${period}`,
            version: hashOf({
              unpaid: String(owed.unpaid),
              ...(owed.ahead ? { ahead: String(owed.ahead) } : {}),
              ...(owed.assessedTaken ? { assessedTaken: String(owed.assessedTaken) } : {}),
              unsettled: owed.unsettled,
              ...(owed.unclear ? { unclear: owed.unclear } : {}),
              ...(owed.inPart.length
                ? { inPart: owed.inPart.map((part) => leftOutPaidQuestion(part).params) }
                : {}),
              ...(reversed.length ? { reversed: reversed.map((row) => row.movementId) } : {}),
            }),
          },
        ]),
    {
      kind: 'taxPeriod' as const,
      id: `VAT|balance|${period}`,
      version: hashOf({
        total: String(accounts.total),
        unplaced: unplaced?.note ?? null,
        opened: String(openedPaid),
        ...(states.size ? { decisions: [...states].map(([id, state]) => [id, state]) } : {}),
      }),
    },
    ...(seller ? [{ kind: 'party' as const, id: seller.partyId, version: seller.hash }] : []),
    // The return whose balances this one carries: replacing it makes this one stale.
    ...(previous
      ? [{ kind: 'artifact' as const, id: previous.period, version: previous.version }]
      : []),
    // The first return takes the opening's balances; a later one checks that they still say what
    // that one declared.
    ...opening.reads,
    // What a person answered of the balances this return carries or claims back.
    ...(await carriedAnswers(tx, companyId, period)),
  ];
  return {
    loaded,
    seller,
    inputs,
    opening,
    opened,
    closures,
    deferred: deferred.entries,
    late: late.ranges,
    distance,
    filedOutside: filedOutside.returns,
    offPeriod,
    undeclared,
    reopened,
    owed,
    reversed,
    balanceOfBooks,
    filedUnknown,
    decisions,
    named: await decisionNames(tx, companyId, [
      ...decisions.decisions.map(({ documentId }) => documentId),
      ...decisions.unasked,
      ...(unplaced?.decisions ?? []),
    ]),
    unplaced,
    openedPaid,
  };
}

/** The day of the supply a credit note's entry adjusts: its original invoice's (an entry that
 * releases or reverses another keeps that one's own tax point). */
async function adjustedSupply(tx: Transaction, companyId: string, entry: TaxLedgerEntry) {
  const original = entry.originTaxEntry?.split(':')[0];
  if (!original) return undefined;
  const [document] = await tx
    .select({ date: documents.docDate })
    .from(documents)
    .where(and(eq(documents.companyId, companyId), eq(documents.id, original)));
  return document?.date;
}

/** What an entry brings to a return from a period already declared, on one of its rows. */
interface CarriedIn {
  entryId: string;
  period: string;
  direction: 'output' | 'input';
  row: string;
  base: bigint;
  vat: bigint;
}

/** The entries behind them, as a person recognizes them. */
async function describedRegularizations(
  tx: Transaction,
  companyId: string,
  items: readonly CarriedIn[],
  owed: ReadonlyMap<string, bigint>,
) {
  if (!items.length) return [];
  const rows = await tx
    .select({
      id: entries.id,
      seq: entries.seq,
      number: entries.number,
      date: entries.date,
      description: entries.description,
    })
    .from(entries)
    .where(
      and(
        eq(entries.companyId, companyId),
        inArray(entries.id, [...new Set(items.map((item) => item.entryId))]),
      ),
    );
  const known = new Map(rows.map((row) => [row.id, row]));
  return items
    .toSorted(
      (a, b) =>
        Number(known.get(a.entryId)!.seq) - Number(known.get(b.entryId)!.seq) ||
        Number(a.row) - Number(b.row),
    )
    .map((item) => {
      const entry = known.get(item.entryId)!;
      return {
        entryId: item.entryId,
        number: Number(entry.number),
        date: entry.date,
        description: entry.description,
        period: item.period,
        direction: item.direction,
        row: item.row,
        base: ron(item.base),
        vat: ron(item.vat),
        late: (owed.get(item.entryId) ?? 0n) > 0n,
      };
    });
}
type Regularization = Awaited<ReturnType<typeof describedRegularizations>>[number];

const regularizationText = (item: Regularization) =>
  `nota nr. ${item.number} din ${item.date} (${item.description}), din ${item.period}, rândul ${item.row}: bază ${item.base} lei, TVA ${item.direction === 'output' ? 'colectată' : 'dedusă'} ${item.vat} lei`;

/** The return's pro-rata header (art. 300; OPANAF nr. 174/2026, "Pro rata de deducere"). */
function proRataOf(
  loaded: Awaited<ReturnType<typeof inputsOf>>['loaded'],
  period: string,
  given: string,
): { value: string; problem?: DeclarationProblem } {
  // The period's year-end adjustment that stands: a storno withdraws its definitive pro-rata.
  const adjustment = standingTaxEntries(loaded.taxLedger.get(`VAT|${period}`)?.entries ?? [])
    // One of a year already declared (`regularizes`) corrects that year's, not this period's.
    .filter(
      (entry) =>
        entry.code === adjustmentCodes.prorata &&
        entry.attributes.definitive &&
        !entry.attributes.regularizes,
    )
    .at(-1);
  const provisional = provisionalProrata(loaded.profile, vatPeriodEnd(period));
  const derived = adjustment
    ? adjustment.attributes.definitive!
    : provisional.found && provisional.fact.kind === 'percent'
      ? String(provisional.fact.percent)
      : null;
  if (provisional.found && provisional.fact.kind === 'special')
    return {
      value: given,
      problem: {
        code: 'PRORATA_SPECIAL',
        message:
          'Pro rata specială (art. 300 alin. (16)–(18) din Codul fiscal) nu este încă acoperită.',
      },
    };
  if (derived === null) return { value: given };
  if (given !== '100' && given !== derived)
    return {
      value: derived,
      problem: {
        code: 'PRORATA_OPTION',
        message: `Pro rata perioadei este ${derived}% (${adjustment ? 'definitivă, din ajustarea de la sfârșitul anului' : 'provizorie, vat.prorata'}), nu ${given}%.`,
      },
    };
  return { value: derived };
}

/** Whether the company is registered under art. 316 on some day of a period. */
function payerIn(
  loaded: Awaited<ReturnType<typeof inputsOf>>['loaded'],
  start: string,
  end: string,
) {
  return (
    profileAt(loaded, 'vat.status', start as LocalDate) === 'normal_vat' ||
    loaded.profile.some(
      (fact) =>
        fact.axis === 'vat.status' &&
        fact.value === 'normal_vat' &&
        fact.effectiveFrom >= start &&
        fact.effectiveFrom <= end,
    )
  );
}

/** The VAT return (D300) from the VAT ledger of a tax period. */
export function d300Declaration(
  rules: (tx: Transaction, companyId: string) => Promise<RuleContext>,
  formats: ReturnFormats = returnFormats,
): DeclarationKind {
  return {
    kind: 'D300',
    description: 'Decont de taxă pe valoarea adăugată (D300)',
    tax: 'VAT',
    period: vatPeriod,
    format: (period) =>
      verifiedFormat(formats, 'D300', period, () => `D300 ${d300Namespace(returnPeriod(period))}`),
    options: d300Options,
    inputs: async (tx, companyId, period) => (await inputsOf(tx, companyId, period, rules)).inputs,
    // OPANAF nr. 174/2026: no rectifying return is admitted for an earlier one's data.
    async filedOnce(tx, companyId, period) {
      const filed = await filedReturns(tx, companyId, 'D300', period);
      return filed.length
        ? { code: 'VAT_RETURN_FILED', message: filedVatReturnMessage(filed) }
        : null;
    },
    // A refund takes all that is carried until the period (art. 303 alin. (7)–(8)): what a later
    // settlement already offset of it would be used twice. The same of a balance the return leaves
    // out of rd. 41, above the part it carries: a settlement made without this return in force took it.
    async authorization(tx, companyId, { period, summary }) {
      const { uncarried } = (summary ?? {}) as VatReturnSummary;
      if (uncarried) return [uncarriedNotice(uncarried)];
      const { negative: carried = '0', negativeLeftOut = '0' } =
        ((summary ?? {}) as { facility?: { negative?: string; negativeLeftOut?: string } })
          .facility ?? {};
      if (negativeLeftOut !== '0') {
        const found = await laterOffsetsBefore(tx, companyId, period);
        const offset = found.reduce((sum, { bani }) => sum + bani, 0n);
        // Whole lei on the return, the ban in the books.
        if (offset > BigInt(carried) * 100n + 100n)
          return found.map((entry) => ({
            code: 'VAT_OFFSET_NOT_CARRIED',
            message: `Nota nr. ${entry.number} din ${roDate(entry.date)} (regularizarea TVA pentru ${periodName(entry.period)}) a compensat ${ron(entry.bani)} lei din TVA de recuperat din perioadele de dinainte de ${periodName(period)}, dar decontul pentru ${periodName(period)} nu preia la rd. 41 ${negativeLeftOut} lei din acel sold. Stornați nota, autorizați decontul, apoi înregistrați din nou regularizarea TVA pentru ${periodName(entry.period)}.`,
          }));
      }
      if (!(summary as { refundRequested?: boolean } | null)?.refundRequested) return [];
      return (await laterOffsets(tx, companyId, period)).map((entry) => ({
        code: 'VAT_REFUND_OFFSET',
        message: `Decontul cere rambursarea TVA, dar nota nr. ${entry.number} din ${entry.date} (regularizarea TVA pentru ${entry.period}) a compensat deja ${ron(entry.bani)} lei din aceeași sumă. Stornați nota, autorizați decontul, apoi înregistrați din nou regularizarea TVA pentru ${entry.period}.`,
      }));
    },
    async prepare(tx, companyId, period, raw) {
      const options = d300Options.parse(raw);
      const problems: DeclarationProblem[] = [];
      // What the return is made stale by is read as anyone reads it, without the options.
      const read = await inputsOf(tx, companyId, period, rules);
      const { inputs } = read;
      const {
        loaded,
        seller,
        opening,
        opened,
        closures,
        deferred,
        late,
        distance,
        filedOutside,
        offPeriod,
        owed,
        undeclared,
        reopened,
        reversed,
        balanceOfBooks,
        filedUnknown,
        decisions,
        named,
        unplaced,
        openedPaid,
      } = options.confirmedOutside?.length
        ? await inputsOf(
            tx,
            companyId,
            period,
            rules,
            options.confirmedOutside.map((item) => ({
              period: item.period,
              difference: String(parseMoney(item.difference, 'RON')),
            })),
          )
        : read;
      const notices: DeclarationProblem[] = [];
      const decisionName = (id: string) => {
        const { number, date } = named.get(id) ?? {};
        return `decizia${number ? ` nr. ${number}` : ''}${date ? ` din ${roDate(date)}` : ''}`;
      };
      const decisionQuestion = (id: string) => {
        const { number, date } = named.get(id) ?? {};
        return {
          kind: 'vat.decision',
          subject: { kind: 'document', id },
          params: { ...(number ? { number } : {}), ...(date ? { date } : {}) },
        };
      };
      for (const { documentId, bani, state } of decisions.decisions.filter(
        (item) => item.bani > 0n,
      ))
        notices.push({
          code: 'VAT_DECISION_LEFT_OUT',
          message: `Rândul ${printedRow('R36_2', period)} nu cuprinde ${ron(bani)} lei din ${decisionName(documentId)}, care nu sunt restanți din ${roDate(state.from)}: ${decisionGroundText[state.ground]}. Motivul scris de persoana care a răspuns: ${state.reason}`,
        });
      // The books put money on a decision that is not outstanding, which ANAF may have put on the VAT.
      for (const { documentId, paid, by, confirmed } of decisions.decisions) {
        const given = options.decisionPaid?.find((item) => item.documentId === documentId);
        if (paid === 0n || given?.amount === ron(paid) || confirmed === paid) {
          if (paid > 0n && given)
            notices.push({
              code: 'VAT_DECISION_PAID',
              message: `Plățile făcute după ce ${decisionName(documentId)} nu a mai fost restantă au stins ${ron(paid)} lei din ea. Motivul scris de persoana care a pregătit decontul: ${given.reason}`,
            });
          continue;
        }
        problems.push({
          code: 'VAT_DECISION_PAID',
          message: `Registrele au pus ${ron(paid)} lei din plățile către ANAF pe ${decisionName(documentId)}, deși suma ei nu era restantă la data plății: rândul ${printedRow('R35_2', period)} ar cuprinde TVA care poate fi plătită. Verificați fișa pe plătitor. Dacă ANAF a stins cu acești bani alte datorii, ${takenBack(by)}: registrele nu mai pun banii pe ea. Dacă ANAF a stins decizia, confirmați suma și scrieți motivul.`,
          details: { documentId, amount: ron(paid), question: decisionQuestion(documentId) },
        });
      }
      // Money a person says paid none of the debts beside it: true of the sum they read.
      const kept =
        unplaced && options.keptAhead?.amount === ron(unplaced.bani) ? options.keptAhead : null;
      if (options.keptAhead && !unplaced)
        problems.push({
          code: 'KEPT_AHEAD_NOTHING',
          message:
            'Registrele nu au TVA plătită în avans lângă o datorie pe care ar fi putut să o stingă: nu este nimic de indicat.',
        });
      const before = await previousReturn(tx, companyId, loaded, period);
      if (before && options.previous)
        problems.push({
          code: 'PREVIOUS_KNOWN',
          message: `Decontul perioadei ${before.period} este în registre; soldurile lui nu se introduc manual.`,
        });
      if (before?.standing.contradicted)
        problems.push({
          code: 'PREVIOUS_CONTRADICTED',
          message: contradictedMessage(before.standing),
        });
      for (const row of filedUnknown) {
        const question = filedCarriedQuestion(row);
        problems.push({
          code: 'VAT_FILED_CARRIED',
          message: vatFiledCarried.prompt(
            question.subject,
            vatFiledCarried.params.parse(question.params),
          ),
          details: { question },
        });
      }
      // One at a time: what an answer leaves of the two parts is what the next one is asked with.
      // Not while a payment is asked about that the books put on a decision not outstanding: booked
      // again, it pays the debts otherwise.
      const decisionPaid = problems.some(({ code }) => code === 'VAT_DECISION_PAID');
      const [part] = decisionPaid ? [] : (owed?.inPart ?? []);
      if (part) {
        const question = leftOutPaidQuestion(part);
        problems.push({
          code: 'VAT_LEFT_OUT_PAID',
          message: vatLeftOutPaid.prompt(
            question.subject,
            vatLeftOutPaid.params.parse(question.params),
          ),
          details: { question },
        });
      }
      if (before && owed?.unsettled.length)
        problems.push({
          code: 'PREVIOUS_UNSETTLED',
          message: `TVA din ${owed.unsettled.map(({ period }) => periodName(period)).join(', ')} este declarată, dar nu este regularizată în registre (conturile 4427 și 4426 nu sunt închise în 4423 sau 4424): nu se poate ști ce s-a plătit din ea, pentru rândul ${printedRow('R35_2', period)}. Înregistrați întâi regularizarea TVA (${treatmentName('vat.settle')}), apoi pregătiți decontul.`,
          details: {
            periods: owed.unsettled.map(({ period }) => period),
            treatment: 'vat.settle',
            input: owed.unsettled[0]!,
          },
        });
      // The bank paid it and the books hold it no more: rd. 38 would ask for it again.
      const closed = (await closedMonths(tx, companyId)).map(({ month }) => month);
      /** What opens a month again: every month closed from it on, the last one first. */
      const reopening = (date: string) => {
        const months = closed.filter((month) => month >= date.slice(0, 7));
        return months.length
          ? {
              text: `redeschideți luna ${periodName(date.slice(0, 7))}, după lunile închise de după ea și, dacă este închis, după exercițiu (cerere de redeschidere, aprobată de o persoană)`,
              input: { month: months.at(-1)! },
            }
          : null;
      };
      if (reversed.length) {
        const [row] = reversed;
        const reopen = reopening(row!.date);
        // The payment returns on the bank's day and its storno stays in a later month: each month's
        // balance of the bank account keeps to its statement only with the sum carried between them.
        const [paidIn, reversedIn] = [row!.date, row!.reversedOn].map((day) => day.slice(0, 7));
        const between =
          paidIn === reversedIn
            ? ''
            : ` Plata revine în ${periodName(paidIn!)}, iar stornarea rămâne în ${periodName(reversedIn!)}: pentru ca soldul contului bancar să corespundă extrasului în ambele luni, înregistrați aceeași sumă prin nota contabilă 5121 = 473 în ${periodName(paidIn!)} și prin nota 473 = 5121 în ${periodName(reversedIn!)}.`;
        problems.push({
          code: 'PREVIOUS_PAYMENT_REVERSED',
          message: `Plata de TVA de ${ron(BigInt(row!.minor))} lei din ${roDate(row!.date)} (mișcarea bancară ${row!.reference}) a fost stornată, iar mișcarea nu a mai fost înregistrată: rândul ${printedRow('R35_2', period)} ar cuprinde o sumă plătită. ${reopen ? `Luna plății este închisă: ${reopen.text}. Apoi înregistrați` : 'Înregistrați'} din nou mișcarea (${treatmentName('tax.pay')}) și pregătiți decontul. Dacă nu a fost o plată de TVA, înregistrați mișcarea ca ceea ce a fost.${between}`,
          details: {
            movements: reversed.map((item) => item.movementId),
            ...(reopen
              ? { reopen: { operation: 'periods.reopen.request', input: reopen.input } }
              : {}),
            treatment: 'tax.pay',
            input: { movementId: row!.movementId, to: 'vat' },
          },
        });
      } else if (kept) {
        notices.push({
          code: 'VAT_KEPT_AHEAD',
          message: `${unplacedText(unplaced!)} Persoana care a pregătit decontul arată că banii rămân plătiți în avans, pentru TVA următoare: ${kept.reason}`,
        });
      } else if (unplaced && !owed?.unsettled.length && !part && !decisionPaid) {
        // Not while another question is asked of a payment: what it left ahead follows from the
        // answer.
        problems.push({
          code: 'VAT_PAYMENT_UNPLACED',
          message: `${unplacedText(unplaced)} Registrele nu spun ce datorie au stins banii. Verificați fișa pe plătitor și înregistrați nota pe soldurile deschise: ${unplacedNote(unplaced)}. Apoi pregătiți decontul. ${unplaced.decisions.length ? `Dacă ${inWords(unplaced.decisions.map(decisionName))} nu ${unplaced.decisions.length > 1 ? 'sunt restante' : 'este restantă'}, spuneți întâi acest lucru, cu temeiul și documentul. ` : ''}Dacă banii nu au stins nicio datorie dintre cele de mai sus, indicați că rămân plătiți în avans și scrieți motivul.`,
          details: {
            amount: ron(unplaced.bani),
            ...(unplaced.decisions.length
              ? { question: decisionQuestion(unplaced.decisions[0]!) }
              : {}),
            treatment: 'ledger.general',
            input: { purpose: 'general', lines: unplaced.note },
          },
        });
      } else if (before && owed?.paidEarly && !owed.unsettled.length) {
        const { entryId, date, bani, note } = owed.paidEarly;
        const reopen = reopening(date);
        const again = `stornați plata cu data din aceeași lună (${treatmentName('ledger.reverse')}) și înregistrați-o din nou (${treatmentName('tax.pay')})`;
        problems.push({
          code: 'PREVIOUS_PAID_EARLY',
          message: `Din plata de TVA din ${roDate(date)}, ${ron(bani)} lei nu au găsit nicio datorie în registre și au rămas ca plată în plus, iar TVA din perioadele precedente este acum datorată: nu se știe dacă plata o stinge. Dacă plata a stins o datorie de dinaintea preluării, care lipsește din deschidere, corectați deschiderea. Dacă este pentru TVA datorată acum, ${
            reopen
              ? `${note.length ? 'lăsați plata cum este și înregistrați, într-o lună deschisă, nota 4423 = 4482 pe cele două solduri deschise; altfel, ' : ''}${reopen.text}, apoi ${again}`
              : again
          }. La urmă pregătiți decontul.`,
          details:
            reopen && note.length
              ? { treatment: 'ledger.general', input: { purpose: 'general', lines: note } }
              : {
                  ...(reopen
                    ? { reopen: { operation: 'periods.reopen.request', input: reopen.input } }
                    : {}),
                  treatment: 'ledger.reverse',
                  input: { entryId },
                },
        });
      }
      // A person closed the accounts of a period the app cannot settle: where the books do not say
      // what was paid of it, that person does, and whoever authorizes the return reads it.
      const stated = options.statedUnpaid;
      const declaredBefore = before?.balances?.R41_2 ?? 0;
      if (before && owed?.unclear) {
        if (!stated || stated.period !== before.period)
          problems.push({
            code: 'PREVIOUS_BY_HAND',
            message: `TVA din ${periodName(before.period)} este închisă în registre prin note scrise de o persoană, iar din ele nu reiese cât s-a plătit din ${d300BalanceNames(before.period).payable}, ${declaredBefore} lei. Verificați fișa pe plătitor și indicați suma rămasă neachitată din decontul acelei perioade, cu motivul.`,
            details: { period: before.period, declared: declaredBefore },
          });
        else if (stated.unpaid > declaredBefore)
          problems.push({
            code: 'STATED_UNPAID_RANGE',
            message: `Suma neachitată indicată (${stated.unpaid} lei) depășește ${d300BalanceNames(before.period).payable} din decontul pentru ${periodName(before.period)}: ${declaredBefore} lei.`,
          });
        else
          notices.push({
            code: 'PREVIOUS_UNPAID_STATED',
            message: `Rândul ${printedRow('R35_2', period)} cuprinde ${stated.unpaid} lei neachitați din decontul pentru ${periodName(before.period)} (TVA de plată declarată: ${declaredBefore} lei), cât a indicat persoana care a pregătit decontul: ${stated.reason}`,
          });
      } else if (stated)
        problems.push({
          code: 'STATED_UNPAID_KNOWN',
          message:
            'Suma rămasă neachitată din decontul precedent reiese din registre și nu se indică manual.',
        });
      if (before?.unstated)
        problems.push({
          code: 'PREVIOUS_FIGURES',
          message: `Decontul pentru ${periodName(before.period)} este înregistrat ca depus în afara xFactura, fără soldurile lui. Completați înregistrarea depunerii cu ${d300BalanceNames(before.period).payable}, ${d300BalanceNames(before.period).negative} și dacă s-a cerut rambursarea: decontul acestei perioade pornește de la ele.`,
        });
      // VAT a return filed outside declares and the books do not hold, or the reverse, would be in
      // no return here: refused until booked, or confirmed by the person with a reason.
      const confirmedOutside = (item: OutsideVat) =>
        item.confirmed ??
        options.confirmedOutside?.find(
          (given) =>
            given.period === item.period && given.difference === ron(item.compared!.difference),
        )?.reason;
      const differing = filedOutside.filter((item) => item.compared?.beyondRounding);
      const unexplained = differing.filter((item) => confirmedOutside(item) === undefined);
      if (unexplained.length)
        problems.push({
          code: 'OUTSIDE_VAT_DIFFERS',
          message: `${unexplained.map(outsideVatText).join(' ')} Dacă ați verificat și diferența este justificată, confirmați-o și scrieți motivul.`,
          details: {
            differences: unexplained.map(({ period: filedPeriod, compared }) => ({
              period: filedPeriod,
              filed: ron(compared!.filed),
              books: ron(compared!.books),
              difference: ron(compared!.difference),
            })),
          },
        });
      for (const item of filedOutside) {
        const { compared, facility, sums } = item;
        // Said by the return that carries its balance, which its authorization confirms.
        if (compared && facility && sums?.carried === false && item.period === before?.period)
          notices.push({
            code: 'OUTSIDE_VAT_LEFT_OUT',
            message: outsideLeftOutText(item),
          });
        if (!compared) continue;
        if (compared.beyondRounding) {
          const reason = confirmedOutside(item);
          if (reason)
            notices.push({
              code: 'OUTSIDE_VAT_CONFIRMED',
              message: `Decontul pentru ${periodName(item.period)}, depus în afara xFactura, ${besideBooks(compared.difference)} (decont ${ron(compared.filed)} lei, registre ${ron(compared.books)} lei). Diferența este confirmată: ${reason}${sums?.asConfirmed ? ` ${olderDebtText(item, printedRow('R35_2', period))}` : ''}`,
            });
        }
        const rest = apartFromBooks(item);
        if ((!compared.beyondRounding || sums?.asConfirmed) && (rest >= 100n || rest <= -100n))
          notices.push({
            code: 'OUTSIDE_VAT_ROUNDING',
            message: `${sums?.asConfirmed ? 'Lăsând la o parte TVA nepreluată, decontul' : 'Decontul'} pentru ${periodName(item.period)}, depus în afara xFactura, ${besideBooks(rest)}, în limita rotunjirilor din decont.`,
          });
      }
      const end = vatPeriodEnd(period);
      if (vatPeriodOf(loaded, end) !== period)
        problems.push({
          code: 'VAT_PERIOD',
          message: `Perioada fiscală a companiei pentru ${end} este ${vatPeriodOf(loaded, end)}, nu ${period}.`,
        });
      // VAT in periods that are not the company's own is in no return: a person answers for it.
      const left = await outsideProblem(tx, companyId, offPeriod.outside);
      if (left) problems.push(left);
      // A registration or a cancellation during the period: the return covers the days of the
      // normal regime, the first one from the registration, the last one up to the cancellation
      // (art. 310 alin. (7), art. 316 alin. (13)).
      const start = periodStart(period);
      // The balances carried in with the opening, for the first return kept here: read from the
      // books once itemized, or stated by the person, never both and never left out in silence.
      const first = opening.date !== null && start <= opening.date && opening.date <= end;
      if (openedPaid >= 100n && (owed ? owed.unpaid : first ? opening.gross : 0n) > 0n)
        problems.push({
          code: 'OPENING_PAID_UNKNOWN',
          message: `La deschidere sunt preluați ${ron(openedPaid)} lei plătiți statului și nedistribuiți (4482), fără să se știe pentru ce impozit, iar TVA din perioadele precedente este datorată. Dacă sunt TVA plătită în avans, defalcați-i ca plată nedistribuită de tip TVA (Preluarea obligațiilor fiscale) sau stingeți datoria prin nota 4423 = 4482; dacă sunt plătiți în contul unic, defalcați-i fără tip.`,
          details: { account: '4482', amount: ron(openedPaid) },
        });
      const booked = unpaidVat(loaded, period);
      // What a decision established, less what the returns' negative balances took of it and what
      // was paid above the VAT they carry.
      const taken = owed?.assessedTaken ?? 0n;
      const assessed = positive(booked.assessed - decisions.bani - taken);
      const spare = owed?.ahead ?? 0n;
      const setAgainst = kept && unplaced?.on === '4482' ? 0n : spare < assessed ? spare : assessed;
      // VAT to recover of a later period was taken off an older debt by the return between.
      const books =
        before && owed
          ? {
              ...booked,
              assessed: assessed - setAgainst,
              unpaid: owed.unclear && stated ? BigInt(stated.unpaid) * 100n : owed.unpaid,
            }
          : { ...booked, assessed };
      if (books.assessed > 0n && decisions.unasked.length)
        notices.push({
          code: 'VAT_DECISION_OUTSTANDING',
          message: `Rândul ${printedRow('R36_2', period)} cuprinde ${ron(books.assessed)} lei TVA stabilită prin decizie și neachitată (${inWords(decisions.unasked.map(decisionName))}). O sumă care nu este restantă (de exemplu, executarea deciziei este suspendată de instanță sau decizia este contestată și suma este garantată) nu se cuprinde (OPANAF nr. 174/2026, anexa nr. 2; Codul de procedură fiscală, art. 157 alin. (2)): în acest caz, răspundeți la întrebarea despre decizie și pregătiți din nou decontul.`,
          details: { question: decisionQuestion(decisions.unasked[0]!) },
        });
      // The return before the opening, filed outside: its balances are those the opening carried
      // in, so they are read as a person's statement of them and checked against the books'.
      const filedBefore =
        first && before && before.artifactId === null && before.balances
          ? {
              unpaid: before.balances.R41_2 ?? 0,
              negative: before.refundRequested ? 0 : (before.balances.R42_2 ?? 0),
            }
          : null;
      // Of the opening's debt, what is left: its VAT settled here again is no part of it.
      const beside = filedBefore ? await owedBesideOpening(tx, companyId, opened) : 0n;
      const leftOfOpening = books.opening + books.unitemized + beside;
      const heldOpening = least(opening.gross, positive(leftOfOpening));
      if (first && leftOfOpening < 0n) {
        // Paid beyond the opening's debt: the payments closed the doubled VAT as well. An opening
        // below the return filed then, which may have left that VAT out, is refused further on.
        const old = await vatBeforeOpening(tx, companyId, opened);
        if (old.length)
          notices.push({
            code: 'VAT_BEFORE_OPENING_PAID',
            message: `Plățile depășesc cu ${ron(-leftOfOpening)} lei TVA preluată la deschidere: au stins și TVA din ${inWords(old.map((item) => periodName(item.period)))}, înregistrată din nou aici:\n${beforeOpeningList(old)}\nDacă decontul depus atunci o cuprindea, compania a plătit mai mult decât datora. Verificați fișa pe plătitor și corectați TVA înregistrată de două ori.`,
          });
      }
      const heldUnpaid = wholeLei(filedBefore ? heldOpening : books.opening + books.unitemized);
      const previous = filedBefore ? undefined : before;
      const debts = filedBefore ? opening.gross - opening.owed : books.opening;
      const stands = !filedBefore || heldOpening === opening.gross;
      const given = filedBefore
        ? {
            ...filedBefore,
            unpaid: stands ? filedBefore.unpaid : Math.min(filedBefore.unpaid, heldUnpaid),
          }
        : options.previous;
      if (!previous && first && !before?.unstated) {
        const declared = filedBefore ?? options.previous;
        const nothing =
          filedBefore &&
          filedBefore.unpaid + filedBefore.negative === 0 &&
          opening.gross + opening.negative + opening.recoverable === 0n;
        const problem = nothing ? null : openingProblem(opening, debts, declared, period);
        // The balance is on the return of the period before: recorded as filed, it states it.
        const eve = vatPeriodOf(loaded, addDays(start as LocalDate, -1));
        const old = (await vatBeforeOpening(tx, companyId, opened)).filter((item) =>
          undeclared.some((row) => row.period === item.period),
        );
        if (problem && !declared?.unpaid && !declared?.negative)
          problems.push({
            ...problem,
            message: [
              `Nu se știe soldul decontului pentru ${periodName(old[0]?.period ?? eve)}: completați mai jos depunerea lui.`,
              problem.code === 'OPENING_VAT_UNITEMIZED'
                ? `La deschidere s-au preluat ${ron(opening.owed + opening.recoverable)} lei TVA, nedefalcați pe obligații și perioade, iar rândurile ${printedRow('R35_2', period)} și ${printedRow('R38_2', period)} pornesc de la soldul acelui decont. Altfel, defalcați soldul preluat (Preluarea obligațiilor fiscale).`
                : problem.message,
              ...(old.length
                ? [
                    'Registrele au și TVA de dinaintea preluării:',
                    beforeOpeningList(old),
                    beforeOpeningSteps(old, false),
                  ]
                : []),
            ].join('\n'),
            details: { question: filedReturnQuestion(old[0]?.period ?? eve) },
          });
        else if (problem) problems.push(problem);
        else if (declared) notices.push(...openingRounding(opening, debts, declared, period));
      }
      if (previous?.state === 'outside' && previous.balances) {
        const filed = previous.balances.R41_2 ?? 0;
        const held = Math.min(filed, wholeLei(books.unpaid));
        if (held < filed)
          notices.push({
            code: 'PREVIOUS_PAID',
            message: `Decontul pentru ${periodName(previous.period)}, depus în afara xFactura, are ${d300BalanceNames(previous.period).payable} ${filed} lei, din care registrele arată neachitați ${held} lei: atât cuprinde rândul ${printedRow('R35_2', period)}. Verificați că restul este plătit.`,
          });
      }
      if (
        previous &&
        owed?.byHand &&
        !owed.unclear &&
        (previous.balances?.R41_2 ?? 0) > 0 &&
        wholeLei(books.unpaid) === previous.balances!.R41_2
      )
        notices.push({
          code: 'PREVIOUS_BY_HAND',
          message: `TVA din ${periodName(previous.period)} este declarată, dar nu este regularizată în registre, iar perioada nu mai corespunde perioadei fiscale a companiei: aplicația nu o poate regulariza. Rândul ${printedRow('R35_2', period)} cuprinde ${wholeLei(books.unpaid)} lei: ${d300BalanceNames(previous.period).payable} din decontul ei, întreagă, pentru că registrele nu au nicio plată din ea. Verificați suma cu fișa pe plătitor.`,
        });
      // The filed figure above all the books hold is that return's rounding, not a debt of theirs.
      const givenUnpaid = given?.unpaid ?? 0;
      const roundedLei = previous
        ? books.opening + books.unitemized > 0n
          ? (previous.roundedUnpaid ?? 0)
          : 0
        : first && books.opening + books.unitemized > 0n
          ? Math.max(0, givenUnpaid - heldUnpaid)
          : 0;
      if (previous && roundedLei > 0 && books.unpaid > 0n)
        notices.push({
          code: 'PREVIOUS_ROUNDING',
          message: `Rândul ${printedRow('R35_2', period)} cuprinde ${leu(roundedLei)} peste TVA neachitată din registre: diferența de rotunjire din decontul de dinaintea preluării, care se datorează odată cu soldul preluat.`,
        });
      // A balance neither itemized nor in the previous return is asked about before any return:
      // its payment later would not say which of the two it pays.
      const outsideReturns =
        (filedBefore ? heldOpening : books.opening + books.unitemized) -
        opening.negative -
        opening.recoverable -
        BigInt(givenUnpaid) * 100n;
      if (
        first &&
        !previous &&
        given &&
        opening.owed > 0n &&
        outsideReturns > opening.rounding &&
        !problems.some(({ code }) => code.startsWith('PREVIOUS_'))
      )
        problems.push({
          code: 'OPENING_VAT_UNITEMIZED',
          message: `Decontul precedent are TVA de plată neachitată de ${givenUnpaid} lei, iar din TVA preluată la deschidere (${ron(books.opening + books.unitemized)} lei) rămân ${ron(outsideReturns)} lei care nu sunt în el și nu sunt defalcați pe obligații și perioade: la plată nu s-ar ști ce se stinge. Defalcați soldul (Preluarea obligațiilor fiscale).`,
        });
      // The first return's reading of the opening passes through every later one: once an
      // itemization changed what it took, those returns are replaced in order.
      if (previous?.openingVat && !openingAgrees(previous.openingVat, opening))
        problems.push({
          code: 'PREVIOUS_OUTDATED',
          message: isFiled(previous.state)
            ? `Decontul perioadei ${previous.period} este depus, iar soldurile de TVA preluate la deschidere au fost schimbate după pregătirea lui. Decontul acestei perioade pornește de la cel depus: stornați înregistrarea care le-a schimbat, apoi pregătiți-l din nou. ${filedVatReturnMessage([{ period: previous.period, state: previous.state }])}`
            : `Decontul perioadei ${previous.period} a fost pregătit înainte de corectarea soldurilor de TVA preluate la deschidere și nu mai corespunde registrelor. Pregătiți și autorizați întâi decontul care îl înlocuiește.`,
        });
      const unknown = (options.extinguishedOpening ?? []).filter(
        (id) => !closures.some((entry) => entry.id === id),
      );
      if (unknown.length)
        problems.push({
          code: 'EXTINGUISHED_UNKNOWN',
          message: `Notele indicate ca stingând TVA preluată la deschidere nu închid o astfel de datorie sau au fost stornate: ${unknown.join(', ')}.`,
        });
      // What the person said on an earlier return holds for the next ones, while the entry stands.
      const ended = closures.filter(({ id }) =>
        [...(options.extinguishedOpening ?? []), ...(previous?.extinguishedOpening ?? [])].includes(
          id,
        ),
      );
      const lost = closures.filter((entry) => !ended.includes(entry));
      if (lost.length)
        problems.push({
          code: 'OPENING_VAT_CLOSED',
          message: `TVA de plată preluată la deschidere a fost închisă fără plată sau compensare prin ${lost.map((entry) => `nota nr. ${entry.number} din ${entry.date} (${ron(BigInt(entry.bani))} lei)`).join(', ')}: rândul ${printedRow('R35_2', period)} ar pierde suma. Stornați nota și folosiți „Corectarea obligațiilor fiscale preluate”; dacă datoria chiar s-a stins (plătită de altcineva, de exemplu de un asociat, prin 4423 = 4551, anulată sau prescrisă), indicați nota la pregătirea decontului.`,
        });
      if (
        !previous &&
        !first &&
        (opening.itemized || opening.owed + opening.recoverable > 0n) &&
        !given &&
        !(await earlierReturn(tx, companyId, start))
      )
        problems.push({
          code: 'PREVIOUS_MISSING',
          message: `Pregătiți și autorizați întâi decontul perioadei precedente${reopened.some((of) => periodStart(of) < start) ? ' sau autorizați din nou decontul redeschis' : ''}: soldurile de TVA preluate la deschidere trec prin primul decont ținut aici.`,
        });
      if (!payerIn(loaded, start, end))
        problems.push({
          code: 'NOT_VAT_PAYER',
          message: 'Decontul D300 îl depun plătitorii de TVA.',
        });
      const covered = (date: string) =>
        late.some((range) => date >= range.from && date <= range.until);
      const registered = (date: string) =>
        profileAt(loaded, 'vat.status', date as LocalDate) === 'normal_vat';
      const unbooked = (await salesWithoutVat(tx, companyId, start, end)).filter(
        (sale) => registered(sale.date) && !covered(sale.date),
      );
      // A service this return lacks may be of an earlier period, whose filed D300 takes no more.
      for (const { registered: here, reversed, taxPoint, code, message } of await misbookedServices(
        tx,
        companyId,
        loaded.profile,
        end,
      ))
        if (reversed) notices.push({ code, message });
        else if (here || taxPoint >= start) problems.push({ code, message });
      if (unbooked.length)
        problems.push({
          code: 'D300_LATE_REGISTRATION',
          message: `Facturile ${unbooked.map((sale) => sale.number ?? sale.id).join(', ')} sunt emise fără TVA după data înregistrării: taxa datorată se înregistrează întâi (vat.lateRegistration) și se declară în primul decont după înregistrare (art. 310 alin. (6^3)).`,
        });
      if (!seller)
        problems.push({
          code: 'SELLER_DETAILS',
          message: 'Înregistrați datele de identificare ale companiei.',
        });

      const roundToLeu = await rounding(rules, tx, companyId, periodStart(period), problems);
      let placement: OssDeclarations['d300'] | null | undefined;
      const ossPlacement = async () => {
        if (placement !== undefined) return placement;
        try {
          placement = (await rules(tx, companyId)).param<OssDeclarations>(
            'ro.vat.oss.declarations',
            'reporting_period_start',
            periodStart(period),
          ).d300;
        } catch (error) {
          if (!(error instanceof RuleGapError)) throw error;
          problems.push({ code: 'RULE_GAP', message: error.message });
          placement = null;
        }
        return placement;
      };
      const totals = new Map<string, bigint>();
      const add = (element: string, bani: bigint) =>
        totals.set(element, (totals.get(element) ?? 0n) + bani);
      // The VAT deducted (rd. 31), by the row of rd. 30 it is deducted on.
      const deducted = new Map<string, bigint>();
      const carriedIn = new Map<string, CarriedIn>();
      // By entry, what its period's return should have owed more: VAT owed late is not offset by
      // what other entries deduct late (art. 301 alin. (2) gives those to this return).
      const owedLate = new Map<string, bigint>();
      const listed = (entry: TaxLedgerEntry, row: string, base: bigint, vat: bigint) => {
        const from = entry.attributes.regularizes!;
        const key = `${entry.entryId}|${from}|${entry.direction}|${row}`;
        const known = carriedIn.get(key) ?? {
          entryId: entry.entryId,
          period: from,
          direction: entry.direction,
          row,
          base: 0n,
          vat: 0n,
        };
        known.base += base;
        known.vat += vat;
        carriedIn.set(key, known);
      };
      for (const entry of loaded.taxLedger.get(`VAT|${period}`)?.entries ?? []) {
        // VAT on collection: the invoice's VAT is declared when collected or paid.
        if (entry.exigibility === null) continue;
        const regularization = regularizations.includes(entry.code);
        // Outside the normal regime's days, or in a range a late registration declares.
        if (!regularization && (!registered(entry.taxPoint) || covered(entry.taxPoint))) continue;
        if (inSpecialReturn(entry)) continue;
        const carries = entry.attributes.regularizes !== undefined;
        if (carries) {
          const due = entry.direction === 'output' ? entry.taxBani : -entry.deductibleBani;
          owedLate.set(entry.entryId, (owedLate.get(entry.entryId) ?? 0n) + due);
        }
        if (adjustments.includes(entry.code)) {
          add('R31_2', entry.deductibleBani);
          if (carries) listed(entry, '34', 0n, entry.deductibleBani);
          continue;
        }
        // VAT of a period already declared, or that corrects one: the regularization row the form
        // has for it (core ro/vat-regularization), else its ordinary row, which takes it too.
        const place = carries ? regularizationRow(entry) : null;
        if (place) {
          if (entry.direction === 'output') {
            if (place.base) add(place.base, entry.baseBani);
            if (place.vat) add(place.vat, entry.taxBani);
            listed(entry, place.row, entry.baseBani, entry.taxBani);
          } else if (place.vat === 'R30_2') {
            if (entry.deductibleBani !== 0n) {
              add('R30_1', entry.baseBani);
              add('R30_2', entry.deductibleBani);
              listed(entry, place.row, entry.baseBani, entry.deductibleBani);
            }
          } else {
            // Rd. 21 and 23 repeat rd. 6 and 8; the flat rate's compensation is on rd. 28, its
            // supply on rd. 29. What they deduct is in rd. 31.
            if (place.vat === 'R44_2') {
              add('R26_1', entry.baseBani);
              add('R44_2', entry.taxBani);
            }
            deducted.set(place.vat!, (deducted.get(place.vat!) ?? 0n) + entry.deductibleBani);
            listed(entry, place.row, entry.baseBani, entry.deductibleBani);
          }
          continue;
        }
        // Sales to consumers in other Member States (core ro/oss): below the threshold of art.
        // 278^1, with the place in Romania, on rd. 17 (R64), credit notes included; declared in
        // the Union scheme, where `ro.vat.oss.declarations` places them (none, or rd. 3).
        if (entry.direction === 'output' && entry.attributes.distance === 'origin') {
          add('R64_1', entry.baseBani);
          add('R64_2', entry.taxBani);
          continue;
        }
        if (entry.code === ossCode) {
          const placement = await ossPlacement();
          if (placement === 'R3') add('R3_1', entry.baseBani);
          if (placement === 'R3' && carries) listed(entry, '3', entry.baseBani, 0n);
          continue;
        }
        // Domestic VAT deducted after the period it became chargeable in, once the invoice was held
        // (art. 301 alin. (2)): rd. 24–25 take only what became chargeable in the period, so the
        // VAT deducted goes on rd. 33, outside rd. 31; nothing deducted, nothing to regularize.
        if (entry.direction === 'input' && entry.attributes.heldOn && /^S-/.test(entry.code)) {
          if (entry.deductibleBani !== 0n) {
            add('R30_1', entry.baseBani);
            add('R30_2', entry.deductibleBani);
          }
          continue;
        }
        const former = formerRateRow(
          entry,
          returnPeriod(period).year,
          entry.code === 'S-9' ? await adjustedSupply(tx, companyId, entry) : undefined,
        );
        if (former) {
          const vat = entry.direction === 'output' ? entry.taxBani : entry.deductibleBani;
          // Rd. 33 takes what is deducted, outside rd. 31; nothing deducted, nothing to regularize.
          if (entry.direction === 'output' || vat !== 0n) {
            add(`${former}_1`, entry.baseBani);
            add(`${former}_2`, vat);
          }
          continue;
        }
        const rows = rowsByCode[entry.direction][entry.code];
        if (rows === undefined) {
          problems.push({
            code: 'D300_CODE',
            message: `Operațiunile ${entry.direction === 'output' ? 'colectate' : 'deductibile'} cu codul ${entry.code} nu au încă un rând în decont.`,
          });
          continue;
        }
        for (const [base, vat] of rows ?? []) {
          if (base) add(base, entry.baseBani);
          if (vat) add(vat, entry.taxBani);
        }
        // A self-assessed purchase is listed once, by the VAT it collects.
        const [own] = rows ?? [];
        if (carries && own)
          listed(
            entry,
            printedRow(own[0] ?? own[1]!, period),
            entry.baseBani,
            entry.direction === 'output' ? entry.taxBani : entry.deductibleBani,
          );
        if (entry.direction === 'input' && !regularization) {
          const row = deductedRow(entry.code, rows);
          deducted.set(row, (deducted.get(row) ?? 0n) + entry.deductibleBani);
        }
      }
      // rd. 31, in bani of whole lei: each row's deduction rounded as the return rounds that row
      // (rd. 20 to 28, each on its own in rd. 30), so that rounding alone never takes rd. 31 above
      // rd. 30 (structure V_6, D300_DEDUCTED); an entry deducting more than its VAT still does.
      if (roundToLeu && [...deducted.values()].some((bani) => bani !== 0n))
        add(
          'R28_2',
          [...deducted.values()].reduce((sum, bani) => sum + roundToLeu(bani) * 100n, 0n),
        );
      // What this return declares late is confirmed by the person who prepares it, entry by entry.
      const regularized = await describedRegularizations(
        tx,
        companyId,
        [...carriedIn.values()],
        owedLate,
      );
      const confirmed = new Set(options.confirmedRegularizations ?? []);
      const unconfirmed = regularized.filter((item) => !confirmed.has(item.entryId));
      if (unconfirmed.length) {
        const owed = regularized.some((item) => item.late);
        problems.push({
          code: 'VAT_REGULARIZATIONS',
          message: `Decontul cuprinde TVA din perioade deja declarate: ${unconfirmed.map(regularizationText).join('; ')}. Verificați operațiunile și confirmați-le.${owed ? ' TVA datorată declarată cu întârziere atrage dobânzi și penalități de întârziere, de la scadența perioadei ei (Codul de procedură fiscală, art. 173, 174 și 176): le stabilește ANAF, xFactura nu le calculează.' : ''}`,
          details: {
            entries: [...new Set(unconfirmed.map((item) => item.entryId))],
            items: unconfirmed,
          },
        });
      }
      if (distance.problem) problems.push(distance.problem);
      if (distance.values) {
        add('total_precedent', distance.values.previous);
        add('total_curent', distance.values.current);
      }
      for (const [element, bani] of Object.entries(deferredRows(deferred, period, problems)))
        add(element, bani);
      // The pro-rata of art. 300: the provisional one of the period's year, and the definitive in
      // the return holding the year-end adjustment (alin. (8)); 100 as the printed form pre-fills
      // it for a company without one.
      const proRata = proRataOf(loaded, period, options.proRata);
      if (proRata.problem) problems.push(proRata.problem);
      if (problems.length || !seller || !roundToLeu)
        return { xml: '', inputs, problems, summary: null };

      const details = JSON.parse(seller.details) as Party;
      const [company] = await tx.select().from(companies).where(eq(companies.id, companyId));
      const address = details.address;
      const model: D300 = {
        period: returnPeriod(period),
        type: period.includes('Q') ? 'T' : 'L',
        company: {
          cui: company!.cui,
          name: details.name,
          address: [
            ...address.lines,
            address.city,
            address.subdivision
              ? (counties[address.subdivision] ?? address.subdivision)
              : undefined,
          ]
            .filter(Boolean)
            .join(', '),
          ...(options.phone ? { phone: options.phone } : {}),
          ...(options.email ? { email: options.email } : {}),
          bank: options.bank,
          account: options.account,
          caen: options.caen,
        },
        declarant: options.declarant,
        groupRepresentative: false,
        simplifiedDomestic: false,
        afterReserveCancellation: false,
        proRata: proRata.value,
        // The reverse-charged supplies of the period's entries that it declares.
        reverseCharge: reverseChargeFlags(
          (loaded.taxLedger.get(`VAT|${period}`)?.entries ?? []).filter(
            (entry) =>
              registered(entry.taxPoint) && !covered(entry.taxPoint) && !inSpecialReturn(entry),
          ),
        ),
        refundRequested: options.refundRequested ?? false,
        rows: {
          ...(Object.fromEntries(
            [...totals].map(([element, bani]) => [element, Number(roundToLeu(bani))]),
          ) as Partial<Record<D300InputElement, number>>),
          ...carried(
            previous,
            given && { unpaid: given.unpaid ?? 0, negative: given.negative ?? 0 },
            {
              ...books,
              ...(first ? {} : { opening: 0n }),
            },
            first ? opening.negative : 0n,
          ),
        },
      };
      // What a payment facility or insolvency leaves out of the balances carried above.
      const facility = await facilityBalances(
        tx,
        companyId,
        loaded,
        { id: period, start, end },
        model.rows,
      );
      Object.assign(model.rows, facility.rows);
      // The books must not offset what the return does not carry.
      if (Number(facility.stated?.negativeLeftOut ?? 0) > 0)
        for (const entry of await offsetsOf(tx, companyId, period))
          problems.push({
            code: 'VAT_OFFSET_NOT_CARRIED',
            message: `Nota nr. ${entry.number} din ${roDate(entry.date)} (regularizarea TVA pentru ${periodName(period)}) a compensat ${ron(entry.bani)} lei din TVA de recuperat din perioadele precedente, dar decontul pentru ${periodName(period)} nu preia acel sold la rd. 41. Stornați nota, înregistrați din nou regularizarea TVA fără să compensați soldul din perioadele precedente, apoi pregătiți decontul.`,
            details: { treatment: 'ledger.reverse', input: { entryId: entry.entryId } },
          });
      problems.push(...facility.problems);
      notices.push(...facility.notices);
      // A negative balance that may be refunded: the company's choice, a person's answer.
      const negative = calculateD300(model).amounts.R42_2 ?? 0n;
      if (negative > 5000n && options.refundRequested === undefined) {
        const found = await standing(tx, companyId, {
          kind: 'vat.refund',
          subject: { kind: 'vatPeriod', id: period },
          params: { balance: String(negative) },
        });
        const value = found.answered?.answer?.value;
        const choice = (
          (typeof value === 'string' ? JSON.parse(value) : value) as { choice?: string } | undefined
        )?.choice;
        if (choice) model.refundRequested = choice === 'refund';
        else
          problems.push({
            code: 'VAT_REFUND_CHOICE',
            message: `Soldul negativ de ${negative} lei se poate rambursa sau reporta (art. 303 alin. (7)): întrebați (questions.ask vat.refund, subiect vatPeriod ${period}, balance ${negative}) sau indicați refundRequested.`,
          });
      }
      // ANAF's validator takes it, although the structure's rule for rd. 31 reads against it.
      const input = calculateD300(model).amounts;
      if ((input.R27_2 ?? 0n) < 0n && (input.R28_2 ?? 0n) === 0n)
        notices.push({
          code: 'D300_DEDUCTED_NEGATIVE',
          message: `Totalul taxei deductibile (rd. ${printedRow('R27_2', period)}) este negativ, ${input.R27_2} lei, iar taxa dedusă (rd. ${printedRow('R28_2', period)}) este zero: notele de credit ale perioadei corectează achiziții pentru care TVA nu a fost dedusă. Verificați că nu s-a dedus nimic pentru ele.`,
        });
      for (const check of checkD300(model))
        if (check.severity === 'error') problems.push({ code: check.code, message: check.message });
      // The return beside the accounts, a figure `owedByReturns` has no part in.
      let balanceDifference: VatReturnSummary['balanceDifference'];
      const booksNow = await balanceOfBooks(facility.stated ?? {});
      const accounts = kept
        ? keptAhead(
            booksNow,
            unplaced!.doubts.reduce(
              (sum, { what, bani }) =>
                what === 'accessory' || what === 'special' ? sum : sum + bani,
              0n,
            ),
          )
        : booksNow;
      const closing = calculateD300(model).amounts;
      const closes = ((closing.R41_2 ?? 0n) - (closing.R42_2 ?? 0n)) * 100n;
      const difference = closes - accounts.total;
      // This return's own whole lei, and half a leu for the balances it carries.
      const apart = roundingOf(
        period,
        {
          rows: model.rows,
          balances: { R41_2: Number(closing.R41_2 ?? 0n), R42_2: Number(closing.R42_2 ?? 0n) },
        },
        accounts.own,
      );
      const slack = model.rows.R36_2 ? 100n : 50n;
      const allowed = {
        below: accounts.rounding.below + slack + (apart < 0n ? -apart : 0n),
        above: accounts.rounding.above + slack + (apart > 0n ? apart : 0n),
      };
      let balanceKept: VatReturnSummary['balanceKept'];
      let uncarried: VatReturnSummary['uncarried'];
      // Without a return in force for the period right before, this one has nothing to carry: it
      // can be read, not authorized.
      const eve = addDays(start as LocalDate, -1);
      const waiting = accounts.total - accounts.own - accounts.assessed;
      const missed = !before && profileAt(loaded, 'vat.status', eve) === 'normal_vat';
      const settled =
        missed &&
        !withinRounding(-waiting, allowed) &&
        withinRounding(difference + waiting, allowed);
      // Settled and paid, or covered by money paid ahead: nothing to carry, and still undeclared.
      const paidOff =
        missed &&
        !settled &&
        withinRounding(waiting, allowed) &&
        withinRounding(difference, allowed);
      // What no settlement closed is in none of the accounts' balances. The balance a person states
      // of the return before the first one here holds it; what the opening carried in does not.
      // Said of what is unpaid, never of what is undeclared.
      const balanceStated = missed && !first && given !== undefined;
      // Even without VAT: what it says may change, and this one starts from it.
      const beforeReopened = missed && reopened.includes(vatPeriodOf(loaded, eve));
      const atLeastLeu = (bani: bigint) => bani >= 100n || bani <= -100n;
      const waits = heldByNone(
        undeclared,
        filedOutside.filter((item) => item.compared && confirmedOutside(item) !== undefined),
      ).filter((item) =>
        settled || paidOff || balanceStated || item.dropped
          ? atLeastLeu(item.vat) || atLeastLeu(item.unsettled)
          : atLeastLeu(item.unsettled),
      );
      const hidden = waits.some((item) => atLeastLeu(item.unsettled)) && (first || !given);
      if (
        !problems.length &&
        ((settled && !first && !given) ||
          (paidOff && !first && waits.length > 0) ||
          (balanceStated && waits.length > 0) ||
          waits.some((item) => item.dropped) ||
          beforeReopened ||
          hidden)
      ) {
        const refused = (await standingReturns(tx, companyId, 'D300'))
          .filter((row) => row.state === 'rejected')
          .map((row) => row.period);
        const rejected = (of: string) =>
          refused.includes(of)
            ? { rejected: true as const }
            : reopened.includes(of)
              ? { reopened: true as const }
              : {};
        const missing = waits[0]?.period ?? vatPeriodOf(loaded, eve);
        const amount = ron(
          waits.reduce((sum, item) => sum + item.unsettled, 0n) +
            (settled && !given ? waiting : 0n),
        );
        const beforeOpening = (await vatBeforeOpening(tx, companyId, opened)).filter((item) =>
          waits.some((row) => row.period === item.period),
        );
        uncarried = {
          period: missing,
          amount,
          ...rejected(missing),
          ...(!waits.length || (settled && !given)
            ? {}
            : waits.some((item) => atLeastLeu(item.unsettled))
              ? waits.some((item) => item.unsettled !== item.vat)
                ? { unsettled: true as const }
                : {}
              : paidOff && !given
                ? { covered: true as const }
                : { undeclared: true as const }),
          ...(beforeOpening.length ? { beforeOpening } : {}),
          ...(waits.length > 1 || (waits[0] && ron(waits[0].vat) !== amount)
            ? {
                periods: waits.map((item) => ({
                  period: item.period,
                  amount: ron(item.vat),
                  ...rejected(item.period),
                })),
              }
            : {}),
        };
        notices.push(uncarriedNotice(uncarried));
      } else if (!problems.length && !withinRounding(difference, allowed)) {
        const figures = `Decontul se încheie cu ${balanceText(closes)}, iar din conturi rezultă ${balanceText(accounts.total)} (${vatBalanceText(accounts)}).`;
        const setOff = accounts.setOff.reduce((sum, { bani }) => sum + bani, 0n);
        const reasons = explained(
          difference,
          knownDifferences({
            books: accounts,
            outside: filedBefore ? [] : filedOutside,
            ahead: spare - setAgainst,
            previous,
            // What the person says is unpaid, less what the accounts show of it.
            stated:
              stated && owed?.unclear
                ? BigInt(stated.unpaid) * 100n -
                  (accounts.debts + accounts.unsettled - accounts.leftOut - accounts.ahead)
                : null,
            extinguished: ended.reduce((sum, entry) => sum + BigInt(entry.bani), 0n),
            uncarried:
              !previous && opening.recoverable > 0n
                ? opening.negative +
                  opening.recoverable -
                  BigInt(model.rows.R38_2 ?? 0) * 100n -
                  BigInt(facility.stated?.negativeLeftOut ?? 0) * 100n
                : 0n,
          }),
          allowed,
        );
        const confirmed =
          options.confirmedBalance?.difference === ron(difference)
            ? options.confirmedBalance.reason
            : undefined;
        if (setOff > 0n && withinRounding(difference + setOff, allowed))
          problems.push({
            code: 'VAT_OFFSET_EARLY',
            message: `${figures} ${accounts.setOff.length > 1 ? 'Notele' : 'Nota'} ${inWords(accounts.setOff.map((note) => `nr. ${note.number} din ${roDate(note.date)} (${ron(note.bani)} lei)`))} ${accounts.setOff.length > 1 ? 'au stins' : 'a stins'} o diferență stabilită prin decizie cu TVA de recuperat, înainte ca un decont să o cuprindă: rândul ${printedRow('R38_2', period)} ar reporta și suma deja compensată. Stornați ${accounts.setOff.length > 1 ? 'notele' : 'nota'}, pregătiți și depuneți decontul, care scade el diferența, apoi înregistrați din nou compensarea.`,
            details: { difference: ron(difference) },
          });
        else if (reasons || confirmed) {
          const reason = confirmed ?? reasons!.map(({ text }) => text).join('; ');
          // Confirmed beside an earlier one that is paid: that part shows later.
          const paidAhead = positive(accounts.paid - accounts.ahead - (spare - setAgainst));
          const lasting = confirmed
            ? difference + least(positive(lastingOf(previous)?.bani ?? 0n), paidAhead)
            : reasons!.reduce((sum, item) => sum + (item.lasting?.bani ?? 0n), 0n);
          balanceDifference = {
            difference: ron(difference),
            reason,
            ...(lasting !== 0n
              ? {
                  lasting: ron(lasting),
                  cause:
                    confirmed ??
                    reasons!
                      .flatMap((item) => (item.lasting ? [item.lasting.reason] : []))
                      .join('; '),
                }
              : {}),
          };
          notices.push({
            code: 'VAT_BALANCE_EXPLAINED',
            message: `${figures} Diferența de ${ron(difference < 0n ? -difference : difference)} lei ${confirmed ? 'este confirmată' : 'are o cauză cunoscută'}: ${reason}`,
          });
        } else {
          // VAT of before the opening that a return filed then may or may not have declared: only
          // the first return after the opening meets it.
          const end = vatPeriodEnd(period);
          const old =
            opened !== null && start <= opened && opened <= end
              ? differenceBeforeOpening(
                  await vatBeforeOpening(tx, companyId, opened),
                  await vatCorrectedByNote(tx, companyId, end),
                  (bani) => withinRounding(difference + bani, allowed),
                )
              : [];
          const open = accounts.toSettle.filter(
            (item) => vatPeriodStanding(loaded, item).standing === 'own',
          );
          problems.push({
            code: 'VAT_BALANCE_DIFFERS',
            message: `${figures} Diferența de ${ron(difference)} lei depășește rotunjirile. ${
              open.length
                ? `TVA din ${inWords(open.map((item) => periodName(item)))} este declarată, dar nu este regularizată în registre: înregistrați întâi regularizarea (${treatmentName('vat.settle')}) și pregătiți din nou decontul. `
                : ''
            }${
              old.length
                ? `Este egală cu TVA din ${inWords(old.map((item) => periodName(item.period)))}, de dinaintea preluării:\n${beforeOpeningList(old)}\n${beforeOpeningSteps(old, true)}`
                : 'Verificați plățile, deciziile și soldurile preluate ale TVA. Numai dacă decontul este corect, confirmați diferența și scrieți motivul.'
            }`,
            details: {
              ...(old[0] ? { question: filedReturnQuestion(old[0].period) } : {}),
              difference: ron(difference),
              declared: ron(closes),
              books: ron(accounts.total),
              parts: {
                own: ron(accounts.own),
                debts: ron(accounts.debts),
                assessed: ron(accounts.assessed),
                unsettled: ron(accounts.unsettled),
                leftOut: ron(accounts.leftOut),
                negative: ron(accounts.negative),
                ahead: ron(accounts.ahead),
              },
            },
          });
        }
      } else if (options.confirmedBalance && !problems.length)
        problems.push({
          code: 'BALANCE_AGREES',
          message: 'Decontul se potrivește cu conturile: nu este nicio diferență de confirmat.',
        });
      // A difference confirmed, then paid as declared: the money is ahead of the accounts' debts.
      const lasting = lastingOf(previous);
      if (
        !balanceDifference?.lasting &&
        lasting &&
        lasting.bani > 0n &&
        accounts.paid - accounts.ahead > 0n
      )
        balanceKept = {
          reason: lasting.reason,
          lasting: ron(least(lasting.bani, accounts.paid - accounts.ahead)),
        };
      return {
        xml: problems.length ? '' : writeD300(model),
        inputs,
        problems,
        summary: {
          period,
          type: model.type,
          // The header's pro-rata: the provisional, or the definitive of the year-end adjustment.
          proRata: model.proRata,
          rows: model.rows,
          // What the next return carries: the payable or negative balance, and the refund choice.
          balances: Object.fromEntries(
            (['R41_2', 'R42_2'] as const).map((element) => [
              element,
              Number(calculateD300(model).amounts[element] ?? 0n),
            ]),
          ),
          refundRequested: model.refundRequested,
          // The balances a person stated under a payment facility or insolvency, and why.
          ...(facility.stated ? { facility: facility.stated } : {}),
          // VAT a person said is declared separately, which the approver reads too.
          ...(offPeriod.periods.length ? { outside: offPeriod.periods } : {}),
          ...(differing.length
            ? {
                outsideDifferences: differing.map((item) => ({
                  period: item.period,
                  difference: String(item.compared!.difference),
                  reason: confirmedOutside(item)!,
                })),
              }
            : {}),
          ...(stated ? { statedUnpaid: stated } : {}),
          ...(kept ? { statedAhead: kept } : {}),
          ...(decisions.decisions.length
            ? {
                decisionsLeftOut: decisions.decisions.map(({ documentId, bani, paid, state }) => ({
                  documentId,
                  amount: ron(bani),
                  ground: state.ground,
                  from: state.from,
                  reason: state.reason,
                  ...(paid > 0n ? { paid: ron(paid) } : {}),
                })),
              }
            : {}),
          ...(uncarried ? { uncarried } : {}),
          ...(balanceDifference ? { balanceDifference } : {}),
          ...(balanceKept ? { balanceKept } : {}),
          ...(!balanceDifference && !uncarried && difference !== 0n
            ? { balanceRest: String(difference) }
            : {}),
          ...(roundedLei > 0 ? { roundedUnpaid: roundedLei } : {}),
          // The entries the person said ended a debt of the opening, for whoever authorizes.
          ...(regularized.length ? { regularizations: regularized } : {}),
          ...(notices.length ? { notices } : {}),
          ...(ended.length ? { extinguishedOpening: ended.map((entry) => entry.id) } : {}),
          // The opening's balances as the first return took them, repeated by each later one.
          ...(previous?.openingVat
            ? { openingVat: previous.openingVat }
            : first && (opening.itemized || opening.owed + opening.recoverable > 0n)
              ? { openingVat: declaredOpening(opening, model.rows.R38_2 ?? 0) }
              : {}),
        },
      };
    },
  };
}
