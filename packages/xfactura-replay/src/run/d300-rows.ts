import { calculateD300, d300Rows, type D300 } from 'xfactura-core/ro/declarations/d300';
import { adjustmentCodes, exemptCodes } from 'xfactura-core/ro/exempt';
import { ossCode } from 'xfactura-core/ro/oss';
import { schemeCodes } from 'xfactura-core/ro/schemes';
import { tradeCodes } from 'xfactura-core/ro/trade';
import { regimeCodes } from 'xfactura-core/ro/treatments/vat-registration';

/** A row pair the engine adds an entry to: its base element and its VAT element. */
type RowPair = readonly [base: string | null, vat: string | null];

/**
 * The rows the engine's D300 adds an exigible entry's base and VAT to, by direction and code: the
 * replay's reading of `rowsByCode` in xfactura-api's engine/modules/d300.ts, which the engine
 * does not export. `null` for an input code whose VAT the engine takes from the output entry of
 * the same code (self-assessed: reverse charge, intra-community acquisitions, imports without
 * VAT paid at customs), `undefined` for a code it has no row for. Used only to say which entries
 * stand behind a row or a refusal; each use checks it against the engine's own return.
 */
const rows: Record<'output' | 'input', Record<string, readonly RowPair[] | null>> = {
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
    [exemptCodes.intraCommunity]: [['R1_1', null]],
    [exemptCodes.withDeduction]: [['R14_1', null]],
    [exemptCodes.export]: [['R14_1', null]],
    [exemptCodes.noDeduction]: [['R15_1', null]],
    [schemeCodes.travel('21')]: [['R9_1', 'R9_2']],
    [schemeCodes.goods('21')]: [['R9_1', 'R9_2']],
    [schemeCodes.travelSale]: [],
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
    [exemptCodes.purchase]: [['R26_1', null]],
    O: [['R26_1', null]],
    [adjustmentCodes.prorata]: [],
    [adjustmentCodes.stock]: [],
    [schemeCodes.travelPurchase]: [['R26_1', null]],
    [schemeCodes.goodsPurchase]: [['R26_1', null]],
    [schemeCodes.flatRate]: [
      ['R26_1', null],
      [null, 'R43_2'],
    ],
  },
};
for (const rate of ['21', '11', '19']) {
  rows.output[tradeCodes.acquisition(rate)] = [
    ['R5_1', 'R5_2'],
    ['R5_1_1', 'R5_1_2'],
  ];
  rows.output[tradeCodes.importDeferred(rate)] = [['R7_1', 'R7_2']];
  rows.input[tradeCodes.acquisition(rate)] = null;
  rows.input[tradeCodes.importDeferred(rate)] = null;
  rows.input[tradeCodes.importPaid(rate)] = rows.input[`S-${rate}`]!;
}

/** The elements some code's entries go to. */
export const engineElements: ReadonlySet<string> = new Set(
  [...Object.values(rows.output), ...Object.values(rows.input)].flatMap((pairs) =>
    (pairs ?? []).flatMap((pair) => pair.filter((element) => element !== null)),
  ),
);

/** Input codes declared on rd. 34 (R31_2) and the regularizations, both outside R28. */
const regularizations = new Set<string>([
  regimeCodes.late,
  regimeCodes.capitalGoods,
  adjustmentCodes.prorata,
  adjustmentCodes.stock,
]);

/** The engine's rows for an entry's code; see `rows`. */
export function engineRows(
  direction: 'output' | 'input',
  code: string,
): readonly RowPair[] | null | undefined {
  if (code === ossCode) return [];
  return Object.hasOwn(rows[direction], code) ? rows[direction][code] : undefined;
}

/**
 * The VAT rate of a deduction row, from the input codes the engine adds to it (`S-<rate>`, and
 * `IMP-<rate>` for an import whose VAT was paid at customs, as `importBase` reads it): 21 for
 * R22_1 and R22_2. Null for an element no such code reaches, or one two rates reach.
 */
export function rowRate(element: string): bigint | null {
  const rates = new Set<string>();
  for (const [code, pairs] of Object.entries(rows.input)) {
    const rate = /^(?:S|IMP)-(\d+)$/.exec(code)?.[1];
    if (rate && (pairs ?? []).some((pair) => pair.includes(element))) rates.add(rate);
  }
  return rates.size === 1 ? BigInt([...rates][0]!) : null;
}

/** Whether the engine leaves an input entry's deductible amount out of R28. */
export const outsideDeduction = (code: string) => regularizations.has(code);

/** A return's period as core's model states it, from the engine's period. */
export function modelPeriod(period: string): D300['period'] {
  const quarter = /^(\d{4})-Q([1-4])$/.exec(period);
  if (quarter) return { year: Number(quarter[1]), month: Number(quarter[2]) * 3 };
  return { year: Number(period.slice(0, 4)), month: Number(period.slice(5, 7)) };
}

/** The elements of the return a person or the engine fills in: every row core does not compute. */
export const d300InputElements: ReadonlySet<string> = new Set(
  d300Rows.filter((row) => !row.computed).map((row) => row.element),
);
/** The elements core computes from the others. */
export const d300ComputedElements: ReadonlySet<string> = new Set(
  d300Rows.filter((row) => row.computed).map((row) => row.element),
);

/**
 * Core's calculation of a return from its input rows: each computed element and the control sum
 * (totalPlata_A); null when core refuses a row for the period.
 */
export function calculated(
  period: string,
  type: string,
  inputs: Readonly<Record<string, number>>,
): { amounts: Partial<Record<string, bigint>>; controlSum: bigint } | null {
  try {
    const calculation = calculateD300({
      period: modelPeriod(period),
      type,
      rows: inputs,
    } as unknown as D300);
    return { amounts: calculation.amounts, controlSum: calculation.controlSum };
  } catch {
    return null;
  }
}

/** The input elements whose VAT core adds into R27_2, the total deductible VAT, for a period. */
export function deductibleTotalParts(period: string): ReadonlySet<string> {
  const parts = new Set<string>();
  for (const element of d300InputElements) {
    if (!element.endsWith('_2')) continue;
    const one = calculated(period, 'L', { [element]: 1 });
    if (one?.amounts.R27_2 === 1n) parts.add(element);
  }
  return parts;
}
