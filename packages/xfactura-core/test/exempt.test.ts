import { describe, expect, test } from 'bun:test';
import type { Loaded } from '../src/kernel';
import { parseMoney } from '../src/money';
import type { LocalDate } from '../src/time';
import {
  agent,
  assetVatOf,
  definitiveProrata,
  exemptionBases,
  exemptionBasisIds,
  exemptVersions,
  initialShare,
  prorataAdjustments,
  prorataCapitalGoodAdjustment,
  prorataFact,
  prorataShare,
  provisionalProrata,
  reasonAgrees,
  remainingAdjustment,
  shareOf,
  advanceVat,
  stockVat,
  transitionalOf,
  unusedServiceVat,
  useAdjustment,
  yearAdjustment,
  type CapitalGoodBasis,
} from '../src/ro/exempt';
import { questionKindIds } from '../src/questions/kinds';
import { d406ExemptCodes, d406VatTaxCode } from '../src/ro/saft/tax-codes';
import { vatTaxCodes } from '../src/ro/saft/data/tax';
import { citationProblems } from '../src/ro/sources';
import { roRegister } from '../src/ro/register';
import { emptyLoaded } from '../src/ro/reviews/specs/world';
import { invoiceKinds } from '../src/ro/treatments/invoices';
import { prorataAdjustment, prorataInput, prorataYear } from '../src/ro/treatments/prorata';
import { RuleContext } from '../src/rules';

// Amounts from the examples of the methodological norms (title VII pct. 79 alin. (15)–(16)) and
// synthetic ones computed by hand.
const rule = { movable: 5, immovable: 20, row: 'R31_2' as const, expense: '635', income: '7588' };
const building = (vat: string, deducted: string, acquiredOn: string): CapitalGoodBasis => ({
  assetId: 'a',
  number: 'MF-1',
  name: 'Clădire',
  immovable: true,
  acquiredOn: acquiredOn as LocalDate,
  vatBani: BigInt(vat) * 100n,
  deductedBani: BigInt(deducted) * 100n,
});

describe('the definitive pro-rata (art. 300 alin. (6)–(8))', () => {
  test('rounds the ratio up to the next whole percent, keeping a whole one', () => {
    const at = (withDeduction: bigint, withoutDeduction: bigint) =>
      definitiveProrata({ withDeduction, withoutDeduction, subsidies: 0n, excluded: 0n });
    expect(at(60_000_000n, 40_000_000n)).toMatchObject({ percent: 60, exact: '60.0000' });
    // 60,1%: 61%.
    expect(at(60_100_000n, 39_900_000n)).toMatchObject({ percent: 61, exact: '60.1000' });
    // 0,01% is still rounded up to 1%.
    expect(at(1n, 9_999n)?.percent).toBe(1);
    expect(at(0n, 1_000n)?.percent).toBe(0);
    expect(at(0n, 0n)).toBeNull();
    // Budget sums of alin. (6) lit. b) are in the denominator only.
    expect(
      definitiveProrata({
        withDeduction: 50_000n,
        withoutDeduction: 25_000n,
        subsidies: 25_000n,
        excluded: 0n,
      })?.percent,
    ).toBe(50);
  });

  test("adjusts the year's VAT of mixed purchases to it, per code", () => {
    // 10.500 lei of VAT, 50% deducted provisionally: 60% definitive deducts 6.300, 1.050 more.
    expect(
      prorataAdjustments([{ code: 'S-21', vatBani: 1_050_000n, deductedBani: 525_000n }], 60),
    ).toMatchObject([{ code: 'S-21', definitiveBani: 630_000n, bani: 105_000n }]);
    expect(prorataShare(1_001n, 50)).toBe(501n);
  });

  test('a capital good deducted under it, in the later years (alin. (15); pct. 79 alin. (16))', () => {
    // 40.000 lei VAT, 30% definitive in its first year (12.000 deducted); 2017 at 50%: 1.600 more.
    const good = {
      assetId: 'u',
      number: 'U-1',
      vatBani: 4_000_000n,
      deductedBani: 1_200_000n,
      years: 5,
    };
    expect(prorataCapitalGoodAdjustment(good, 50).bani).toBe(160_000n);
    // 2018 at 20%: 800 lei less.
    expect(prorataCapitalGoodAdjustment(good, 20).bani).toBe(-80_000n);
  });

  test('the provisional pro-rata is the year’s fact; an earlier year’s does not carry', () => {
    const facts = [{ axis: 'vat.prorata', value: '62', effectiveFrom: '2025-01-01' as LocalDate }];
    expect(provisionalProrata(facts, '2025-06-30' as LocalDate)).toMatchObject({
      found: true,
      fact: { kind: 'percent', percent: 62 },
    });
    expect(provisionalProrata(facts, '2026-06-30' as LocalDate)).toMatchObject({
      found: false,
      reason: 'earlier_year',
    });
    expect(prorataFact('special')).toEqual({ kind: 'special' });
    expect(prorataFact('101')).toBeNull();
  });
});

describe('capital goods in the general case (art. 305; norme pct. 79)', () => {
  test('a change of use adjusts the year’s twentieth at the new share (exemplele 4–5)', () => {
    // 6.000.000 lei deducted in full; 40% leased exempt: 120.000 lei in favour of the state.
    const deducted = building('6000000', '6000000', '2009-03-10');
    expect(yearAdjustment(deducted, 20, shareOf('60')!)).toBe(-12_000_000n);
    // 3.000.000 lei not deducted; 40% moved to taxable use: 60.000 lei in favour of the company.
    const exempt = building('3000000', '0', '2010-03-10');
    expect(useAdjustment(exempt, 2017, shareOf('40')!, 0n, rule).bani).toBe(6_000_000n);
    // An adjustment already made in the year counts: the year is adjusted once.
    expect(useAdjustment(exempt, 2017, shareOf('40')!, 6_000_000n, rule).bani).toBe(0n);
    expect(useAdjustment(exempt, 2031, shareOf('40')!, 0n, rule).years).toBe(0);
  });

  test('an exempt supply adjusts the period left at once (exemplul 1)', () => {
    // 5.000.000 lei deducted, bought in 2010, supplied exempt in 2016: 14 twentieths.
    const good = building('5000000', '5000000', '2010-08-10');
    expect(remainingAdjustment(good, 2016, 0, 0n, rule)).toMatchObject({
      years: 14,
      bani: -350_000_000n,
    });
    // A taxable supply after no deduction: at most the VAT collected.
    const limited = building('100000', '0', '2024-02-01');
    expect(remainingAdjustment(limited, 2026, 10_000, 0n, rule, 1_000_000n).bani).toBe(1_000_000n);
  });

  test('the initial share, the assets bought before 2016 (art. 306)', () => {
    expect(initialShare({ vatBani: 1_000n, deductedBani: 500n })).toBe(5_000);
    const movable = { ...building('1000', '1000', '2014-05-01'), immovable: false };
    expect(
      transitionalOf(movable, { value: 100n, depreciated: 100n, fiscalLifeMonths: 36 }, 2026, rule),
    ).toEqual({ kind: 'expired' });
    expect(
      transitionalOf(movable, { value: 100n, depreciated: 40n, fiscalLifeMonths: 36 }, 2026, rule),
    ).toEqual({ kind: 'ART306' });
    expect(
      transitionalOf(movable, { value: 100n, depreciated: 40n, fiscalLifeMonths: 96 }, 2026, rule),
    ).toEqual({ kind: 'expired' });
    expect(
      transitionalOf(
        building('1', '1', '2005-01-01'),
        { value: 1n, depreciated: 0n, fiscalLifeMonths: 600 },
        2026,
        rule,
      ),
    ).toEqual({ kind: 'ART332' });
    expect(
      transitionalOf(
        building('1', '1', '2010-01-01'),
        { value: 1n, depreciated: 0n, fiscalLifeMonths: 600 },
        2026,
        rule,
      ),
    ).toEqual({ kind: 'art305' });
  });

  test('stock at its acquisition rate, a service not used by its value left (art. 304)', () => {
    expect(stockVat({ account: '371', valueBani: 1_000_000n, rate: '21' })).toBe(210_000n);
    expect(stockVat({ account: '371', valueBani: 1_000_000n, rate: '0' })).toBe(0n);
    // Outside VAT the stock stands at what was paid, 10.000 + 2.100 lei: 2.100, not 2.541.
    const paid = { account: '371', valueBani: 1_210_000n, rate: '21', vatIncluded: true };
    expect(stockVat(paid)).toBe(210_000n);
    expect(stockVat({ ...paid, rate: '0' })).toBe(0n);
    // An advance of 10.000 + 2.100 lei held at its base: open whole, by half, and held gross.
    expect(advanceVat(210_000n, 1_000_000n, 1_000_000n)).toBe(210_000n);
    expect(advanceVat(210_000n, 1_000_000n, 500_000n)).toBe(105_000n);
    expect(advanceVat(0n, 1_210_000n, 1_210_000n)).toBe(0n);
    expect(unusedServiceVat(210_000n, { value: 1_000_000n, depreciated: 250_000n })).toBe(157_500n);
  });
});

describe('the year-end adjustment to the definitive pro-rata (art. 300)', () => {
  const evidenceId = '00000000-0000-4000-8000-0000000000e1';
  const machine = '00000000-0000-4000-8000-0000000000aa';
  const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
  const ledger = (year: number, rows: Record<string, unknown>[]) => ({
    tax: 'VAT',
    period: `${year}-10`,
    settlements: [],
    entries: rows.map((row, index) => ({
      entryId: `e${year}-${index}`,
      key: 'vat',
      taxNo: 1,
      seq: index,
      taxPoint: `${year}-10-10`,
      attributes: {},
      originTaxEntry: null,
      documentId: id(index + 1),
      ...row,
    })),
  });
  /** Taxed 60.000 (document 1), exempt 40.000 (document 2), 2.100 lei of VAT for both kinds. */
  const year = (value: number, provisional: number, more: Record<string, unknown>[] = []) =>
    ledger(value, [
      { direction: 'output', code: 'S-21', baseBani: 6_000_000n, attributes: { number: 'V-1' } },
      {
        direction: 'output',
        code: 'EX-292',
        baseBani: 4_000_000n,
        attributes: { exemption: 'art.292(2)(e)', number: 'V-2' },
      },
      {
        direction: 'input',
        code: 'S-21',
        baseBani: 1_000_000n,
        taxBani: 210_000n,
        deductibleBani: BigInt(2_100 * provisional),
        attributes: {
          prorata: String(provisional),
          prorataTax: '210000',
          prorataDeducted: String(2_100 * provisional),
        },
      },
      ...more,
    ]);
  const world = (
    years: ReturnType<typeof ledger>[],
    provisional: Record<number, string>,
    asset?: Record<string, unknown>,
  ) => {
    const loaded = emptyLoaded([
      { axis: 'vat.status', value: 'normal_vat', effectiveFrom: '2020-01-01' as LocalDate },
      { axis: 'vat.period', value: 'monthly', effectiveFrom: '2020-01-01' as LocalDate },
      ...Object.entries(provisional).map(([from, value]) => ({
        axis: 'vat.prorata',
        value,
        effectiveFrom: `${from}-01-01` as LocalDate,
      })),
    ]);
    (loaded.evidence as Map<string, unknown>).set(evidenceId, { id: evidenceId });
    for (const item of years) {
      (loaded.taxLedger as Map<string, unknown>).set(`VAT|${item.period}`, item);
      item.entries.forEach((entry) => {
        if ((entry as unknown as { direction: string }).direction === 'output')
          (loaded.documents as Map<string, unknown>).set(entry.documentId, {
            id: entry.documentId,
            kind: invoiceKinds.sale,
          });
      });
    }
    if (asset)
      (loaded.assets as Map<string, unknown>).set(machine, {
        id: machine,
        number: 'MF-1',
        name: 'Utilaj',
        account: '2131',
        catalogCode: '2.1',
        value: 1_000_000n,
        commissionedOn: '2026-10-15',
        disposedOn: null,
        ...asset,
      });
    return loaded;
  };
  const adjust = (loaded: Loaded, input: Record<string, unknown>) =>
    prorataAdjustment.evaluate(
      prorataInput.parse({ date: `${String(input.year)}-12-31`, evidenceId, ...input }),
      loaded,
      new RuleContext(roRegister(), 'preview'),
    );
  const read = (evaluation: ReturnType<typeof adjust>) => ({
    issues: evaluation.issues.map((issue) => issue.code),
    lines: evaluation.effect?.lines.map((line) => `${line.side} ${line.account} ${line.bani}`),
  });

  test('equal to the provisional: recorded without an entry, and read by the next year', () => {
    const first = adjust(world([year(2026, 60)], { 2026: '60' }), { year: 2026 });
    expect(read(first)).toEqual({ issues: [], lines: [] });
    expect(first.effect).toMatchObject({
      journalClass: 'memo',
      taxEntries: [
        {
          code: 'ADJ-300',
          taxBani: 0n,
          ledgerBani: 0n,
          taxPeriod: '2026-12',
          attributes: { year: '2026', provisional: '60', definitive: '60', rate: '21' },
        },
      ],
    });
    expect(first.effect!.taxEntries[0]!.line).toBeUndefined();
    // 2026 at 80%: the machine's 2.100 lei, deducted at 60% in 2025, take a fifth at 80%:
    // 336 against 252; the year's own purchase 1.680 against 1.260.
    const bought = { commissionedOn: '2025-10-15' };
    const goods = [{ assetId: machine, documentId: id(3), taxPeriod: '2025-10' }];
    const more = [{ direction: 'output', code: 'S-21', baseBani: 10_000_000n }];
    const booked = {
      tax: 'VAT',
      period: '2025-12',
      settlements: [],
      entries: first.effect!.taxEntries.map((entry) => ({
        ...entry,
        // The same memorandum, of the year before (the register's rules start with 2026).
        attributes: { ...entry.attributes, year: '2025' },
        entryId: 'adjustment',
        taxNo: 1,
        originTaxEntry: null,
      })),
    };
    const next = world([year(2025, 60), year(2026, 60, more)], { 2025: '60', 2026: '60' }, bought);
    (next.taxLedger as Map<string, unknown>).set('VAT|2025-12', booked);
    const lines = ['D 4426 50400', 'C 7588 50400'];
    expect(read(adjust(next, { year: 2026, goods }))).toEqual({ issues: [], lines });
    // Two laptops of 5.000 lei on that invoice: 84 lei together, not 84 lei each; two cards worth
    // more than it are refused.
    const laptops = (value: bigint) => {
      const found = world(
        [year(2025, 60), year(2026, 60, more)],
        { 2025: '60', 2026: '60' },
        { ...bought, value },
      );
      (found.taxLedger as Map<string, unknown>).set('VAT|2025-12', booked);
      const second = '00000000-0000-4000-8000-0000000000ab';
      (found.assets as Map<string, unknown>).set(second, {
        ...found.assets.get(machine)!,
        id: second,
        number: 'MF-2',
      });
      const both = [...goods, { ...goods[0]!, assetId: second }];
      return adjust(found, { year: 2026, goods: both });
    };
    expect(read(laptops(500_000n))).toEqual({ issues: [], lines });
    expect(read(laptops(600_000n))).toEqual({ issues: ['ASSET_VAT_SHARE'], lines: undefined });
    // A year closed without the memorandum: its own supplies give the 60% it deducted at.
    const closed = world(
      [year(2025, 60), year(2026, 60, more)],
      { 2025: '60', 2026: '60' },
      bought,
    );
    expect(read(adjust(closed, { year: 2026, goods }))).toEqual({
      issues: ['PRORATA_GOOD_EQUAL'],
      lines,
    });
    // The memorandum withdrawn by a storno in the next year states nothing.
    const other50 = () =>
      world([year(2025, 50), year(2026, 60, more)], { 2025: '50', 2026: '60' }, bought);
    const standing = other50();
    (standing.taxLedger as Map<string, unknown>).set('VAT|2025-12', booked);
    expect(read(adjust(standing, { year: 2026, goods }))).toEqual({ issues: [], lines });
    const withdrawn = other50();
    (withdrawn.taxLedger as Map<string, unknown>).set('VAT|2025-12', booked);
    (withdrawn.taxLedger as Map<string, unknown>).set('VAT|2026-01', {
      ...booked,
      period: '2026-01',
      entries: booked.entries.map((entry) => ({
        ...entry,
        entryId: 'storno',
        key: `reversal:${entry.key}`,
        taxPoint: '2026-01-15',
        originTaxEntry: `adjustment:${entry.key}`,
      })),
    });
    expect(read(adjust(withdrawn, { year: 2026, goods })).issues).toEqual(['PRORATA_GOOD_HISTORY']);
    // Its provisional was another: the definitive is missing, never guessed.
    const other = world([year(2025, 50), year(2026, 60, more)], { 2025: '50', 2026: '60' }, bought);
    expect(read(adjust(other, { year: 2026, goods })).issues).toEqual(['PRORATA_GOOD_HISTORY']);
  });

  test('a capital good sold and a supply to oneself count in neither term (alin. (7))', () => {
    const sale = {
      direction: 'output',
      code: 'S-21',
      baseBani: 10_000_000n,
      attributes: { number: 'V-3' },
    };
    const sold = { commissionedOn: '2022-03-01', disposedOn: '2026-10-10' };
    const loaded = () => world([year(2026, 50, [sale])], { 2026: '50' }, sold);
    // Counted, the machine makes 160 of 200: 80%, 630 lei. The reviewer is told what was sold.
    expect(read(adjust(loaded(), { year: 2026 }))).toEqual({
      issues: ['PRORATA_CAPITAL_GOODS'],
      lines: ['D 4426 63000', 'C 7588 63000'],
    });
    const left = { documentId: id(4), kind: 'capital_good' };
    const right = adjust(loaded(), { year: 2026, excluded: [left] });
    // 60 of 100: 60% of 2.100 is 1.260, less 1.050 deducted.
    expect(read(right)).toEqual({
      issues: ['PRORATA_CAPITAL_GOODS'],
      lines: ['D 4426 21000', 'C 7588 21000'],
    });
    expect(right.issues[0]!.message).toContain('MF-1 Utilaj');
    expect(right.issues[0]!.message).toContain('V-3');
    expect(right.issues[0]!.message).not.toContain('excluded');
    expect(right.issues[0]!.path).toBe('excluded');
    // A part of the invoice; more than its base, or a document of no sale, is refused.
    const half = prorataYear(
      loaded().taxLedger.get('VAT|2026-10')!.entries,
      2026,
      new Set(),
      new Map([[id(4), 4_000_000n]]),
    );
    expect(half.supplies).toMatchObject({ withDeduction: 12_000_000n, excluded: 4_000_000n });
    for (const wrong of [
      { ...left, amount: '100000.01' },
      { ...left, documentId: id(3) },
    ])
      expect(read(adjust(loaded(), { year: 2026, excluded: [wrong] })).issues).toContain(
        'PRORATA_EXCLUDED',
      );
    // An accessory rent taxed by option (lit. c)) is left out too: 0 of 40, nothing to deduct.
    const rent = adjust(world([year(2026, 50)], { 2026: '50' }), {
      year: 2026,
      accessory: [id(1)],
      accessoryEvidenceId: evidenceId,
    });
    expect(read(rent)).toEqual({
      issues: ['PRORATA_ACCESSORY'],
      lines: ['D 635 105000', 'C 4426 105000'],
    });
  });

  test('a building or land sold is no capital good of lit. a): accessory with its analysis, or counted', () => {
    const sale = (extra: Record<string, unknown>) => ({
      direction: 'output',
      code: 'EX-292',
      baseBani: 10_000_000n,
      attributes: { exemption: 'art.292(2)(f)', number: 'V-3', ...extra },
    });
    const building = {
      account: '212',
      catalogCode: '1.1',
      name: 'Depozit',
      commissionedOn: '2004-03-01',
      disposedOn: '2026-10-10',
    };
    const loaded = (extra = {}) => world([year(2026, 50, [sale(extra)])], { 2026: '50' }, building);
    const input = { year: 2026, accessoryEvidenceId: evidenceId };
    const refused = adjust(loaded(), {
      year: 2026,
      excluded: [{ documentId: id(4), kind: 'capital_good' }],
    });
    expect(read(refused)).toEqual({
      issues: ['PRORATA_EXCLUDED', 'PRORATA_CAPITAL_GOODS'],
      lines: undefined,
    });
    expect(refused.issues[0]).toMatchObject({ severity: 'block', path: 'excluded.0' });
    // Accessory: 60 of 100, 1.260 less 1.050.
    expect(read(adjust(loaded(), { ...input, accessory: [id(4)] }))).toEqual({
      issues: ['PRORATA_CAPITAL_GOODS', 'PRORATA_ACCESSORY'],
      lines: ['D 4426 21000', 'C 7588 21000'],
    });
    // Counted: 60 of 200, 30% of 2.100 is 630, less 1.050. An entry naming the building, taxed by
    // option, changes nothing by itself and refuses lit. a) all the same.
    const named = { exemption: undefined, assets: machine };
    expect(read(adjust(loaded(), { year: 2026 })).lines).toEqual(['D 635 42000', 'C 4426 42000']);
    expect(read(adjust(loaded(named), { year: 2026 })).lines).toEqual([
      'D 635 42000',
      'C 4426 42000',
    ]);
    expect(
      read(
        adjust(loaded(named), {
          year: 2026,
          excluded: [{ documentId: id(4), kind: 'capital_good' }],
        }),
      ).issues,
    ).toContain('PRORATA_EXCLUDED');
  });

  test('a building sold with VAT and listed as a capital good: refused by its option, named otherwise', () => {
    const sale = (extra = {}) => ({
      direction: 'output',
      code: 'S-21',
      baseBani: 10_000_000n,
      attributes: { number: 'V-3', ...extra },
    });
    // No card, or one of another kind, says it is a building.
    const excluded = [{ documentId: id(4), kind: 'capital_good' }];
    const listed = (extra = {}) =>
      adjust(world([year(2026, 50, [sale(extra)])], { 2026: '50' }), { year: 2026, excluded });
    expect(read(listed({ option: 'art.292(3)' })).issues).toContain('PRORATA_EXCLUDED');
    const silent = listed();
    expect(read(silent).issues).toEqual(['PRORATA_CAPITAL_GOODS']);
    expect(silent.issues[0]!.message).toContain('taxare prin opțiune');
  });

  test('a machine named by its sale is left out; a credit note of an excluded sale is not forgotten', () => {
    const sold = { commissionedOn: '2022-03-01', disposedOn: '2026-10-10' };
    const machineSale = (assets?: string) => ({
      direction: 'output',
      code: 'S-21',
      baseBani: 10_000_000n,
      partyId: 'buyer',
      attributes: { number: 'V-3', ...(assets ? { assets } : {}) },
    });
    // 60 of 100 without the sale: 1.260 less 1.050.
    const lines = ['D 4426 21000', 'C 7588 21000'];
    expect(
      read(
        adjust(world([year(2026, 50, [machineSale(machine)])], { 2026: '50' }, sold), {
          year: 2026,
        }),
      ),
    ).toEqual({ issues: ['PRORATA_CAPITAL_GOODS'], lines });
    // The entry of each rate names the assets it sold, their ids apart by a space
    // (`invoices.recognize`): beside other goods on the invoice only those are left out, and a
    // storno of the invoice takes back both.
    const other = '00000000-0000-4000-8000-0000000000ac';
    const together = (storno: boolean) => {
      const rows = [
        machineSale(`${machine} ${other}`),
        { ...machineSale(), code: 'S-11', baseBani: 2_000_000n, documentId: id(4) },
      ].map((row) => ({ ...row, documentId: id(4) }));
      const found = world(
        [
          year(2026, 50, [
            ...rows,
            ...(storno ? rows.map((row) => ({ ...row, baseBani: -row.baseBani })) : []),
          ]),
        ],
        { 2026: '50' },
        sold,
      );
      (found.assets as Map<string, unknown>).set(other, {
        ...found.assets.get(machine)!,
        id: other,
        number: 'MF-2',
      });
      return prorataYear(
        found.taxLedger.get('VAT|2026-10')!.entries,
        2026,
        new Set(),
        new Map(),
        found.assets,
      ).supplies;
    };
    expect(together(false)).toMatchObject({ withDeduction: 8_000_000n, excluded: 10_000_000n });
    expect(together(true)).toMatchObject({ withDeduction: 6_000_000n, excluded: 0n });
    // Reduced by a credit note of 50.000: excluded with it whole, or for the part it takes back.
    const note = {
      direction: 'output',
      code: 'S-21',
      baseBani: -5_000_000n,
      partyId: 'buyer',
      attributes: { number: 'NC-1' },
    };
    const credited = () => world([year(2026, 50, [machineSale(), note])], { 2026: '50' }, sold);
    const excluded = [{ documentId: id(4), kind: 'capital_good' }];
    const forgotten = adjust(credited(), { year: 2026, excluded });
    expect(read(forgotten).issues).toContain('PRORATA_EXCLUDED_CREDIT');
    expect(
      forgotten.issues.find((issue) => issue.code === 'PRORATA_EXCLUDED_CREDIT')!.message,
    ).toContain('NC-1');
    for (const amount of [undefined, '50000.00'])
      expect(
        read(
          adjust(credited(), {
            year: 2026,
            excluded: [
              ...excluded,
              { documentId: id(5), kind: 'capital_good', ...(amount ? { amount } : {}) },
            ],
          }),
        ),
      ).toEqual({ issues: ['PRORATA_CAPITAL_GOODS'], lines });
    // A part of the note: 20.000 of its 50.000 took back the machine, 30.000 other goods; 30 of 70.
    const part = adjust(credited(), {
      year: 2026,
      excluded: [...excluded, { documentId: id(5), kind: 'capital_good', amount: '20000.00' }],
    });
    expect(part.effect!.explanation.details).toMatchObject({
      definitive: { percent: 43 },
    });
    expect(
      read(
        adjust(credited(), {
          year: 2026,
          excluded: [{ documentId: id(5), kind: 'capital_good', amount: '50000.01' }],
        }),
      ).issues,
    ).toContain('PRORATA_EXCLUDED');
  });

  test('capital goods of earlier years: one block when the books deducted under a pro-rata then, one confirmation otherwise', () => {
    const bought = { commissionedOn: '2025-03-01' };
    const second = '00000000-0000-4000-8000-0000000000ab';
    const loaded = (years: ReturnType<typeof ledger>[]) => {
      const found = world(years, { 2025: '50', 2026: '50' }, bought);
      (found.assets as Map<string, unknown>).set(second, {
        ...found.assets.get(machine)!,
        id: second,
        number: 'MF-2',
      });
      return found;
    };
    const lines = ['D 4426 21000', 'C 7588 21000'];
    // 2025 holds a purchase deducted under a pro-rata: it may be either's.
    const mixed = () => loaded([year(2025, 50), year(2026, 50)]);
    const silent = adjust(mixed(), { year: 2026 });
    expect(read(silent)).toEqual({ issues: ['CAPITAL_GOOD_UNLISTED'], lines: undefined });
    expect(silent.issues[0]!.message).toContain('MF-1 Utilaj, MF-2 Utilaj');
    // Said for people: the field is the issue's path.
    expect(silent.issues[0]!.path).toBe('goods');
    expect(silent.issues[0]!.message).not.toMatch(/\bgoods|vat\.proRata/);
    const direct = adjust(mixed(), { year: 2026, goodsWithoutProrata: [machine, second] });
    expect(read(direct)).toEqual({ issues: ['PRORATA_GOODS_DIRECT'], lines });
    // 2025 holds none, only this year does: confirmed once for all, without being listed.
    const unknown = adjust(loaded([year(2026, 50)]), { year: 2026 });
    expect(read(unknown)).toEqual({ issues: ['PRORATA_GOODS_DIRECT'], lines });
    expect(unknown.issues[0]!.message).toContain('MF-1 Utilaj, MF-2 Utilaj');
    // What the treatment reads to tell them apart: the year of commissioning and the one before.
    const input = prorataInput.parse({ year: 2026, date: '2026-12-31', evidenceId });
    const read2 = prorataAdjustment.followUp!(input, mixed())!.taxPeriods!;
    expect([...new Set(read2.map((item) => item.period.slice(0, 4)))]).toEqual(['2024', '2025']);
    // Past its five years nothing is asked.
    const old = world([year(2026, 50)], { 2026: '50' }, { commissionedOn: '2021-03-01' });
    expect(read(adjust(old, { year: 2026 })).issues).toEqual([]);
  });
});

describe('an asset’s part of its invoice’s VAT', () => {
  const lei = (value: string) => parseMoney(value, 'RON');
  const card = (id: string, value: string, more: { base?: string; rate?: string } = {}) => ({
    id,
    number: id,
    name: 'Laptop',
    value: lei(value),
    ...more,
  });
  const entry = (
    rate: string,
    base: string,
    tax: string,
    deducted: string,
    attributes: Record<string, string> = {},
  ) => ({
    code: `S-${rate}`,
    baseBani: lei(base),
    taxBani: lei(tax),
    deductibleBani: lei(deducted),
    attributes,
  });
  const invoice = (...lines: [string, string][]) => ({
    currency: 'RON',
    lines: lines.map(([net, vatRate]) => ({ net, vatCategory: 'S', vatRate })),
  });
  const parts = (
    cards: ReturnType<typeof card>[],
    entries: ReturnType<typeof entry>[],
    body?: ReturnType<typeof invoice>,
  ) => {
    const found = assetVatOf(cards, entries, 'F-1', body, () => 50);
    return {
      assets: Object.fromEntries(
        [...found.assets].map(([id, part]) => [
          id,
          `${part.code} ${part.vatBani} ${part.deductedBani}${part.prorata ? ' prorata' : ''}`,
        ]),
      ),
      refused: found.refused.length,
      confirm: found.confirm.length,
    };
  };

  test('two laptops share the invoice, held at their price or at their cost with the VAT not deducted', () => {
    const mixed = entry('21', '10000.00', '2100.00', '1260.00', {
      prorata: '60',
      prorataTax: '210000',
      prorataDeducted: '126000',
    });
    const half = 'S-21 105000 63000 prorata';
    // One line of two, two lines, and the engine's cost: 5.000 + 40% of 1.050.
    for (const [value, body] of [
      ['5000.00', invoice(['10000.00', '21'])],
      ['5000.00', invoice(['5000.00', '21'], ['5000.00', '21'])],
      ['5420.00', invoice(['5000.00', '21'], ['5000.00', '21'])],
      ['5420.00', undefined],
    ] as const)
      expect(parts([card('A', value), card('B', value)], [mixed], body)).toEqual({
        assets: { A: half, B: half },
        refused: 0,
        confirm: 0,
      });
    // Thirds of a ban: rounded down, never above the invoice's VAT.
    const thirds = assetVatOf(
      ['A', 'B', 'C'].map((id) => card(id, '3333.33')),
      [entry('21', '9999.99', '2100.01', '2100.01')],
      'F-1',
      undefined,
      () => 50,
    );
    expect([...thirds.assets.values()].map((part) => part.vatBani)).toEqual([
      70_000n,
      70_000n,
      70_000n,
    ]);
  });

  test('beside other goods: the machine’s line, or its share by value, confirmed', () => {
    const whole = entry('21', '13000.00', '2730.00', '2730.00');
    const lines = invoice(['10000.00', '21'], ['3000.00', '21']);
    expect(parts([card('A', '10000.00')], [whole], lines)).toEqual({
      assets: { A: 'S-21 210000 210000' },
      refused: 0,
      confirm: 0,
    });
    expect(parts([card('A', '6500.00')], [whole], lines)).toEqual({
      assets: { A: 'S-21 136500 136500' },
      refused: 0,
      confirm: 1,
    });
    // Stated by a person, for a card that also holds another invoice's costs.
    expect(parts([card('A', '20000.00', { base: '10000.00' })], [whole], lines)).toEqual({
      assets: { A: 'S-21 210000 210000' },
      refused: 0,
      confirm: 1,
    });
  });

  test('a card worth more than the invoice, alone or with another, is refused', () => {
    const whole = entry('21', '13000.00', '2730.00', '2730.00');
    const lines = invoice(['10000.00', '21'], ['3000.00', '21']);
    const none = { assets: {}, refused: 1, confirm: 0 };
    expect(parts([card('A', '13000.01')], [entry('21', '13000.00', '2730.00', '2730.00')])).toEqual(
      { assets: { A: 'S-21 273000 273000' }, refused: 0, confirm: 0 },
    );
    expect(parts([card('A', '13100.00')], [whole], lines)).toEqual(none);
    expect(parts([card('A', '7000.00'), card('B', '7000.00')], [whole], lines)).toEqual(none);
    // Two cards for the one line of 3.000, though the base has room for both.
    expect(parts([card('A', '3000.00'), card('B', '3000.00')], [whole], lines)).toEqual(none);
    expect(parts([card('A', '20000.00', { base: '13000.01' })], [whole], lines)).toEqual(none);
  });

  test('a car at 50% beside a machine deducted whole: each by what its cost holds', () => {
    const both = entry('21', '30000.00', '6300.00', '5250.00');
    const lines = invoice(['10000.00', '21'], ['20000.00', '21']);
    expect(parts([card('A', '11050.00')], [both], lines)).toEqual({
      assets: { A: 'S-21 210000 105000' },
      refused: 0,
      confirm: 0,
    });
    // At its net price the machine had its VAT deducted whole, which the reviewer confirms.
    expect(parts([card('B', '20000.00')], [both], lines)).toEqual({
      assets: { B: 'S-21 420000 420000' },
      refused: 0,
      confirm: 1,
    });
    // The car alone.
    expect(parts([card('A', '11050.00')], [entry('21', '10000.00', '2100.00', '1050.00')])).toEqual(
      { assets: { A: 'S-21 210000 105000' }, refused: 0, confirm: 0 },
    );
  });

  test('two rates: the line at its rate, otherwise the rate is asked for', () => {
    const rates = [
      entry('21', '10000.00', '2100.00', '2100.00'),
      entry('11', '4000.00', '440.00', '440.00'),
    ];
    const lines = invoice(['10000.00', '21'], ['4000.00', '11']);
    expect(parts([card('A', '10000.00'), card('B', '4000.00')], rates, lines)).toEqual({
      assets: { A: 'S-21 210000 210000', B: 'S-11 44000 44000' },
      refused: 0,
      confirm: 0,
    });
    expect(parts([card('A', '2000.00')], rates, lines).refused).toBe(1);
    expect(parts([card('A', '2000.00', { rate: '11' })], rates, lines)).toEqual({
      assets: { A: 'S-11 22000 22000' },
      refused: 0,
      confirm: 1,
    });
  });

  test('an invoice in euro, and one paid in part under VAT on collection', () => {
    const euro = { ...invoice(['1000.00', '21'], ['500.00', '21']), currency: 'EUR' };
    expect(
      parts([card('A', '5000.00')], [entry('21', '7500.00', '1575.00', '1575.00')], euro),
    ).toEqual({ assets: { A: 'S-21 105000 105000' }, refused: 0, confirm: 0 });
    // Half of 13.000 paid: half of the machine's VAT.
    expect(
      parts(
        [card('A', '10000.00')],
        [entry('21', '6500.00', '1365.00', '1365.00')],
        invoice(['10000.00', '21'], ['3000.00', '21']),
      ),
    ).toEqual({ assets: { A: 'S-21 105000 105000' }, refused: 0, confirm: 0 });
  });
});

describe('exemptions', () => {
  test('a sale names its basis; the VATEX code must agree', () => {
    expect(reasonAgrees('art.292(2)(e)', 'VATEX-EU-135-1')).toBe('agrees');
    expect(reasonAgrees('art.292(1)', 'VATEX-EU-132-1B')).toBe('agrees');
    expect(reasonAgrees('art.292(1)', 'VATEX-EU-135-1')).toBe('contradicts');
    expect(reasonAgrees('art.294(2)(a)', 'VATEX-EU-IC')).toBe('agrees');
    expect(reasonAgrees('art.292(2)(b)', 'VATEX-EU-O')).toBe('other');
    expect(reasonAgrees('art.292(2)(b)', 'Scutit conform art. 292 alin. (2) lit. b)')).toBe('text');
    expect(reasonAgrees('art.292(2)(b)', null)).toBe('missing');
    for (const id of exemptionBasisIds) {
      const basis = exemptionBases[id];
      expect(basis.deduction).toBe(basis.code !== 'EX-292');
    }
  });

  test('every exempt code has its SAF-T code, from the pinned nomenclature', () => {
    for (const row of d406ExemptCodes) {
      const code = vatTaxCodes[row.taxCode]!;
      expect(code.description).toBe(row.description);
      expect(code.kind).toBe(row.direction === 'output' ? 'sales' : 'purchases');
      expect(code.percentage).toBe(row.rate ?? '0');
    }
    expect(d406VatTaxCode({ direction: 'output', code: 'EX-292' })).toBe('310326');
    expect(d406VatTaxCode({ direction: 'input', code: 'EX-IN', deduction: 'full' })).toBe('308302');
    expect(
      d406VatTaxCode({ direction: 'input', code: 'ADJ-300', rate: '21', deduction: 'full' }),
    ).toBe('307327');
    expect(
      d406VatTaxCode({ direction: 'input', code: 'ADJ-305', rate: '21', deduction: 'full' }),
    ).toBe('307329');
  });

  test('the module is agent-ready and cites registered clauses', () => {
    expect(citationProblems(exemptVersions)).toEqual([]);
    for (const question of agent.questions)
      expect(questionKindIds as readonly string[]).toContain(question.kind);
    expect(agent.detectors.map((item) => item.kind)).toEqual([
      'vat.prorata',
      'vat.capitalGoods',
      'vat.filedOutside',
    ]);
    expect(agent.templates).toEqual(['invoices.recognize.deduction']);
  });
});
