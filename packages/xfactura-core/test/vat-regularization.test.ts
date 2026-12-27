import { describe, expect, test } from 'bun:test';
import type { Effect, Loaded, TaxEntrySpec } from '../src/kernel';
import {
  formerRateRow,
  regularizationRow,
  regularizeVat,
  type FiledContent,
  type VatFilings,
} from '../src/ro/vat-regularization';
import { parseLocalDate } from '../src/time';

const day = parseLocalDate;
const facts = (...rows: [string, string, string][]) =>
  ({
    profile: rows.map(([axis, value, from]) => ({ axis, value, effectiveFrom: day(from) })),
    entries: new Map(),
  }) as unknown as Loaded;
const entry = (extra: Partial<TaxEntrySpec> = {}): TaxEntrySpec => ({
  key: 'vat',
  tax: 'VAT',
  code: 'S-21',
  direction: 'output',
  baseBani: 100000n,
  taxBani: 21000n,
  deductibleBani: 0n,
  ledgerBani: 21000n,
  taxPoint: day('2026-01-25'),
  exigibility: day('2026-01-25'),
  taxPeriod: '2026-01',
  attributes: {},
  ...extra,
});
const place = (
  item: TaxEntrySpec,
  filings: VatFilings,
  loaded = facts(),
  said: FiledContent = null,
) => {
  const placed = regularizeVat(
    { taxEntries: [item] } as unknown as Effect,
    loaded,
    filings,
    () => said,
  );
  const [found] = placed.effect.taxEntries;
  return { period: found!.taxPeriod, attributes: found!.attributes, stop: placed.stop };
};
const filed = (...periods: string[]): VatFilings =>
  new Map(periods.map((period) => [period, 'final' as const]));

describe('the return that carries VAT of a period already declared', () => {
  test('the first period after it not filed, monthly or quarterly', () => {
    expect(place(entry(), filed('2026-01'))).toMatchObject({
      period: '2026-02',
      attributes: { regularizes: '2026-01' },
    });
    expect(place(entry(), filed('2026-01', '2026-02', '2026-03')).period).toBe('2026-04');
    const quarterly = facts(['vat.period', 'quarterly', '2026-04-01']);
    expect(place(entry(), filed('2026-01', '2026-02', '2026-03'), quarterly).period).toBe(
      '2026-Q2',
    );
    const before = entry({ taxPeriod: '2025-Q4', exigibility: day('2025-12-10') });
    const monthly = facts(
      ['vat.period', 'quarterly', '2025-01-01'],
      ['vat.period', 'monthly', '2026-01-01'],
    );
    expect(place(before, filed('2025-Q4'), monthly).period).toBe('2026-01');
  });

  test('nothing moves while its period is not filed, nor VAT not chargeable, nor another tax', () => {
    for (const [item, filings] of [
      [entry(), filed('2025-12', '2026-02')],
      [entry({ exigibility: null }), filed('2026-01')],
      [entry({ tax: 'SPECIAL' }), filed('2026-01')],
    ] as const)
      expect(place(item, filings)).toEqual({
        period: '2026-01',
        attributes: {},
        stop: null,
      });
  });

  test('a return not answered yet, or whose content nobody said, stops it', () => {
    for (const reason of ['waiting', 'unknown'] as const) {
      expect(place(entry(), new Map([['2026-01', reason]])).stop).toEqual({
        reason,
        period: '2026-01',
      });
      expect(
        place(
          entry(),
          new Map([
            ['2026-01', 'final'],
            ['2026-02', reason],
          ]),
        ).stop,
      ).toEqual({ reason, period: '2026-02' });
    }
  });

  test('a period filed outside while the books are not complete: each operation says where it is', () => {
    const open: VatFilings = new Map([['2026-01', 'open']]);
    const content = (reversal: boolean) => ({ reason: 'content', period: '2026-01', reversal });
    expect(place(entry(), open).stop).toEqual(content(false) as never);
    expect(place(entry(), open, facts(), 'held')).toEqual({
      period: '2026-01',
      attributes: { filedReturn: 'held' },
      stop: null,
    });
    expect(place(entry(), open, facts(), 'left_out')).toEqual({
      period: '2026-02',
      attributes: { regularizes: '2026-01' },
      stop: null,
    });
    // A purchase that deducts nothing asks nothing.
    expect(place(entry({ direction: 'input' }), open)).toMatchObject({
      period: '2026-01',
      stop: null,
    });
    // It is no other period's destination.
    const passed: VatFilings = new Map([
      ['2026-01', 'final'],
      ['2026-02', 'open'],
    ]);
    expect(place(entry(), passed).period).toBe('2026-03');
  });

  test('a storno follows the entry it cancels, by what the return held of it', () => {
    const open: VatFilings = new Map([['2026-01', 'open']]);
    const storno = (attributes: Record<string, string> = {}, taxPeriod = '2026-02') =>
      entry({
        key: 'reversal:vat',
        taxPeriod,
        exigibility: day('2026-02-10'),
        attributes: { correctsTaxPeriod: '2026-01', ...attributes },
      });
    expect(place(storno(), open).stop).toEqual({
      reason: 'content',
      period: '2026-01',
      reversal: true,
    } as never);
    for (const period of ['2026-01', '2026-02']) {
      expect(place(storno({ filedReturn: 'held' }, period), open)).toMatchObject({
        period: '2026-02',
        attributes: { regularizes: '2026-01' },
      });
      expect(place(storno({}, period), open, facts(), 'left_out')).toMatchObject({
        period: '2026-01',
        attributes: { filedReturn: 'left_out' },
      });
    }
    // What was said last of the operation outranks what its entry kept.
    expect(place(storno({ filedReturn: 'held' }), open, facts(), 'left_out').period).toBe(
      '2026-01',
    );
  });

  test('no return follows for a company that left VAT', () => {
    const left = facts(
      ['vat.status', 'normal_vat', '2025-01-01'],
      ['vat.status', 'non_vat', '2026-02-01'],
    );
    expect(place(entry(), filed('2026-01'), left)).toMatchObject({
      period: '2026-01',
      stop: { reason: 'no_return', to: '2026-02' },
    });
  });

  test('a deduction by pro-rata does not cross the year', () => {
    const december = entry({
      direction: 'input',
      taxPeriod: '2026-12',
      exigibility: day('2026-12-10'),
      attributes: { prorata: '60' },
    });
    expect(place(december, filed('2026-12')).stop).toMatchObject({
      reason: 'prorata_year',
      to: '2027-01',
    });
    expect(place({ ...december, attributes: {} }, filed('2026-12')).period).toBe('2027-01');
  });

  test('a purchase held in a later, open period stays there: it regularizes nothing', () => {
    const held = entry({
      direction: 'input',
      taxPeriod: '2026-02',
      attributes: { heldOn: '2026-02-03' },
    });
    expect(place(held, filed('2026-01'))).toMatchObject({
      period: '2026-02',
      attributes: { heldOn: '2026-02-03' },
    });
    expect(place(held, filed('2026-01', '2026-02'))).toMatchObject({
      period: '2026-03',
      attributes: { heldOn: '2026-02-03', regularizes: '2026-02' },
    });
  });

  test('an entry that corrects a filed period is marked where it stands', () => {
    const correction = entry({
      key: 'reversal:vat',
      taxPeriod: '2026-02',
      exigibility: day('2026-02-10'),
      attributes: { correctsTaxPeriod: '2026-01' },
    });
    expect(place(correction, filed('2026-01'))).toMatchObject({
      period: '2026-02',
      attributes: { regularizes: '2026-01' },
    });
    expect(place(correction, filed('2025-12')).attributes.regularizes).toBeUndefined();
  });
});

describe('the regularization row of each operation (OPANAF 174/2026)', () => {
  test.each([
    ['output', 'S-21', '16', 'R16_1', 'R16_2'],
    ['output', 'TI-A-11', '16', 'R16_1', 'R16_2'],
    ['output', 'MS-311-21', '16', 'R16_1', 'R16_2'],
    ['output', 'EX-IC', '2', 'R2_1', null],
    ['output', 'EXP-EU-SERV', '4', 'R4_1', null],
    ['output', 'AIC-21', '6', 'R6_1', 'R6_2'],
    ['output', 'RC-EU-SERV', '8', 'R8_1', 'R8_2'],
    ['input', 'S-11', '33', 'R30_1', 'R30_2'],
    ['input', 'IMP-21', '33', 'R30_1', 'R30_2'],
    ['input', 'TI-A-21', '33', 'R30_1', 'R30_2'],
    ['input', 'AIC-21', '21', null, 'R6_2'],
    ['input', 'RC-EU-SERV', '23', null, 'R8_2'],
    ['input', 'FR-315', '28', null, 'R44_2'],
  ] as const)('%s %s on rd. %s', (direction, code, row, base, vat) => {
    expect(regularizationRow({ direction, code, attributes: {} })).toEqual({ row, base, vat });
  });

  test('a distance sale taxed here on rd. 18; the rest stay on their ordinary rows', () => {
    expect(
      regularizationRow({ direction: 'output', code: 'S-21', attributes: { distance: 'origin' } })
        ?.row,
    ).toBe('18');
    for (const code of ['TI-L', 'EX-292', 'EX-294', 'EX-EXPORT', 'RC-NONEU-SERV', 'IMP-DEF-21'])
      expect(regularizationRow({ direction: 'output', code, attributes: {} })).toBeNull();
    for (const code of ['O', 'EX-IN', 'ADJ-300', 'ADJ-304', 'ADJ-305', 'IMP-DEF-21'])
      expect(regularizationRow({ direction: 'input', code, attributes: {} })).toBeNull();
  });
});

test('VAT at a former rate: rd. 16 and 33 in 2026, rd. 11 for the homes of Legea nr. 141/2025', () => {
  const row = (code: string, year: number, extra: Partial<TaxEntrySpec> = {}) =>
    formerRateRow(entry({ code, taxPoint: day('2025-07-10'), ...extra }), year);
  for (const code of ['S-19', 'S-9', 'S-5', 'S-20', 'S-24', 'TI-A-19', 'MS-311-19']) {
    expect(row(code, 2026)).toBe('R16');
    expect(row(code, 2025)).toBeNull();
  }
  for (const code of ['S-19', 'S-9', 'S-5', 'IMP-19'])
    expect(row(code, 2026, { direction: 'input' })).toBe('R30');
  for (const code of ['S-21', 'S-11', 'AIC-19', 'EX-IC']) expect(row(code, 2026)).toBeNull();
  // From 1 August 2025 only art. III keeps 9%, and an adjustment follows the supply it corrects.
  expect(row('S-9', 2026, { taxPoint: day('2026-03-10') })).toBe('R11');
  expect(row('S-9', 2025, { taxPoint: day('2025-08-01') })).toBe('R11');
  expect(
    row('S-9', 2026, {
      taxPoint: day('2026-03-10'),
      attributes: { correctsTaxPeriod: '2025-07' },
    }),
  ).toBe('R16');
  const note = entry({ code: 'S-9', taxPoint: day('2026-03-10') });
  expect(formerRateRow(note, 2026, '2025-07-10')).toBe('R16');
  expect(formerRateRow(note, 2026, '2025-09-10')).toBe('R11');
});
