import { describe, expect, test } from 'bun:test';
import {
  itemLinesKey,
  turnoverKey,
  type AccountTurnover,
  type AnswerRecord,
  type Evaluation,
  type LineSpec,
  type Loaded,
  type OpenItemState,
  type PostedEntry,
} from '../src/kernel';
import { microEvaluation, microLoaded, type MicroQuarter } from '../src/ro/reviews/specs/world';
import { roRegister } from '../src/ro/register';
import {
  closingQueries,
  closingRead,
  itemEntries,
  microRoundsTax,
  periodTax,
} from '../src/ro/treatments/tax-rounds';
import { resultTag } from '../src/ro/treatments/year-end';
import { microQuarterRange, microTax, microTaxInput } from '../src/ro/treatments/micro-tax';
import { RuleContext } from '../src/rules';
import type { LocalDate } from '../src/time';

// Synthetic quarters of 2026, with a hypothetical BNR rate of 5.0800 lei for 31.12.2025
// (100,000 euro = 508,000.00 lei). Expected amounts by hand from Codul fiscal art. 51, 53 and
// 54 alin. (1), and OUG nr. 59/2005 art. 1 alin. (1).

const register = roRegister();
const EUR = '5.0800';
const AUTHORITY = '00000000-0000-4000-8000-0000000000a1';

const quarter = (extra: Partial<MicroQuarter> = {}): MicroQuarter => ({
  quarter: '2026-Q2',
  quarterRevenue: { '704': '120000.00' },
  yearRevenue: { '704': '450000.00' },
  eurRate: EUR,
  ...extra,
});
const evaluate = (world: MicroQuarter) => microEvaluation(register, world).evaluation;
const codes = (evaluation: Evaluation) => evaluation.issues.map((issue) => issue.code);
const tax = (evaluation: Evaluation) => evaluation.effect?.lines[0]!.bani;

describe('micro tax rounding', () => {
  test('1% of the base in lei and bani; only the tax is set in whole lei, half up', () => {
    const at = (amount: string) =>
      evaluate(quarter({ quarterRevenue: { '704': amount }, yearRevenue: { '704': amount } }));
    // 249.496 lei → 249; rounding the base first would give 24,950 → 250.
    expect(tax(at('24949.60'))).toBe(24_900n);
    expect(at('24949.60').effect?.explanation.details).toMatchObject({
      base: '24949.60',
      rounding: 'half_up_leu',
    });
    // 249.50 lei → 250: 50 bani go up.
    expect(tax(at('24950.00'))).toBe(25_000n);
    expect(tax(at('24949.99'))).toBe(24_900n);
    // Under 50 bani of tax: nothing to book.
    expect(codes(at('49.99'))).toContain('ZERO_TAX');
    expect(tax(at('50.00'))).toBe(100n);
  });

  test('the rounding is the cited parameter, bound to the proposal', () => {
    const { rules } = microEvaluation(register, quarter());
    expect([...rules.used.keys()]).toContain('ro.declaration.rounding/2016-01-01');
  });

  test('the tax is due with the quarter’s D100, the date the tax account reads', () => {
    // Q2: 25 July 2026 is a Saturday, so the next working day.
    expect(evaluate(quarter()).effect?.openItems[0]?.dueDate).toBe('2026-07-27' as LocalDate);
  });
});

describe('the turnover the limit is checked on (art. 54 alin. (1))', () => {
  test('is the net turnover of F20 rd. 01: 70x with the operating subsidies of the turnover (7411)', () => {
    const at = (subsidy: string, account = '7411') =>
      codes(evaluate(quarter({ yearRevenue: { '704': '450000.00', [account]: subsidy } })));
    // 450,000.00 + 58,000.00 = 508,000.00 lei, exactly 100,000 euro; one ban more is over.
    expect(at('58000.00')).not.toContain('MICRO_LIMIT');
    expect(at('58000.01')).toContain('MICRO_LIMIT');
    // A subsidy for salaries (7414) is no turnover.
    expect(at('58000.01', '7414')).not.toContain('MICRO_LIMIT');
  });
});

describe('fixed-asset sales and the revenue limit (art. 54 alin. (1))', () => {
  const withSales = (extra: Partial<MicroQuarter>) =>
    quarter({
      quarterRevenue: { '704': '120000.00', '7583': '80000.00' },
      yearRevenue: { '704': '450000.00', '7583': '80000.00' },
      ...extra,
    });

  test('revenue from selling assets stays in the base', () => {
    const evaluation = evaluate(
      withSales({
        assetTransfers: { subgroups: [{ subgroup: '2.3', count: 1, revenue: '80000.00' }] },
      }),
    );
    expect(codes(evaluation)).toEqual(['MICRO_EMPLOYEE']);
    // 120,000 + 80,000 = 200,000 → 2,000.
    expect(tax(evaluation)).toBe(200_000n);
  });

  test('a year with revenue on 7583 needs the transfers stated', () => {
    expect(codes(evaluate(withSales({})))).toEqual(['MICRO_ASSET_TRANSFERS', 'MICRO_EMPLOYEE']);
  });

  test('two assets of the same subgroup add their revenue to the turnover: over the limit', () => {
    const evaluation = evaluate(
      withSales({
        assetTransfers: { subgroups: [{ subgroup: '2.3', count: 2, revenue: '80000.00' }] },
      }),
    );
    // 450,000 + 80,000 = 530,000 > 508,000.
    expect(codes(evaluation)).toEqual(['MICRO_LIMIT', 'MICRO_EMPLOYEE']);
    expect(evaluation.issues[0]!.message).toContain('(80000.00 lei, art. 54 alin. (1))');
    // Under the limit, the explanation records what was added.
    const under = evaluate(
      withSales({
        yearRevenue: { '704': '400000.00', '7583': '80000.00' },
        assetTransfers: { subgroups: [{ subgroup: '2.3', count: 2, revenue: '80000.00' }] },
      }),
    );
    expect(codes(under)).toEqual(['MICRO_EMPLOYEE']);
    expect(under.effect?.explanation.details).toMatchObject({
      turnover: '400000.00',
      assetTransfers: { addedToTurnover: '80000.00', reading: 'same_subgroup' },
    });
  });

  test('a single asset adds nothing', () => {
    expect(
      codes(
        evaluate(
          withSales({
            assetTransfers: { subgroups: [{ subgroup: '2.3', count: 1, revenue: '80000.00' }] },
          }),
        ),
      ),
    ).toEqual(['MICRO_EMPLOYEE']);
  });

  test('assets of different subgroups are the open reading: confirmed when it would decide', () => {
    const transfers = {
      subgroups: [
        { subgroup: '2.3', count: 1, revenue: '60000.00' },
        { subgroup: '2.1', count: 1, revenue: '20000.00' },
      ],
    };
    const evaluation = evaluate(withSales({ assetTransfers: transfers }));
    expect(codes(evaluation)).toEqual(['MICRO_LIMIT_READING', 'MICRO_EMPLOYEE']);
    expect(evaluation.issues[0]).toMatchObject({
      severity: 'ack',
      details: {
        clause: 'ANAF/Cod-fiscal-consolidat:art.54(1)',
        readings: { engine: 'same_subgroup', alternative: 'any_subgroup' },
      },
    });
    expect(tax(evaluation)).toBe(200_000n);
    // Far under the limit either way: nothing to confirm.
    const far = evaluate(
      withSales({
        yearRevenue: { '704': '100000.00', '7583': '80000.00' },
        assetTransfers: transfers,
      }),
    );
    expect(codes(far)).toEqual(['MICRO_EMPLOYEE']);
  });

  test("land counts on its own: two plots add the land's revenue, one plot does not", () => {
    const sales = (land: { count: number; revenue: string }, cars: number) =>
      evaluate(
        withSales({
          yearRevenue: { '704': '400000.00', '7583': '150000.00' },
          assetTransfers: {
            subgroups: [{ subgroup: '2.3', count: cars, revenue: '50000.00' }],
            land,
          },
        }),
      );
    // Two plots: 400,000 + 100,000 = 500,000 ≤ 508,000; the single car's 50,000 is not added.
    expect(codes(sales({ count: 2, revenue: '100000.00' }, 1))).toEqual(['MICRO_EMPLOYEE']);
    expect(sales({ count: 2, revenue: '100000.00' }, 1).effect?.explanation.details).toMatchObject({
      assetTransfers: { addedToTurnover: '100000.00' },
    });
    // One plot and two cars: only the cars' 50,000 → 450,000.
    expect(sales({ count: 1, revenue: '100000.00' }, 2).effect?.explanation.details).toMatchObject({
      assetTransfers: { addedToTurnover: '50000.00' },
    });
  });

  test('the stated revenue cannot exceed the year on 7583, and its evidence must exist', () => {
    const range = microQuarterRange('2026-Q2');
    const world = withSales({});
    const run = (assetTransfers: Record<string, unknown>) =>
      microTax.evaluate(
        microTaxInput.parse({
          quarter: '2026-Q2',
          date: range.to,
          authorityId: AUTHORITY,
          assetTransfers,
        }),
        microLoaded({
          ...world,
          assetTransfers: { subgroups: [] },
        }),
        new RuleContext(register, 'preview'),
      );
    const evidenceId = '00000000-0000-4000-8000-0000000000e1';
    expect(
      codes(run({ subgroups: [{ subgroup: '2.3', count: 2, revenue: '90000.00' }], evidenceId })),
    ).toContain('MICRO_ASSET_TRANSFERS');
    expect(
      codes(
        run({
          subgroups: [{ subgroup: '2.3', count: 2, revenue: '80000.00' }],
          evidenceId: '00000000-0000-4000-8000-0000000000e9',
        }),
      ),
    ).toContain('EVIDENCE');
    expect(() =>
      microTaxInput.parse({
        quarter: '2026-Q2',
        date: range.to,
        authorityId: AUTHORITY,
        assetTransfers: {
          subgroups: [
            { subgroup: '2.3', count: 1, revenue: '1.00' },
            { subgroup: '2.3', count: 1, revenue: '1.00' },
          ],
          evidenceId,
        },
      }),
    ).toThrow();
  });
});

const DOCUMENT = '00000000-0000-4000-8000-0000000000d1';
/** The quarter's tax with what the person states beside the books. */
function stated(
  world: MicroQuarter,
  input: Record<string, unknown>,
  books: (loaded: Loaded) => void = () => {},
) {
  const loaded = microLoaded(world);
  books(loaded);
  (loaded.evidence as Map<string, unknown>).set(DOCUMENT, { id: DOCUMENT, filename: 'fisa.pdf' });
  return microTax.evaluate(
    microTaxInput.parse({
      quarter: world.quarter,
      date: microQuarterRange(world.quarter).to,
      authorityId: AUTHORITY,
      ...input,
    }),
    loaded,
    new RuleContext(register, 'preview'),
  );
}
const exclusion = (account: string, letter: string | null, excluded: string) => ({
  account,
  letter,
  excluded,
  evidenceId: DOCUMENT,
});

describe('an exclusion leaves the base once (art. 53 alin. (1))', () => {
  const revenue = {
    '704': '100000.00',
    '7588.ASIG': '6000.00',
    '7588.ALTE': '4000.00',
    '765': '1000.00',
  };
  const run = (...determinations: ReturnType<typeof exclusion>[]) =>
    stated(quarter({ quarterRevenue: revenue, yearRevenue: revenue }), { determinations });

  test('entered twice, or on an account and its synthetic, it is refused', () => {
    // 111,000 − 1,000 (765) − 6,000 = 104,000 → 1,040.
    const once = run(exclusion('7588.ASIG', 'g', '6000.00'), exclusion('7588.ALTE', null, '0'));
    expect(codes(once)).toEqual(['MICRO_EMPLOYEE']);
    expect(tax(once)).toBe(104_000n);
    expect(
      codes(run(exclusion('7588', 'g', '3000.00'), exclusion('7588', 'g', '3000.00'))),
    ).toContain('MICRO_DETERMINATION_TWICE');
    for (const pair of [
      [exclusion('7588.ASIG', 'g', '6000.00'), exclusion('7588', 'g', '6000.00')],
      [exclusion('7588', 'g', '6000.00'), exclusion('7588.ASIG', 'g', '6000.00')],
    ])
      // The synthetic account holds nothing itself.
      expect(codes(run(...pair))).toContain('MICRO_DETERMINATION');
  });

  test('an account and its analytic are each stated with their own revenue', () => {
    const own = { '704': '100000.00', '7588': '500.00', '7588.ASIG': '6000.00' };
    const both = (...determinations: ReturnType<typeof exclusion>[]) =>
      stated(quarter({ quarterRevenue: own, yearRevenue: own }), { determinations });
    // 106,500 − 6,000 = 100,500 → 1,005; with the 500 left out too, 100,000 → 1,000.
    for (const letter of [null, 'g']) {
      const left = letter ? '500.00' : '0';
      const result = both(exclusion('7588', letter, left), exclusion('7588.ASIG', 'g', '6000.00'));
      expect(codes(result)).toEqual(['MICRO_EMPLOYEE']);
      expect(tax(result)).toBe(letter ? 100_000n : 100_500n);
    }
    const over = both(exclusion('7588', 'g', '500.01'), exclusion('7588.ASIG', 'g', '6000.00'));
    expect(codes(over)).toContain('MICRO_DETERMINATION');
    expect(over.issues[0]!.message).toContain('conturile lui analitice');
  });

  test('two letters on one account stay within its revenue', () => {
    const two = (second: string) =>
      run(
        exclusion('7588.ASIG', 'g', '4000.00'),
        exclusion('7588.ASIG', 'f', second),
        exclusion('7588.ALTE', null, '0'),
      );
    // 110,000 − 6,000 = 104,000 → 1,040.
    expect(codes(two('2000.00'))).toEqual(['MICRO_EMPLOYEE']);
    expect(tax(two('2000.00'))).toBe(104_000n);
    expect(codes(two('2000.01'))).toContain('MICRO_DETERMINATION');
  });

  test('revenue excluded by its nature is not stated again', () => {
    expect(
      codes(
        run(
          exclusion('765', 'i', '1000.00'),
          exclusion('7588.ASIG', null, '0'),
          exclusion('7588.ALTE', null, '0'),
        ),
      ),
    ).toContain('MICRO_DETERMINATION_TWICE');
  });
});

describe('the favourable exchange difference of the year (art. 53 alin. (2) lit. b))', () => {
  const run = (
    indexed: { revenue: string; expenses: string } | undefined,
    { quarterly = '300.00', year = {} as Record<string, string> } = {},
  ) =>
    stated(
      quarter({
        quarter: '2026-Q4',
        quarterRevenue: { '704': '100000.00', '768': '500.00' },
        yearRevenue: { '704': '400000.00', '768': '5000.00', ...year },
      }),
      {
        determinations: [exclusion('768', 'i', quarterly)],
        ...(indexed ? { indexedDifferences: { ...indexed, evidenceId: DOCUMENT } } : {}),
      },
    );

  test('768 less 668 of indexed claims and debts is added in the fourth quarter', () => {
    expect(codes(run(undefined))).toContain('MICRO_INDEXED_DIFFERENCES');
    // 100,500 − 300 + 4,800 = 105,000 → 1,050: all 4,500 of the earlier quarters are in.
    const whole = run({ revenue: '4800.00', expenses: '0' });
    expect(codes(whole)).toEqual(['MICRO_EMPLOYEE']);
    expect(tax(whole)).toBe(105_000n);
    // 100,500 − 300 + 4,000 = 104,200 → 1,042.
    const added = run({ revenue: '4000.00', expenses: '0' });
    expect(tax(added)).toBe(104_200n);
    // One difference with 765 and 665: 4,000 − 1,000 (668) + 200 − 700 = 2,500 → 1,027.
    const books = { '765': '200.00', '665': '-700.00', '668': '-1000.00' };
    expect(tax(run({ revenue: '4000.00', expenses: '1000.00' }, { year: books }))).toBe(102_700n);
    // Unfavourable: nothing is added. 100,200 → 1,002.
    expect(tax(run({ revenue: '300.00', expenses: '1000.00' }, { year: books }))).toBe(100_200n);
  });

  test('the parts stay within the accounts and cover what the quarter excluded', () => {
    for (const [revenue, expenses] of [
      ['5000.01', '0'],
      ['4000.00', '0.01'],
      ['299.99', '0'],
    ] as const)
      expect(codes(run({ revenue, expenses }))).toContain('MICRO_INDEXED_DIFFERENCES');
  });

  test('a part below the revenue of the earlier quarters is confirmed', () => {
    const part = run({ revenue: '4799.99', expenses: '0' });
    expect(part.issues[0]).toMatchObject({ code: 'MICRO_INDEXED_EARLIER', severity: 'ack' });
    expect(part.issues[0]!.message).toContain('4500.00 lei');
    // The quarter's own exclusion of lit. i) is told apart from another letter's on 768, and from
    // lit. i) on another account.
    const with768 = (account: string, letter: string) =>
      stated(
        quarter({
          quarter: '2026-Q4',
          quarterRevenue: { '704': '100000.00', '768': '500.00', '7588': '500.00' },
          yearRevenue: { '704': '400000.00', '768': '500.00', '7588': '500.00' },
        }),
        {
          determinations: [
            exclusion('768', account === '768' ? letter : null, account === '768' ? '300.00' : '0'),
            exclusion(
              '7588',
              account === '768' ? null : letter,
              account === '768' ? '0' : '300.00',
            ),
          ],
          indexedDifferences: { revenue: '100.00', expenses: '0', evidenceId: DOCUMENT },
        },
      );
    expect(codes(with768('768', 'i'))).toContain('MICRO_INDEXED_DIFFERENCES');
    expect(codes(with768('768', 'e'))).not.toContain('MICRO_INDEXED_DIFFERENCES');
    expect(codes(with768('7588', 'i'))).not.toContain('MICRO_INDEXED_DIFFERENCES');
  });

  test('a loss on 668 alone is asked about when it would lower a favourable difference', () => {
    const loss = (year: Record<string, string>, indexed?: { revenue: string; expenses: string }) =>
      stated(
        quarter({
          quarter: '2026-Q4',
          quarterRevenue: { '704': '100000.00' },
          yearRevenue: { '704': '400000.00', '668': '-4000.00', ...year },
        }),
        indexed ? { indexedDifferences: { ...indexed, evidenceId: DOCUMENT } } : {},
      );
    expect(codes(loss({ '765': '5000.00' }))).toContain('MICRO_INDEXED_DIFFERENCES');
    // 100,000 + 5,000 − 4,000 = 101,000 → 1,010.
    expect(tax(loss({ '765': '5000.00' }, { revenue: '0', expenses: '4000.00' }))).toBe(101_000n);
    // No gain to lower: nothing to ask.
    expect(codes(loss({}))).toEqual(['MICRO_EMPLOYEE']);
  });

  test('the last quarter of a company that ceases to exist takes the difference, with its document', () => {
    const last = (input: Record<string, unknown>) =>
      stated(
        quarter({
          quarterRevenue: { '704': '100000.00', '765': '9000.00' },
          yearRevenue: { '704': '200000.00', '765': '10000.00' },
        }),
        input,
      );
    expect(tax(last({}))).toBe(100_000n);
    // 100,000 + 10,000 = 110,000 → 1,100.
    expect(tax(last({ lastQuarter: { evidenceId: DOCUMENT } }))).toBe(110_000n);
    expect(
      codes(last({ lastQuarter: { evidenceId: '00000000-0000-4000-8000-0000000000d9' } })),
    ).toContain('EVIDENCE');
    expect(
      codes(
        last({
          lastQuarter: { evidenceId: DOCUMENT },
          indexedDifferences: { revenue: '0.01', expenses: '0', evidenceId: DOCUMENT },
        }),
      ),
    ).toContain('MICRO_INDEXED_DIFFERENCES');
  });

  test('without the document of the last quarter, only the fourth takes them', () => {
    expect(() =>
      microTaxInput.parse({
        quarter: '2026-Q3',
        date: '2026-09-30',
        authorityId: AUTHORITY,
        indexedDifferences: { revenue: '1.00', expenses: '0', evidenceId: DOCUMENT },
      }),
    ).toThrow();
  });
});

const lei = (amount: number) => BigInt(Math.round(amount * 100));
const at = (side: 'D' | 'C', account: string, amount: number, openItem?: string): LineSpec => ({
  side,
  account,
  bani: lei(amount),
  ...(openItem ? { openItem, partyId: AUTHORITY } : {}),
});
interface Booked {
  id: string;
  date?: string;
  journalCode?: string;
  reverses?: string;
  lines: LineSpec[];
}
/** The books with these entries on 4418: `rounds` names the items a round opened, by quarter. */
function ledger(loaded: Loaded, rounds: Record<string, string>, entries: Booked[]) {
  entries.forEach(({ date = '2026-12-31', ...entry }, index) =>
    (loaded.entries as Map<string, PostedEntry>).set(entry.id, {
      number: index + 1,
      date: date as LocalDate,
      journalCode: 'DIVERSE',
      description: '',
      taxEntries: [],
      ...entry,
    }),
  );
  const ids = new Set(entries.flatMap(({ lines }) => lines.flatMap((line) => line.openItem ?? [])));
  for (const id of ids) {
    const history = entries.filter(({ lines }) => lines.some((line) => line.openItem === id));
    const balance = history
      .flatMap(({ lines }) => lines)
      .filter((line) => line.openItem === id)
      .reduce((sum, line) => sum + (line.side === 'D' ? line.bani : -line.bani), 0n);
    (loaded.openItems as Map<string, OpenItemState>).set(id, {
      id,
      controlAccount: '4418',
      partyId: AUTHORITY,
      currency: 'RON',
      normalSide: balance > 0n ? 'D' : 'C',
      balanceBani: balance,
      originEntryId: history[0]!.id,
      origin: rounds[id]
        ? {
            treatmentId: 'tax.micro',
            subject: `micro:${rounds[id]}`,
            date: '2026-12-31',
            tag: null,
          }
        : { treatmentId: 'ledger.general', subject: 'nota', date: '2026-12-31', tag: null },
      history: history.map((entry) => entry.id),
    } as unknown as OpenItemState);
  }
  return loaded;
}
const round = (item: string, amount: number): Booked => ({
  id: `round-${item}`,
  lines: [at('D', '698', amount), at('C', '4418', amount, item)],
});

describe('what the books hold as a quarter’s tax', () => {
  const q4 = quarter({
    quarter: '2026-Q4',
    quarterRevenue: { '704': '100000.00' },
    yearRevenue: { '704': '400000.00' },
  });
  const again = (entries: Booked[], answers: AnswerRecord[] = [], world = q4) =>
    stated(world, { round: 2 }, (loaded) => {
      ledger(loaded, { q4: '2026-Q4:1', other: '2026-Q4:2', q3: '2026-Q3:1' }, entries);
      for (const answer of answers)
        (loaded.answers as Map<string, AnswerRecord>).set(answer.questionId, answer);
    });
  const said = (entry: string, value: Record<string, unknown>, tax = 'micro'): AnswerRecord => ({
    questionId: `q-${entry}-${JSON.stringify(value)}`,
    answerId: 'a',
    kind: 'tax.correction',
    subject: { kind: 'entry', id: entry },
    params: { tax },
    value: value as AnswerRecord['value'],
    evidenceId: DOCUMENT,
    answeredAt: '2027-01-01T00:00:00Z',
  });
  const takenBack = (amount: number, extra: Partial<Booked> = {}): Booked => ({
    id: 'note',
    lines: [at('D', '4418', amount, 'back'), at('C', '698', amount)],
    ...extra,
  });
  /** The tax booked twice: 2,000 where 1,000 is owed. */
  const doubled = [round('q4', 1000), round('other', 1000)];

  test('a note counts in each quarter only with the lines on that quarter’s items', () => {
    const loaded = ledger(microLoaded(q4), { q3: '2026-Q3:1', q4: '2026-Q4:1' }, [
      round('q3', 1000),
      round('q4', 2000),
      {
        id: 'both',
        lines: [at('D', '698', 300), at('C', '4418', 100, 'q3'), at('C', '4418', 200, 'q4')],
      },
      { id: 'paid', lines: [at('D', '4418', 500, 'q4'), at('C', '5121', 500)] },
    ]);
    const booked = (period: string) => periodTax(loaded, microRoundsTax, period, new Map());
    expect(booked('2026-Q3').booked).toBe(lei(1100));
    expect(booked('2026-Q4').booked).toBe(lei(2200));
    // The payment is read, and is no entry of the tax.
    expect(itemEntries(loaded, microRoundsTax)).toContain('paid');
    expect(booked('2026-Q4').entries).toEqual(['round-q4', 'both']);
  });

  test('a person’s note on an item of its own that puts the tax right leaves nothing to book', () => {
    const right = again([...doubled, takenBack(1000)]);
    expect(right.effect).toBeNull();
    expect(codes(right)).toEqual(['MICRO_EMPLOYEE', 'TAX_UNCHANGED']);
    expect(right.issues[1]!.message).toContain('nr. 3 din 2026-12-31 (-1000.00 lei)');
  });

  test('a note that does not is asked about, and counts in the quarter the answer names', () => {
    const books = [...doubled, takenBack(400)];
    const asked = again(books);
    expect(asked.effect).toBeNull();
    expect(asked.issues.slice(1)).toMatchObject([
      {
        code: 'TAX_CORRECTION',
        severity: 'block',
        details: {
          question: {
            kind: 'tax.correction',
            subject: { kind: 'entry', id: 'note' },
            // Only the quarters the books compute, this one included.
            params: { tax: 'micro', amount: '-400.00', periods: ['2026-Q4'] },
          },
        },
      },
    ]);
    expect(asked.issues[1]!.message).toMatch(/^Pentru contabil: /);
    // Nobody knows yet: it goes on asking, also after an answer that named a quarter.
    const q4Said = said('note', { period: '2026-Q4', evidenceId: DOCUMENT });
    const unknown = { ...said('note', { unknown: true }), answeredAt: '2027-02-01T00:00:00Z' };
    for (const answers of [[unknown], [q4Said, unknown]])
      expect(codes(again(books, answers))).toEqual(['MICRO_EMPLOYEE', 'TAX_CORRECTION']);
    // 2,000 − 400 = 1,600 booked: 600 to take back.
    expect(tax(again(books, [said('note', { period: '2026-Q4', evidenceId: DOCUMENT })]))).toBe(
      lei(600),
    );
    // Of a quarter without a computation, or of none: 1,000 to take back, and the note is named.
    for (const value of [
      { period: '2025-Q4', evidenceId: DOCUMENT },
      { none: true, reason: 'Garanție restituită' },
    ]) {
      const result = again(books, [said('note', value)]);
      expect(tax(result)).toBe(lei(1000));
      expect(codes(result)).toEqual(['MICRO_EMPLOYEE', 'TAX_NOTES_LEFT_OUT']);
      expect(result.issues[1]!.message).toContain('nr. 3 din 2026-12-31 (-400.00 lei)');
    }
    // Of another quarter the books compute: counted there, so not left out.
    const other = again(
      [round('q3', 1000), ...books],
      [said('note', { period: '2026-Q3', evidenceId: DOCUMENT })],
    );
    expect(codes(other)).toEqual(['MICRO_EMPLOYEE']);
    expect(tax(other)).toBe(lei(1000));
    // An answer about the profit tax says nothing of this one.
    expect(codes(again(books, [said('note', { none: true, reason: 'x' }, 'profit')]))).toEqual([
      'MICRO_EMPLOYEE',
      'TAX_CORRECTION',
    ]);
  });

  test('with nothing left to book, a note is named and not asked about', () => {
    // 1,000 owed and 1,000 booked by the round: whatever the note corrects, it is not this quarter.
    const result = again([round('q4', 1000), takenBack(150)]);
    expect(codes(result)).toEqual(['MICRO_EMPLOYEE', 'TAX_NOTES_LEFT_OUT', 'TAX_UNCHANGED']);
    expect(result.issues[1]).toMatchObject({ severity: 'info' });
    expect(result.issues[1]!.message).toContain('nr. 2 din 2026-12-31 (-150.00 lei)');
  });

  test('a round that uses the item a note opened is of the quarter, and is no note', () => {
    // 2,000 − 1,400 said to be of the quarter: 600 booked, then 400 more on the note's item.
    const books = [
      ...doubled,
      takenBack(1400),
      { id: 'round-3', lines: [at('D', '698', 400), at('C', '4418', 400, 'back')] },
    ];
    const of = [said('note', { period: '2026-Q4', evidenceId: DOCUMENT })];
    expect(codes(again(books, of))).toEqual(['MICRO_EMPLOYEE', 'TAX_UNCHANGED']);
    const loaded = ledger(microLoaded(q4), { q4: '2026-Q4:1', other: '2026-Q4:2' }, books);
    const booked = periodTax(loaded, microRoundsTax, '2026-Q4', new Map([['note', '2026-Q4']]));
    expect(booked.booked).toBe(lei(1000));
    expect(booked.entries).toEqual(['round-q4', 'round-other', 'note', 'round-3']);
    expect(booked.items.map((item) => item.id)).toEqual(['q4', 'other', 'back']);
  });

  test('openings, reversed notes, payments and notes before the quarter’s end are not corrections', () => {
    for (const extra of [
      [takenBack(400, { journalCode: 'DESCHIDERE' })],
      [takenBack(400, { date: '2026-12-30' })],
      [{ id: 'paid', lines: [at('D', '4418', 400, 'back'), at('C', '5121', 400)] }],
      [
        takenBack(400),
        {
          id: 'storno',
          reverses: 'note',
          lines: [at('C', '4418', 400, 'back'), at('D', '698', 400)],
        },
      ],
    ])
      expect(tax(again([...doubled, ...extra]))).toBe(lei(1000));
  });
});

describe('a year whose result is closed', () => {
  const books: Record<string, string> = { '704': '100000.00' };
  const closed = (
    world: Partial<MicroQuarter>,
    tagged: { account: string; debit: bigint; credit: bigint }[],
    /** Classes 6 and 7 over the year, in December, and in December without its closings. */
    byHand: {
      year?: AccountTurnover[];
      december?: AccountTurnover[];
      open?: AccountTurnover[];
    } = {},
  ) =>
    stated(
      quarter({ quarter: '2026-Q4', quarterRevenue: books, yearRevenue: books, ...world }),
      {},
      (loaded) => {
        (loaded.itemLines as Map<string, unknown>).set(
          itemLinesKey(closingRead),
          tagged.map((row) => ({ item: resultTag('2026-12-31'), openItem: null, ...row })),
        );
        const turnover = loaded.turnover as Map<string, AccountTurnover[]>;
        const queries = closingQueries(2026);
        turnover.set(turnoverKey(queries.year), byHand.year ?? []);
        turnover.set(turnoverKey(queries.december), byHand.december ?? []);
        turnover.set(turnoverKey(queries.decemberOpen), byHand.open ?? byHand.december ?? []);
      },
    );
  const moved = (account: string, debit: number, credit: number) => ({
    account,
    debit: lei(debit),
    credit: lei(credit),
  });

  test('is refused, with its result on 121 in one line or in two', () => {
    for (const lines of [
      [moved('121', 0, 40000)],
      [moved('121', 60000, 100000)],
      [moved('121.01', 5000, 0)],
    ]) {
      const result = closed({}, lines);
      expect(result.effect).toBeNull();
      expect(codes(result)).toContain('YEAR_CLOSED');
    }
    // An earlier quarter of the same year too.
    expect(codes(closed({ quarter: '2026-Q2' }, [moved('121', 0, 40000)]))).toContain(
      'YEAR_CLOSED',
    );
  });

  test('a closing reversed, or none, leaves the quarter to compute', () => {
    expect(codes(closed({}, []))).toEqual(['MICRO_EMPLOYEE']);
    expect(codes(closed({}, [moved('121', 40000, 40000)]))).toEqual(['MICRO_EMPLOYEE']);
  });

  test('closed by hand, it is known by closing notes in December and classes 6 and 7 at zero', () => {
    const sold = moved('704', 100000, 100000);
    const spent = moved('628', 60000, 60000);
    const refused = (byHand: Parameters<typeof closed>[2]) =>
      codes(closed({}, [], byHand)).includes('YEAR_CLOSED');
    // Every month closed, or December alone; its own sale stays without the closing.
    const december = [moved('704', 100000, 5000), moved('628', 0, 60000)];
    const open = [moved('704', 0, 5000)];
    expect(refused({ year: [sold, spent], december, open })).toBe(true);
    // A year of expenses alone, closed.
    expect(refused({ year: [spent], december: [spent], open: [moved('628', 60000, 0)] })).toBe(
      true,
    );
    // A result of zero closed in one note, which does not touch 121.
    const zero = [moved('704', 100000, 100000), moved('628', 100000, 100000)];
    expect(refused({ year: zero, december: zero })).toBe(true);
    // An account left open; closings of earlier months only; the revenue cancelled in December,
    // with other expenses or none.
    expect(refused({ year: [sold, moved('628', 60000, 0)], december, open })).toBe(false);
    expect(refused({ year: [sold, spent], december: [], open: [] })).toBe(false);
    expect(refused({ year: [sold], december: [moved('704', 100000, 0)] })).toBe(false);
    expect(
      refused({ year: [sold, spent], december: [moved('704', 100000, 0), moved('628', 0, 60000)] }),
    ).toBe(false);
    expect(refused({})).toBe(false);
  });

  test('the quarter reads its accounts as before their closing to 121', () => {
    const plan = microTax.plan(
      microTaxInput.parse({ quarter: '2026-Q3', date: '2026-09-30', authorityId: AUTHORITY }),
    );
    expect(plan.turnover!.slice(0, 2)).toEqual([
      {
        prefixes: ['6', '7'],
        from: '2026-07-01' as LocalDate,
        to: '2026-09-30' as LocalDate,
        beforeClosing: true,
      },
      {
        prefixes: ['6', '7'],
        from: '2026-01-01' as LocalDate,
        to: '2026-09-30' as LocalDate,
        beforeClosing: true,
      },
    ]);
  });
});
