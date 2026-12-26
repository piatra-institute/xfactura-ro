import { and, asc, desc, eq, isNotNull, isNull, like, lte, notLike, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Party } from 'xfactura-core/einvoice';
import { profileAt, vatPeriodOf, type ReadSetEntry } from 'xfactura-core/kernel';
import { divRound } from 'xfactura-core/money';
import {
  calculateD300,
  checkD300,
  d300Namespace,
  writeD300,
  type D300,
  type D300InputElement,
} from 'xfactura-core/ro/declarations/d300';
import { counties } from 'xfactura-core/ro/geo';
import { regimeCodes } from 'xfactura-core/ro/treatments/vat-registration';
import { isReversalTaxEntry, standingTaxEntries } from 'xfactura-core/ro/treatments/ledger';
import { adjustmentCodes, exemptCodes, provisionalProrata } from 'xfactura-core/ro/exempt';
import { vatPeriodEnd } from 'xfactura-core/ro/treatments/vat-settlement';
import { RuleGapError, type RuleContext } from 'xfactura-core/rules';
import type { LocalDate } from 'xfactura-core/time';
import type { Transaction } from '../db/database';
import {
  artifactEvents,
  artifacts,
  companies,
  documents,
  entries,
  parties,
  partyVersions,
  taxEntries,
} from '../db/schema';
import { loadState } from '../kernel/state';
import { returnFormats, type ReturnFormats } from 'xfactura-core/ro/declarations/formats';
import { verifiedFormat, type DeclarationKind, type DeclarationProblem } from './declarations';
import { standing } from './questions';
import { reverseChargeFlags } from './receipts';
import { schemeCodes } from 'xfactura-core/ro/schemes';
import { ossCode, type OssDeclarations } from 'xfactura-core/ro/oss';
import { distanceInformation } from './d398';
import { outsideProblem, vatOutsideReturns } from './vat-held';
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
        unpaid: z.number().int().min(0).default(0),
        negative: z.number().int().min(0).default(0),
      })
      .strict()
      .optional(),
  })
  .strict();

/**
 * Where the books' tax entries go on the return, as the base and VAT elements of each row:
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

/** The previous period's return in the engine: the latest one not superseded, once authorized. */
async function previousReturn(tx: Transaction, companyId: string, period: string) {
  const quarter = /^(\d{4})-Q([1-4])$/.exec(period);
  const year = Number(period.slice(0, 4));
  const before = quarter
    ? Number(quarter[2]) === 1
      ? `${year - 1}-Q4`
      : `${year}-Q${Number(quarter[2]) - 1}`
    : Number(period.slice(5, 7)) === 1
      ? `${year - 1}-12`
      : `${year}-${String(Number(period.slice(5, 7)) - 1).padStart(2, '0')}`;
  const rows = await tx
    .select()
    .from(artifacts)
    .where(
      and(
        eq(artifacts.companyId, companyId),
        eq(artifacts.kind, 'D300'),
        eq(artifacts.period, before),
      ),
    )
    .orderBy(desc(artifacts.createdAt));
  for (const row of rows) {
    const steps = await tx
      .select()
      .from(artifactEvents)
      .where(and(eq(artifactEvents.companyId, companyId), eq(artifactEvents.artifactId, row.id)))
      .orderBy(asc(artifactEvents.seq));
    const states = steps.map((step) => step.state);
    if (states.includes('superseded') || !states.includes('authorized')) continue;
    const summary = JSON.parse(steps[0]!.detail ?? '{}') as {
      balances?: { R41_2?: number; R42_2?: number };
      refundRequested?: boolean;
    };
    return { period: before, artifactId: row.id, ...summary };
  }
  return undefined;
}

/**
 * The previous return's balances as this one carries them: the payable it showed, which the
 * company states as still unpaid only through `previous` (payments are not yet matched to
 * returns), and its negative balance unless a refund was requested.
 */
function carried(
  previous: Awaited<ReturnType<typeof previousReturn>>,
  given: { unpaid: number; negative: number } | undefined,
  books: { unpaid: bigint; assessed: bigint },
): Partial<Record<D300InputElement, number>> {
  const negative = previous
    ? previous.refundRequested
      ? 0
      : (previous.balances?.R42_2 ?? 0)
    : (given?.negative ?? 0);
  // With the previous return in the engine, what is still unpaid of its payable comes from the
  // payments the books matched to it (tax.pay), never more than it declared (rd. 45).
  const fromBooks = Number(divRound(books.unpaid, 100n, 'halfAwayFromZero'));
  const unpaid = previous
    ? Math.min(fromBooks, previous.balances?.R41_2 ?? 0)
    : (given?.unpaid ?? 0);
  // VAT differences established by a decision communicated and not paid (rd. 39).
  const assessed = Number(divRound(books.assessed, 100n, 'halfAwayFromZero'));
  return {
    ...(unpaid > 0 ? { R35_2: unpaid } : {}),
    ...(assessed > 0 ? { R36_2: assessed } : {}),
    ...(negative ? { R38_2: negative } : {}),
  };
}

/** What the books still owe of VAT on the day the return is prepared: the payable of earlier
 * periods' settlements, and the differences decisions established (tagged by tax.decision). */
function unpaidVat(loaded: Awaited<ReturnType<typeof inputsOf>>['loaded'], period: string) {
  let unpaid = 0n;
  let assessed = 0n;
  for (const item of loaded.openItems.values()) {
    if (item.kind !== 'tax.payable' || item.balanceBani >= 0n) continue;
    const owed = -item.balanceBani;
    if (item.origin?.tag?.startsWith('taxaccount:vat:') && item.origin.tag.endsWith(':assessment'))
      assessed += owed;
    else if (
      item.origin?.treatmentId === 'vat.settle' &&
      item.origin.subject.split(':')[1] !== period
    )
      unpaid += owed;
  }
  return { unpaid, assessed };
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

async function inputsOf(tx: Transaction, companyId: string, period: string) {
  const { loaded, readSet } = await loadState(tx, companyId, {
    taxPeriods: [{ tax: 'VAT', period }],
    profile: true,
    // The VAT payable of earlier periods and of decisions: what is paid of it (rd. 38–39).
    openItems: [{ accounts: ['4423'], kind: 'tax.payable', origins: true }],
  });
  const seller = await sellerDetails(tx, companyId);
  const previous = await previousReturn(tx, companyId, period);
  const deferred = await deferredVat(tx, companyId, period);
  const late = await lateCoverage(tx, companyId);
  // Distance sales and TBE services to EU consumers (core ro/oss): the information section.
  const distance = await distanceInformation(tx, companyId, vatPeriodEnd(period));
  const outside = await vatOutsideReturns(tx, companyId, loaded, vatPeriodEnd(period));
  const inputs: ReadSetEntry[] = [
    ...readSet,
    deferred.read,
    late.read,
    distance.read,
    ...outside.reads,
    ...(seller ? [{ kind: 'party' as const, id: seller.partyId, version: seller.hash }] : []),
    // The return whose balances this one carries: replacing it makes this one stale.
    ...(previous
      ? [{ kind: 'artifact' as const, id: previous.period, version: previous.artifactId }]
      : []),
  ];
  return {
    loaded,
    seller,
    inputs,
    deferred: deferred.entries,
    late: late.ranges,
    distance,
    outside,
  };
}

/** The return's pro-rata header (art. 300; OPANAF nr. 174/2026, "Pro rata de deducere"). */
function proRataOf(
  loaded: Awaited<ReturnType<typeof inputsOf>>['loaded'],
  period: string,
  given: string,
): { value: string; problem?: DeclarationProblem } {
  // The period's year-end adjustment that stands: a storno withdraws its definitive pro-rata.
  const adjustment = standingTaxEntries(loaded.taxLedger.get(`VAT|${period}`)?.entries ?? [])
    .filter((entry) => entry.code === adjustmentCodes.prorata && entry.attributes.definitive)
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
    inputs: async (tx, companyId, period) => (await inputsOf(tx, companyId, period)).inputs,
    async prepare(tx, companyId, period, raw) {
      const options = d300Options.parse(raw);
      const problems: DeclarationProblem[] = [];
      const { loaded, seller, inputs, deferred, late, distance, outside } = await inputsOf(
        tx,
        companyId,
        period,
      );
      const previous = await previousReturn(tx, companyId, period);
      if (previous && options.previous)
        problems.push({
          code: 'PREVIOUS_KNOWN',
          message: `Decontul perioadei ${previous.period} este în registre; soldurile lui nu se introduc manual.`,
        });
      const end = vatPeriodEnd(period);
      if (vatPeriodOf(loaded, end) !== period)
        problems.push({
          code: 'VAT_PERIOD',
          message: `Perioada fiscală a companiei pentru ${end} este ${vatPeriodOf(loaded, end)}, nu ${period}.`,
        });
      // VAT in periods that are not the company's own is in no return: a person answers for it.
      const left = await outsideProblem(tx, companyId, outside.outside);
      if (left) problems.push(left);
      // A registration or a cancellation during the period: the return covers the days of the
      // normal regime, the first one from the registration, the last one up to the cancellation
      // (art. 310 alin. (7), art. 316 alin. (13)).
      const start = periodStart(period);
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
      for (const entry of loaded.taxLedger.get(`VAT|${period}`)?.entries ?? []) {
        // VAT on collection: the invoice's VAT is declared when collected or paid.
        if (entry.exigibility === null) continue;
        const regularization = regularizations.includes(entry.code);
        // Outside the normal regime's days, or in a range a late registration declares.
        if (!regularization && (!registered(entry.taxPoint) || covered(entry.taxPoint))) continue;
        if (adjustments.includes(entry.code)) {
          add('R31_2', entry.deductibleBani);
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
            (entry) => registered(entry.taxPoint) && !covered(entry.taxPoint),
          ),
        ),
        refundRequested: options.refundRequested ?? false,
        rows: {
          ...(Object.fromEntries(
            [...totals].map(([element, bani]) => [element, Number(roundToLeu(bani))]),
          ) as Partial<Record<D300InputElement, number>>),
          ...carried(previous, options.previous, unpaidVat(loaded, period)),
        },
      };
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
      for (const check of checkD300(model))
        if (check.severity === 'error') problems.push({ code: check.code, message: check.message });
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
          // VAT a person said is declared separately, which the approver reads too.
          ...(outside.periods.length ? { outside: outside.periods } : {}),
        },
      };
    },
  };
}
