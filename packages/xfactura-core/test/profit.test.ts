import { describe, expect, test } from 'bun:test';
import {
  itemLinesKey,
  turnoverKey,
  type AccountTurnover,
  type AnswerRecord,
  type AssetState,
  type JsonValue,
  type Loaded,
  type OpenItemState,
  type PostedEntry,
  type ProfileFact,
  type ProfitPosting,
} from '../src/kernel';
import { parseMoney } from '../src/money';
import { accountClassifications } from '../src/ro/profit/accounts';
import {
  assetDeduction,
  basisIssues,
  fiscalThrough,
  type FiscalBasis,
} from '../src/ro/profit/depreciation';
import type { DepreciationRules, SuperAccelerated } from '../src/ro/profit/parameters';
import { recoverLosses } from '../src/ro/profit/losses';
import { fiscalRegister } from '../src/ro/profit/register';
import {
  calculateD101,
  checkD101,
  d101Due,
  d101PaymentNumber,
  d101Rows,
  deriveD101Rows,
  type D101Rows,
} from '../src/ro/declarations/d101';
import { profitNatures } from '../src/questions/kinds';
import { agent as profitAgent } from '../src/ro/profit';
import { roRegister } from '../src/ro/register';
import { emptyLoaded } from '../src/ro/reviews/specs/world';
import {
  priorYearCorrection,
  profitTax,
  profitTaxInput,
  type ProfitPosition,
} from '../src/ro/treatments/profit-tax';
import { closingQueries, closingRead } from '../src/ro/treatments/tax-rounds';
import { resultTag } from '../src/ro/treatments/year-end';
import { ParameterRegister, RuleContext } from '../src/rules';
import type { LocalDate } from '../src/time';

/*
 * The profit tax by hand-checked cases: the rows of the bridge, the fiscal depreciation, the loss
 * vintages and the D101 the quarter's and the year's computations write. Amounts are from Codul
 * fiscal title II as the parameters cite it; the arithmetic is shown beside each.
 */

const AUTHORITY = '00000000-0000-4000-8000-0000000000a1';
const EVIDENCE = '00000000-0000-4000-8000-0000000000e1';
const rules = () => new RuleContext(roRegister(), 'preview');
const fact = (axis: string, value: string, effectiveFrom: string): ProfileFact => ({
  axis,
  value,
  effectiveFrom: effectiveFrom as LocalDate,
});
const bani = (lei: string) => parseMoney(lei, 'RON');
const row = (account: string, debit: string, credit = '0'): AccountTurnover => ({
  account,
  debit: bani(debit),
  credit: bani(credit),
});
let answerSeq = 0;
const answer = (
  kind: string,
  subject: { kind: string; id: string },
  value: JsonValue,
): AnswerRecord => {
  answerSeq += 1;
  return {
    questionId: `q-${answerSeq}`,
    answerId: `a-${answerSeq}`,
    kind,
    subject,
    params: {},
    value,
    evidenceId: EVIDENCE,
    answeredAt: `2026-01-01T00:00:${String(answerSeq).padStart(2, '0')}Z`,
  };
};
const classify = (account: string, nature: string, extra: Record<string, JsonValue> = {}) =>
  answer(
    'profit.account',
    { kind: 'account', id: account },
    { nature, evidenceIds: [EVIDENCE], ...extra },
  );
const noLosses = () =>
  answer(
    'profit.losses',
    { kind: 'company', id: 'losses' },
    { vintages: [], evidenceIds: [EVIDENCE] },
  );

interface World {
  period: string;
  date?: string;
  facts?: ProfileFact[];
  /** Classes 6–7 from the period's start to its end. */
  result: AccountTurnover[];
  /** Classes 6 and 7 of a year closed by hand in December. */
  byHand?: AccountTurnover[];
  /** What the year's closing entry booked on 121, under its tag. */
  closing?: AccountTurnover[];
  capital?: string;
  reserve?: string;
  answers?: AnswerRecord[];
  assets?: AssetState[];
  postings?: ProfitPosting[];
  /** What each posting booked on 4411, in lei, by its entry; its position's tax when omitted. */
  booked?: Record<string, number>;
  /** The outstanding balance of an entry's item on 4411, in lei; what it booked when omitted. */
  outstanding?: Record<string, number>;
  /** Notes of a person on 4411 against 691, each on an item of its own: positive raises the tax. */
  notes?: { id: string; date: string; lei: number }[];
  /** The turnover of 765, 665, 768 and 668 in the year's micro months; a gain of 300 if omitted. */
  microFx?: AccountTurnover[];
  /** The previous financial year is kept, with this 70x turnover. */
  previousTurnover?: string;
  input?: Record<string, unknown>;
  rules?: RuleContext;
}

const quarterly = [
  fact('income_tax', 'profit', '2026-01-01'),
  fact('profit.system', 'quarterly', '2026-01-01'),
];

function run(world: World) {
  const input = profitTaxInput.parse({
    period: world.period,
    date: world.date ?? (world.period.length === 4 ? `${world.period}-12-31` : '2026-09-30'),
    authorityId: AUTHORITY,
    ...world.input,
  });
  const loaded: Loaded = {
    ...emptyLoaded(world.facts ?? quarterly),
    years: world.previousTurnover
      ? [
          {
            id: 'y2025',
            kind: 'financial',
            from: '2025-01-01' as LocalDate,
            to: '2025-12-31' as LocalDate,
          },
        ]
      : [],
    evidence: new Map([
      [EVIDENCE, { id: EVIDENCE, hash: 'h', filename: 'e.pdf', mediaType: 'application/pdf' }],
    ]),
    parties: new Map([
      [
        AUTHORITY,
        { id: AUTHORITY, kind: 'ro_public_institution', country: 'RO', taxId: null, name: 'ANAF' },
      ],
    ]),
    answers: new Map((world.answers ?? [noLosses()]).map((item) => [item.questionId, item])),
    assets: new Map((world.assets ?? []).map((asset) => [asset.id, asset])),
    profitPostings: world.postings ?? [],
    ...booksOf(world),
    itemLines: new Map([
      [
        itemLinesKey(closingRead),
        (world.closing ?? []).map((line) => ({
          ...line,
          item: resultTag(`${world.period.slice(0, 4)}-12-31`),
          openItem: null,
          debitMinor: 0n,
          creditMinor: 0n,
        })),
      ],
    ]),
    fxRates: new Map([
      [
        'EUR',
        [
          {
            id: 'e1',
            source: 'BNR',
            currency: 'EUR',
            date: '2026-12-31' as LocalDate,
            rate: '5.0900',
            multiplier: 1,
          },
          {
            id: 'e2',
            source: 'BNR',
            currency: 'EUR',
            date: '2026-09-30' as LocalDate,
            rate: '5.0900',
            multiplier: 1,
          },
          {
            id: 'e0',
            source: 'BNR',
            currency: 'EUR',
            date: '2025-12-31' as LocalDate,
            rate: '5.0800',
            multiplier: 1,
          },
        ],
      ],
    ]),
  };
  // A rectification reads no turnover: it starts from the year's last position.
  const plan = profitTax.followUp!(input, loaded);
  const turnover = new Map<string, AccountTurnover[]>();
  if (plan) {
    // The year's closing by hand, read for the year alone.
    const closing = Object.values(closingQueries(Number(input.period.slice(0, 4))));
    const byHand = new Set(closing.map(turnoverKey));
    const books = plan.turnover!.filter((query) => !byHand.has(turnoverKey(query)));
    expect(plan.turnover!.length - books.length).toBe(/-Q/.test(input.period) ? 0 : 3);
    const [year, december, decemberOpen] = closing;
    turnover.set(turnoverKey(year!), world.byHand ?? world.result);
    turnover.set(turnoverKey(december!), world.byHand ?? []);
    turnover.set(turnoverKey(decemberOpen!), []);
    const [result, capital, reserve, previous, microFx] = books;
    turnover.set(turnoverKey(result!), world.result);
    turnover.set(turnoverKey(capital!), world.capital ? [row('1012', '0', world.capital)] : []);
    turnover.set(turnoverKey(reserve!), world.reserve ? [row('1061', '0', world.reserve)] : []);
    turnover.set(
      turnoverKey(previous!),
      world.previousTurnover ? [row('704', '0', world.previousTurnover)] : [],
    );
    if (microFx)
      turnover.set(
        turnoverKey(microFx),
        world.microFx ?? [row('765', '0', '400.00'), row('665', '100.00')],
      );
  }
  const evaluation = profitTax.evaluate(input, { ...loaded, turnover }, world.rules ?? rules());
  const details = (evaluation.effect?.explanation.details ?? {}) as { position?: ProfitPosition };
  return { ...evaluation, position: details.position ?? null };
}
const codes = (result: { issues: { code: string }[] }) => result.issues.map((issue) => issue.code);
const severities = (result: { issues: { code: string; severity: string }[] }) =>
  result.issues.map((issue) => `${issue.severity}:${issue.code}`);
const lines = (result: ReturnType<typeof run>) =>
  result.effect?.lines.map((line) => `${line.side} ${line.account} ${line.bani}`) ?? [];

describe('the tax bridge', () => {
  test('a quarter: protocol over 2%, social over 5%, fines, the tax on the cumulated result', () => {
    const result = run({
      period: '2026-Q3',
      answers: [
        noLosses(),
        classify('623', 'protocol'),
        classify('6581', 'fine'),
        classify('6458', 'social'),
      ],
      result: [
        row('704', '0', '100000.00'),
        row('628', '40000.00'),
        row('623', '3000.00'),
        row('6581', '500.00'),
        row('641', '20000.00'),
        row('6458', '2000.00'),
      ],
      capital: '200.00',
      input: { legalReserve: { evidenceId: EVIDENCE } },
    });
    // No computation of the first two quarters: the third cumulates them, confirmed.
    expect(codes(result)).toEqual([
      'PROFIT_MINIMUM_TAX',
      'PROFIT_SOCIAL_BASE',
      'PROFIT_QUARTER_MISSING',
      'PROFIT_QUARTER_MISSING',
    ]);
    const rows = result.position!.rows;
    // Profit before tax 100,000 − 65,500 = 34,500. Protocol limit 2% × (34,500 + 3,000) = 750:
    // 2,250 over. Social limit 5% × 20,000 = 1,000: 1,000 over. Legal reserve: 5% × 34,500 =
    // 1,725, capped at a fifth of 200 lei = 40.
    expect([rows.P1, rows.P2, rows.P7, rows.P13, rows.P25, rows.P26, rows.P33]).toEqual([
      '100000',
      '65500',
      '34500',
      '40',
      '500',
      '2250',
      '1000',
    ]);
    // 34,500 − 40 + 500 + 2,250 + 1,000 = 38,210 taxable; 16% = 6,113.6 → 6,114.
    expect([rows.P35, rows.P40, rows.P41, rows.P48]).toEqual(['38210', '38210', '6114', '6114']);
    expect(lines(result)).toEqual(['D 691 611400', 'C 4411 611400']);
    expect(
      checkD101({ ...model(), rows: toRows(rows) }).filter((check) => check.severity === 'error'),
    ).toEqual([]);
  });

  test('an account whose deductibility depends on facts is asked, never guessed', () => {
    const result = run({
      period: '2026-Q1',
      date: '2026-03-31',
      result: [row('704', '0', '10000.00'), row('623', '500.00')],
    });
    expect(result.effect).toBeNull();
    const issue = result.issues.find((item) => item.code === 'PROFIT_CLASSIFICATION')!;
    expect(issue.details).toEqual({
      question: {
        kind: 'profit.account',
        subject: { kind: 'account', id: '623' },
        params: { account: '623' },
      },
    });
    // The system of payment, when nothing says the company was a micro-enterprise.
    const system = run({
      period: '2026-Q1',
      date: '2026-03-31',
      facts: [fact('income_tax', 'profit', '2026-01-01')],
      result: [row('704', '0', '10.00')],
    });
    expect(codes(system)).toContain('PROFIT_SYSTEM');
    // The annual system with prepayments is not covered.
    const annual = run({
      period: '2026-Q1',
      date: '2026-03-31',
      facts: [
        fact('income_tax', 'profit', '2026-01-01'),
        fact('profit.system', 'annual', '2026-01-01'),
      ],
      result: [row('704', '0', '10.00')],
    });
    expect(codes(annual)).toContain('PROFIT_ANNUAL_SYSTEM');
    // The losses carried in must be known.
    expect(
      codes(
        run({
          period: '2026-Q1',
          date: '2026-03-31',
          answers: [],
          result: [row('704', '0', '10.00')],
        }),
      ),
    ).toContain('PROFIT_LOSSES');
  });

  test('a vehicle not used only for the business: half its costs, the VAT kept included', () => {
    const vehicle = (use: 'mixed' | 'business_only') =>
      answer(
        'vehicle.use',
        { kind: 'vehicle', id: 'B123ABC' },
        {
          use,
          from: '2026-01-01',
          ...(use === 'business_only' ? { logEvidenceId: EVIDENCE } : {}),
        },
      );
    const world = (use: 'mixed' | 'business_only'): World => ({
      period: '2026-Q1',
      date: '2026-03-31',
      answers: [
        noLosses(),
        classify('6022.B123ABC', 'vehicle', { vehicle: 'B-123-ABC' }),
        vehicle(use),
      ],
      result: [row('704', '0', '10000.00'), row('6022.B123ABC', '1100.00')],
    });
    // Norme pct. 16 alin. (3), exemplul 2: 1,000 fuel + 100 VAT kept = 1,100 → 550 not deductible.
    expect(run(world('mixed')).position!.rows.P33).toBe('550');
    expect(run(world('business_only')).position!.rows.P33).toBe('0');
    const unanswered = run({
      ...world('mixed'),
      answers: [noLosses(), classify('6022.B123ABC', 'vehicle', { vehicle: 'B123ABC' })],
    });
    expect(codes(unanswered)).toContain('VEHICLE_USE');
  });

  test('FP-04: a 2024 loss of 100,000 recovered from 60,000 at 70%', () => {
    const result = run({
      period: '2026',
      answers: [
        answer(
          'profit.losses',
          { kind: 'company', id: 'losses' },
          {
            vintages: [{ year: 2024, amount: '100000', remaining: '100000' }],
            evidenceIds: [EVIDENCE],
          },
        ),
      ],
      result: [row('704', '0', '100000.00'), row('628', '40000.00')],
    });
    const rows = result.position!.rows;
    // min(100,000, 70% × 60,000) = 42,000; 18,000 taxable; 16% = 2,880; 58,000 left.
    expect([rows.P38a, rows.P39, rows.P39a, rows.P40, rows.P41]).toEqual([
      '60000',
      '100000',
      '42000',
      '18000',
      '2880',
    ]);
    expect(result.position!.losses.after).toEqual([
      { year: 2024, amount: '100000', remaining: '58000' },
    ]);
    expect(lines(result)).toEqual(['D 691 288000', 'C 4411 288000']);
  });

  test('FP-05: sponsorship added back and credited within 0.75% of turnover and 20% of the tax', () => {
    const result = run({
      period: '2026',
      answers: [noLosses(), classify('6582', 'sponsorship')],
      result: [row('704', '0', '200000.00'), row('628', '100000.00'), row('6582', '2000.00')],
    });
    const rows = result.position!.rows;
    // Taxable 98,000 + 2,000 added back = 100,000; tax 16,000; credit min(2,000, 1,500, 3,200).
    expect([rows.P27, rows.P40, rows.P41, rows.P43, rows.P48]).toEqual([
      '2000',
      '100000',
      '16000',
      '1500',
      '14500',
    ]);
    // Unused 500: no carry-forward invented.
    expect(rows.P432).toBe('0');
  });

  test('a loss year books nothing but records the vintage; the next year recovers it', () => {
    const loss = run({
      period: '2026',
      answers: [noLosses()],
      result: [row('704', '0', '50000.00'), row('628', '80000.00')],
    });
    expect(loss.effect?.journalClass).toBe('memo');
    expect(loss.position!.rows.P40a).toBe('30000');
    expect(loss.position!.losses.after).toEqual([
      { year: 2026, amount: '30000', remaining: '30000' },
    ]);
    const next = run({
      period: '2027-Q1',
      date: '2027-03-31',
      facts: quarterly,
      answers: [],
      postings: [posting(loss.position!)],
      result: [row('704', '0', '20000.00')],
    });
    // min(30,000, 70% × 20,000) = 14,000; 6,000 taxable; 16% = 960. The vintage is
    // reduced only by the year's own computation: the quarters cumulate.
    expect(next.position!.rows.P39a).toBe('14000');
    expect(next.position!.tax).toEqual({ cumulative: '960', declared: '0', due: '960' });
    expect(next.position!.losses.after).toEqual([
      { year: 2026, amount: '30000', remaining: '30000' },
    ]);
    // 2028 is past the review's horizon: the rules stop it, never a fallback.
    const beyond = run({
      period: '2028-Q1',
      date: '2028-03-31',
      facts: quarterly,
      answers: [],
      result: [row('704', '0', '20000.00')],
    });
    expect(codes(beyond)).toContain('RULE_GAP');
  });

  test('quarters cumulate: the third declares what the first two did not', () => {
    const q1 = run({
      period: '2026-Q1',
      date: '2026-03-31',
      result: [row('704', '0', '10000.00')],
    });
    expect(q1.position!.tax).toEqual({ cumulative: '1600', declared: '0', due: '1600' });
    const q3 = run({
      period: '2026-Q3',
      postings: [posting(q1.position!)],
      result: [row('704', '0', '30000.00'), row('691', '1600.00')],
    });
    // 30,000 − 1,600 + 1,600 added back = 30,000; 4,800 cumulated; 1,600 declared; 3,200 due.
    expect(q3.position!.tax).toEqual({ cumulative: '4800', declared: '1600', due: '3200' });
    expect(codes(q3)).toContain('PROFIT_QUARTER_MISSING');
    const year = run({
      period: '2026',
      postings: [posting(q1.position!), posting(q3.position!)],
      result: [row('704', '0', '20000.00'), row('691', '4800.00')],
    });
    // The year earned less than its quarters declared: 3,200 to recover, booked back.
    expect([year.position!.rows.P48, year.position!.rows.P50, year.position!.rows.P53]).toEqual([
      '3200',
      '4800',
      '1600',
    ]);
    expect(lines(year)).toEqual(['D 4411 160000', 'C 691 160000']);
  });

  test('leaving micro in Q3: the year from 1 July, the micro months’ FX gain as revenue', () => {
    const facts = [
      fact('income_tax', 'micro', '2026-01-01'),
      fact('income_tax', 'profit', '2026-07-01'),
    ];
    const q3 = run({ period: '2026-Q3', facts, result: [row('704', '0', '20000.00')] });
    expect(codes(q3)).toEqual(['PROFIT_MINIMUM_TAX']);
    // Art. 53 alin. (2) lit. b): 400 − 100 = 300 of FX gain before July, in the first quarter.
    expect([q3.position!.rows.P8, q3.position!.rows.P40, q3.position!.rows.P41]).toEqual([
      '300',
      '20300',
      '3248',
    ]);
    expect([q3.position!.start, q3.position!.microExitQuarter]).toEqual(['2026-07-01', 3]);
    const q2 = run({ period: '2026-Q2', date: '2026-06-30', facts, result: [] });
    expect(codes(q2)).toContain('NOT_PROFIT');
    // Set up on 5 August, the profit tax recorded after the micro and read over it, or in May.
    const exit = (...recorded: ReturnType<typeof fact>[]) => {
      const quarter = run({
        period: '2026-Q3',
        facts: [fact('profit.system', 'quarterly', '2026-01-01'), ...recorded],
        result: [row('704', '0', '20000.00')],
      });
      return [quarter.position!.start, quarter.position!.microExitQuarter];
    };
    const profit = fact('income_tax', 'profit', '2026-07-01');
    expect(exit(fact('income_tax', 'micro', '2026-08-05'), profit)).toEqual(['2026-07-01', 3]);
    expect(exit(fact('income_tax', 'micro', '2026-05-10'), profit)).toEqual(['2026-07-01', 3]);
    expect(exit(profit)).toEqual(['2026-07-01', null]);
    // A micro of a later quarter was never the company's.
    expect(exit(fact('income_tax', 'micro', '2026-11-05'), profit)).toEqual(['2026-07-01', null]);
  });

  test('the minimum turnover tax: confirmed without the previous year, refused above 50 million euro', () => {
    const over = run({
      period: '2026-Q1',
      date: '2026-03-31',
      previousTurnover: '254000001.00',
      result: [row('704', '0', '10.00')],
    });
    expect(codes(over)).toContain('PROFIT_MINIMUM_TAX');
    expect(over.issues.find((item) => item.code === 'PROFIT_MINIMUM_TAX')!.severity).toBe('block');
    const under = run({
      period: '2026-Q1',
      date: '2026-03-31',
      previousTurnover: '800000.00',
      result: [row('704', '0', '10.00')],
    });
    expect(codes(under)).toEqual([]);
  });

  test('no minimum turnover tax from 2027: nothing to confirm, nothing refused (alin. (17))', () => {
    // The other families' 2027 reviews are not this test's: their horizon is lifted here.
    const register = roRegister();
    const lifted = new ParameterRegister(
      register.keys().map((key) => register.definition(key)),
      register.versions.map((version) =>
        version.to === null && version.reviewedThrough
          ? { ...version, reviewedThrough: '2027-12-31' as LocalDate }
          : version,
      ),
    );
    const quarter = run({
      period: '2027-Q1',
      date: '2027-03-31',
      result: [row('704', '0', '1000.00')],
      rules: new RuleContext(lifted, 'preview'),
    });
    expect(codes(quarter)).toEqual([]);
    expect(quarter.effect).not.toBeNull();
  });

  test('the previous year’s turnover a cited answer states settles the minimum tax', () => {
    const figures = (turnover: string) =>
      answer(
        'year.figures',
        { kind: 'year', id: '2025' },
        { values: { turnover, netTurnover: turnover }, evidenceIds: [EVIDENCE] },
      );
    const quarter = (extra: AnswerRecord[]) =>
      run({
        period: '2026-Q1',
        date: '2026-03-31',
        answers: [noLosses(), ...extra],
        result: [row('704', '0', '10.00')],
      });
    // 50,000,000 € at 5.0800 (31.12.2025) is 254,000,000.00 lei.
    expect(codes(quarter([figures('800000.00')]))).toEqual([]);
    const over = quarter([figures('254000000.01')]);
    expect(over.issues.find((item) => item.code === 'PROFIT_MINIMUM_TAX')?.severity).toBe('block');
    // Another year's figures settle nothing: the reviewer confirms.
    const other = answer(
      'year.figures',
      { kind: 'year', id: '2024' },
      { values: { turnover: '800000.00' }, evidenceIds: [EVIDENCE] },
    );
    expect(quarter([other]).issues.map((item) => `${item.severity} ${item.code}`)).toEqual([
      'ack PROFIT_MINIMUM_TAX',
    ]);
  });

  test('the legal reserve is asked only while it has room under a fifth of the capital', () => {
    const quarter = (reserve?: string) =>
      run({
        period: '2026-Q1',
        date: '2026-03-31',
        previousTurnover: '800000.00',
        result: [row('704', '0', '10000.00')],
        capital: '200.00',
        ...(reserve ? { reserve } : {}),
      });
    expect(codes(quarter())).toEqual(['LEGAL_RESERVE']);
    expect(codes(quarter('30.00'))).toEqual(['LEGAL_RESERVE']);
    // 40 lei, a fifth of 200: nothing more is set aside, nor deducted.
    const full = quarter('40.00');
    expect(codes(full)).toEqual([]);
    expect(full.position!.rows.P13).toBe('0');
  });

  test('the tax is due with its return: a quarter’s D100, the year’s D101', () => {
    const due = (period: string, date?: string) =>
      run({
        period,
        ...(date ? { date } : {}),
        previousTurnover: '800000.00',
        result: [row('704', '0', '10000.00')],
        input: { legalReserve: { evidenceId: EVIDENCE } },
      }).effect?.openItems[0]?.dueDate;
    // 25 April 2026 is a Saturday: the next working day.
    expect(due('2026-Q1', '2026-03-31')).toBe('2026-04-27' as LocalDate);
    expect(due('2026')).toBe('2027-06-25' as LocalDate);
  });

  test('losses stated for the books’ start are whole lei, rounded as D101 rounds, never cut', () => {
    const stated = answer(
      'profit.losses',
      { kind: 'company', id: 'losses' },
      {
        vintages: [{ year: 2024, amount: '1000.50', remaining: '600.49' }],
        evidenceIds: [EVIDENCE],
      },
    );
    const year = run({
      period: '2026',
      previousTurnover: '800000.00',
      answers: [stated],
      result: [row('704', '0', '10000.00')],
    });
    expect(year.position!.losses.before).toEqual([
      { year: 2024, amount: '1001', remaining: '600' },
    ]);
  });

  test('the annual tax refuses a year whose result is closed', () => {
    const open = [row('704', '0', '10.00'), row('628', '4.00')];
    const year = (world: Partial<World>, period = '2026') =>
      codes(run({ period, result: open, ...world }));
    // The closing's entry, its result in one line or in two; reversed, it closes nothing.
    expect(year({ closing: [row('121', '0', '10.00')] })).toContain('YEAR_CLOSED');
    expect(year({ closing: [row('121', '4.00', '10.00')] })).toContain('YEAR_CLOSED');
    expect(year({ closing: [row('121', '10.00', '10.00')] })).not.toContain('YEAR_CLOSED');
    // By hand, the year alone is refused: a quarter is computed on its accounts before it.
    const byHand = [row('704', '10.00', '10.00'), row('628', '4.00', '4.00')];
    expect(year({ byHand })).toContain('YEAR_CLOSED');
    expect(year({ byHand: [byHand[0]!, row('628', '4.00')] })).not.toContain('YEAR_CLOSED');
    expect(year({ byHand }, '2026-Q1')).not.toContain('YEAR_CLOSED');
    expect(year({ closing: [row('121', '0', '10.00')] }, '2026-Q1')).toContain('YEAR_CLOSED');
  });

  test('every account of classes 6 and 7 is read as before its closing to 121', () => {
    const input = profitTaxInput.parse({
      period: '2026',
      date: '2026-12-31',
      authorityId: AUTHORITY,
    });
    const loaded = emptyLoaded([
      fact('income_tax', 'micro', '2025-01-01'),
      fact('income_tax', 'profit', '2026-07-01'),
    ]);
    const { turnover } = profitTax.followUp!(input, loaded)!;
    const books = turnover!.filter((query) => query.prefixes.some((it) => /^[67]/.test(it)));
    expect(books.filter((query) => query.beforeClosing).map((query) => query.prefixes)).toEqual([
      ['6', '7'],
      ['70'],
      ['765', '665', '768', '668'],
      // December without its closings.
      ['6', '7'],
    ]);
  });
});

describe('fiscal depreciation (art. 28)', () => {
  const basis = (method: FiscalBasis['method'], extra: Partial<FiscalBasis> = {}): FiscalBasis => ({
    version: 1,
    method,
    value: bani('350000.00'),
    lifeMonths: 120,
    firstYearPercent: null,
    m1: false,
    newAsset: false,
    evidenceId: EVIDENCE,
    ...extra,
  });
  const rule = () =>
    rules().param<never>('ro.profit.depreciation', 'fiscal_year_start', '2026-01-01' as LocalDate);

  test('degressive, as norme pct. 25 work it: 20% of the value left, linear from the sixth year', () => {
    const years = [12, 24, 36, 48, 60, 72, 120].map((months) =>
      fiscalThrough(basis('degressive'), months, rule(), '50'),
    );
    expect(years.map(String)).toEqual([
      '7000000',
      '12600000',
      '17080000',
      '20664000',
      '23531200',
      '25824960',
      '35000000',
    ]);
  });

  test('accelerated: half in the first year, the rest linearly', () => {
    const accelerated = basis('accelerated', {
      firstYearPercent: '50',
      lifeMonths: 36,
      value: bani('12000.00'),
    });
    expect(
      [12, 24, 36].map((months) => fiscalThrough(accelerated, months, rule(), '50').toString()),
    ).toEqual(['600000', '900000', '1200000']);
  });

  test('an M1 car: 1,500 lei a month, and the value left capped the same at disposal', () => {
    const car = {
      id: 'car',
      number: 'MF-1',
      name: 'Autoturism',
      catalogCode: '2.3.2.1.1',
      account: '2133',
      depreciationAccount: '2813',
      expenseAccount: '6811',
      value: bani('180000.00'),
      lifeMonths: 60,
      commissionedOn: '2025-12-10' as LocalDate,
      disposedOn: null,
      depreciated: 0n,
      fiscal: null,
    } satisfies AssetState;
    const linear = basis('linear', { value: bani('180000.00'), lifeMonths: 60, m1: true });
    const year = assetDeduction(
      car,
      linear,
      { from: '2026-01-01' as LocalDate, to: '2026-12-31' as LocalDate },
      rule(),
      '50',
    );
    // 3,000 a month, 1,500 deductible: 18,000 of 36,000.
    expect([year.depreciation, year.capped]).toEqual([bani('18000.00'), bani('18000.00')]);
  });

  test('constructions are linear; accelerated is for equipment and computers (alin. (5))', () => {
    const refused = (catalogCode: string, method: FiscalBasis['method']) =>
      basisIssues(
        { number: 'MF-1', commissionedOn: '2026-01-10' as LocalDate, catalogCode },
        basis(method),
        rule(),
        {
          superAccelerated: () => {
            throw new Error('not read');
          },
          threshold: () => '5000',
        },
      ).map((issue) => issue.code);
    for (const method of ['degressive', 'accelerated'] as const)
      expect(refused('1.5.1', method)).toEqual(['FISCAL_METHOD']);
    // Cars, animals and plantations, furniture: linear or degressive.
    for (const code of ['2.3.2.1.1', '2.4.1', '3.1.1']) {
      expect(refused(code, 'accelerated')).toEqual(['FISCAL_METHOD']);
      expect(refused(code, 'degressive')).toEqual([]);
      expect(refused(code, 'linear')).toEqual([]);
    }
    // Handling and lifting equipment (2.3.6) may be technological equipment: a person confirms it.
    expect(refused('2.3.6.8.1', 'accelerated')).toEqual(['FISCAL_METHOD_EQUIPMENT']);
    expect(refused('2.3.6.8.1', 'degressive')).toEqual([]);
    expect(refused('2.3.60', 'accelerated')).toEqual(['FISCAL_METHOD']);
    // Measuring, control and regulating devices (2.2 without the computers) are neither named nor
    // left out by the text: a person confirms them too, with the whole subgroup's code as well.
    for (const code of ['2.2.1', '2.2.3.1', '2.2', '2.2.90'])
      expect(refused(code, 'accelerated')).toEqual(['FISCAL_METHOD_EQUIPMENT']);
    expect(refused('2.2.1', 'degressive')).toEqual([]);
    expect(refused('2.2.1', 'linear')).toEqual([]);
    // Equipment and computers.
    expect(refused('2.1.16.1', 'accelerated')).toEqual([]);
    expect(refused('2.2.9', 'accelerated')).toEqual([]);
    expect(refused('2.2.9.1', 'accelerated')).toEqual([]);
    expect(refused('1.5.1', 'linear')).toEqual([]);
  });

  test('an accelerated forklift is deducted once confirmed; a lorry’s years are rectified', () => {
    const asset = (catalogCode: string) =>
      ({
        id: 'a',
        number: 'MF-3',
        name: 'Activ',
        catalogCode,
        account: '2133',
        depreciationAccount: '2813',
        expenseAccount: '6811',
        value: bani('12000.00'),
        lifeMonths: 60,
        commissionedOn: '2025-12-10' as LocalDate,
        disposedOn: null,
        depreciated: 0n,
        fiscal: basis('accelerated', {
          value: bani('12000.00'),
          lifeMonths: 60,
          firstYearPercent: '50',
        }),
      }) satisfies AssetState;
    const year = (catalogCode: string) =>
      run({
        period: '2026',
        assets: [asset(catalogCode)],
        result: [row('704', '0', '100000.00')],
      });
    const forklift = year('2.3.6.8.1');
    expect(severities(forklift)).toContain('ack:FISCAL_METHOD_EQUIPMENT');
    // Half of 12,000 in the first year.
    expect(forklift.position!.rows.P11).toBe('6000');
    const gauge = year('2.2.1');
    expect(severities(gauge)).toContain('ack:FISCAL_METHOD_EQUIPMENT');
    expect(
      gauge.issues.find((issue) => issue.code === 'FISCAL_METHOD_EQUIPMENT')!.message,
    ).toContain('subgrupa 2.2');
    expect(gauge.position!.rows.P11).toBe('6000');
    const lorry = year('2.3.2.2');
    expect(severities(lorry)).toContain('block:FISCAL_METHOD');
    expect(lorry.issues.find((issue) => issue.code === 'FISCAL_METHOD')!.message).toContain(
      'declarația 101 rectificativă',
    );
  });

  test('land sold is taxed on its gain: its fiscal value leaves with it (art. 7 pct. 44, art. 19)', () => {
    const land = {
      id: 'land',
      number: 'T-1',
      name: 'Teren',
      catalogCode: '9.9',
      account: '2111',
      depreciationAccount: '2811',
      expenseAccount: '6811',
      value: bani('200000.00'),
      lifeMonths: 1200,
      commissionedOn: '2024-03-10' as LocalDate,
      disposedOn: '2026-10-05' as LocalDate,
      depreciated: 0n,
      fiscal: basis('none', { value: bani('200000.00'), lifeMonths: 1200 }),
    } satisfies AssetState;
    const sold = [row('7583', '0', '250000.00'), row('6583', '200000.00')];
    const year = run({ period: '2026', assets: [land], result: sold });
    expect(codes(year)).toEqual(['PROFIT_MINIMUM_TAX']);
    expect(year.position!.rows).toMatchObject({ P28: '200000', P11: '200000', P40: '50000' });
    expect(lines(year)).toEqual(['D 691 800000', 'C 4411 800000']);
    // Held, it deducts nothing.
    const held = run({
      period: '2026',
      assets: [{ ...land, disposedOn: null }],
      result: [row('704', '0', '50000.00')],
    });
    expect(held.position!.rows.P40).toBe('50000');
    // Its value on 6583 without the card's disposal is taxed whole, confirmed: 250,000.
    for (const assets of [[], [{ ...land, disposedOn: null }]]) {
      const missing = run({ period: '2026', assets, result: sold });
      expect(severities(missing)).toContain('ack:ASSET_DISPOSAL_CARD');
      expect(missing.position!.rows.P40).toBe('250000');
      expect(
        missing.issues.find((issue) => issue.code === 'ASSET_DISPOSAL_CARD')!.message,
      ).toContain('200000.00 lei nu se regăsesc');
    }
  });

  test('a value on 6583 without a card: taxed whole when confirmed, or stated with its document', () => {
    const revenue = row('704', '0', '100000.00');
    const project = (determinations: unknown[] = [], more: Partial<World> = {}) =>
      run({
        period: '2026',
        result: [revenue, row('6583', '8000.00')],
        input: { determinations },
        ...more,
      });
    const stated = (rule: string, clause: string, amount: string) => ({
      account: '6583',
      rule,
      amount,
      clause,
      evidenceId: EVIDENCE,
    });
    // An investment given up (231): 100,000 taxed, the 8,000 not deducted.
    const alone = project();
    expect(severities(alone)).toContain('ack:ASSET_DISPOSAL_CARD');
    expect(alone.position!.rows).toMatchObject({ P28: '8000', P40: '100000' });
    // Stated deductible: 92,000, and nothing to confirm about it.
    const deducted = project([stated('disposal_deductible', 'art.25(1)', '8000.00')]);
    expect(codes(deducted)).toEqual(['PROFIT_MINIMUM_TAX']);
    expect(deducted.position!.rows).toMatchObject({ P28: '0', P40: '92000' });
    // In part: the rest is named.
    const part = project([stated('disposal_deductible', 'art.25(1)', '3000.00')]);
    expect(part.position!.rows.P40).toBe('97000');
    expect(part.issues.find((issue) => issue.code === 'ASSET_DISPOSAL_CARD')!.message).toContain(
      '5000.00 lei nu se regăsesc',
    );
    // Stated non-deductible: added back once, on its row.
    const refused = project([stated('nondeductible', 'art.25(4)(c)', '8000.00')]);
    expect(codes(refused)).toEqual(['PROFIT_MINIMUM_TAX']);
    expect(refused.position!.rows).toMatchObject({ P28: '0', P33: '8000', P40: '100000' });
    // The rule needs its clause, and only 6583 takes it.
    expect(codes(project([stated('disposal_deductible', 'art.25(4)(c)', '8000.00')]))).toContain(
      'PROFIT_DETERMINATION',
    );
    expect(codes(project([stated('nondeductible', 'art.28(18)', '8000.00')]))).toContain(
      'PROFIT_DETERMINATION',
    );
  });

  test('a card taken out of use and a part of 6583 without one are told apart', () => {
    // 12,000 over 60 months from January 2024, scrapped in July 2026: 29 months to June, 5,800;
    // 6,200 left, on 6583 beside 3,100 of another asset's part replaced.
    const machine = {
      id: 'machine',
      number: 'MF-2',
      name: 'Utilaj',
      catalogCode: '2.1.16.1',
      account: '2131',
      depreciationAccount: '2813',
      expenseAccount: '6811',
      value: bani('12000.00'),
      lifeMonths: 60,
      commissionedOn: '2024-01-10' as LocalDate,
      disposedOn: '2026-07-05' as LocalDate,
      depreciated: 0n,
      fiscal: basis('linear', { value: bani('12000.00'), lifeMonths: 60 }),
    } satisfies AssetState;
    const year = (rule: string, clause: string, amount: string, written = '9300.00') =>
      run({
        period: '2026',
        assets: [machine],
        result: [row('704', '0', '100000.00'), row('6811', '1200.00'), row('6583', written)],
        input: {
          determinations: [{ account: '6583', rule, amount, clause, evidenceId: EVIDENCE }],
        },
      });
    const replaced = year('disposal_deductible', 'art.28(18)', '3100.00');
    expect(codes(replaced)).toEqual(['PROFIT_MINIMUM_TAX']);
    // 100,000 − 7,400 of fiscal depreciation and value left − 3,100.
    expect(replaced.position!.rows.P40).toBe('89500');
    // More than the cards leave: the scrapped asset may be deducted twice.
    expect(severities(year('disposal_deductible', 'art.28(17)', '9300.00'))).toContain(
      'ack:ASSET_DISPOSAL_DEDUCTED',
    );
    // An asset missing from the inventory, its card out of use: its fiscal value is added back.
    const missing = year('nondeductible', 'art.25(4)(c)', '6200.00', '6200.00');
    expect(codes(missing)).toEqual(['PROFIT_MINIMUM_TAX']);
    expect(missing.position!.rows).toMatchObject({ P28: '7400', P33: '6200', P40: '98800' });
    // Both kinds on the account: a person says which one the statement means.
    expect(severities(year('nondeductible', 'art.25(4)(c)', '3100.00'))).toContain(
      'ack:ASSET_DISPOSAL_NONDEDUCTIBLE',
    );
  });
});

describe('the superaccelerated method (art. 28 alin. (8^1))', () => {
  const issues = (commissionedOn: string, percent = '65') => {
    const context = rules();
    return basisIssues(
      { number: 'MF-1', catalogCode: '2.1.16.3', commissionedOn: commissionedOn as LocalDate },
      {
        version: 1,
        evidenceId: EVIDENCE,
        method: 'superaccelerated',
        value: bani('10000.00'),
        lifeMonths: 60,
        firstYearPercent: percent,
        m1: false,
        newAsset: true,
      },
      context.param<DepreciationRules>(
        'ro.profit.depreciation',
        'fiscal_year_start',
        '2026-01-01' as LocalDate,
      ),
      {
        superAccelerated: () =>
          context.param<SuperAccelerated>(
            'ro.profit.superaccelerated',
            'asset_commissioning_date',
            commissionedOn as LocalDate,
          ),
        threshold: () => '5000',
      },
    );
  };

  test('for assets put into use in 2026; from 2027 refused by name, not as a missing rule', () => {
    expect(issues('2026-12-31')).toEqual([]);
    expect(issues('2026-12-31', '66').map((item) => item.code)).toEqual(['FISCAL_FIRST_YEAR']);
    const later = issues('2027-01-01');
    expect(later.map((item) => `${item.severity} ${item.code}`)).toEqual(['block FISCAL_METHOD']);
    expect(later[0]!.message).toContain('pus în funcțiune la 2027-01-01');
  });
});

describe('loss vintages (art. 31)', () => {
  test('in order of the losses, 70% cumulated over every vintage, within their years', () => {
    const recovery = recoverLosses(
      [
        { year: 2019, amount: 5000n, remaining: 5000n },
        { year: 2021, amount: 20000n, remaining: 20000n },
        { year: 2024, amount: 50000n, remaining: 50000n },
      ],
      2026,
      40000n,
      rules(),
    );
    // 2019's seven years ended in 2026? 2026 − 2019 = 7: still usable. 70% × 40,000 = 28,000.
    expect([recovery.available, recovery.recovered]).toEqual([75000n, 28000n]);
    expect(recovery.used).toEqual([
      { year: 2019, amount: 5000n },
      { year: 2021, amount: 20000n },
      { year: 2024, amount: 3000n },
    ]);
    const later = recoverLosses(
      [{ year: 2019, amount: 5000n, remaining: 5000n }],
      2027,
      1000n,
      rules(),
    );
    expect([later.recovered, later.expired.length]).toEqual([0n, 1]);
  });
});

describe('D101', () => {
  test('the due date, the payment number and the control sum, as the structure computes them', () => {
    expect(d101Due('2026-12-31')).toEqual({ code: '250627', date: '2027-06-25' });
    expect(d101PaymentNumber('2026-12-31', '250627')).toBe('11103011226250627000040');
    const rows = toRows({ P1: '200000', P2: '120000', P23: '8000', P411: '0' });
    expect(calculateD101({ ...model(), rows: deriveD101Rows(rows) }).controlSum).toBe(
      // P1 + P2 + P3 + P7 + P10 + P22 + P23 + P34 + P35 + P40 + P52 … the main rows only.
      200000n + 120000n + 80000n + 80000n + 80000n + 80000n + 8000n + 8000n + 88000n + 88000n,
    );
  });

  test('refuses a formula off by one leu, a sub-row above its total, and 20% exceeded', () => {
    const rows = deriveD101Rows(
      toRows({ P1: '200000', P2: '100000', P411: '16000', P43: '3201', P431: '3201' }),
    );
    const checks = checkD101({ ...model(), rows: { ...rows, P3: rows.P3 + 1n } }).map(
      (check) => check.code,
    );
    expect(checks).toEqual(expect.arrayContaining(['D101_FORMULA', 'D101_V5']));
  });
});

describe('prior-year correction (FP-03)', () => {
  test('on 1174, never through this year’s expenses, with the corrected year’s fiscal change', () => {
    const supplier = '00000000-0000-4000-8000-0000000000c2';
    const input = {
      date: '2026-07-15',
      year: 2025,
      reference: 'COR-1',
      description: 'Factura furnizorului din 2025 omisă',
      evidenceId: EVIDENCE,
      lines: [
        { account: '1174', side: 'D', amount: '5000.00' },
        {
          account: '401',
          side: 'C',
          amount: '5000.00',
          partyId: supplier,
          newItem: { kind: 'payable' },
        },
      ],
      fiscalChange: '-5000',
    };
    const loaded = {
      ...emptyLoaded([]),
      evidence: new Map([
        [EVIDENCE, { id: EVIDENCE, hash: 'h', filename: 'e.pdf', mediaType: 'application/pdf' }],
      ]),
    };
    const result = priorYearCorrection.evaluate(
      priorYearCorrection.input.parse(input),
      loaded,
      rules(),
    );
    expect(result.effect?.lines.map((line) => `${line.side} ${line.account}`)).toEqual([
      'D 1174',
      'C 401',
    ]);
    expect(result.issues.map((issue) => issue.code)).toEqual(['PRIOR_YEAR_D101']);
    const current = priorYearCorrection.evaluate(
      priorYearCorrection.input.parse({
        ...input,
        lines: [{ account: '628', side: 'D', amount: '5000.00' }, input.lines[1]],
      }),
      loaded,
      rules(),
    );
    expect(current.issues.map((issue) => issue.code)).toContain('CORRECTION_ACCOUNT');
  });

  test("the corrected year's rectification: 800 lei less, on 1174", () => {
    const year = run({
      period: '2026',
      answers: [noLosses()],
      result: [row('704', '0', '100000.00'), row('628', '40000.00')],
    });
    const correction: ProfitPosting = {
      entryId: 'c1',
      treatmentId: 'correction.priorYear',
      subject: 'correction:2026:COR-1',
      date: '2027-07-15' as LocalDate,
      seq: 3,
      position: {
        schema: 'profit-correction@1',
        year: 2026,
        change: '-5000',
        description: 'Factură omisă',
      },
    };
    const rectified = run({
      period: '2026',
      date: '2027-07-15',
      postings: [posting(year.position!), correction],
      result: [],
      input: { rectification: true, round: 2 },
    });
    // 60,000 − 5,000 = 55,000; 16% = 8,800, 800 less than 9,600.
    expect([
      rectified.position!.rows.P9,
      rectified.position!.rows.P40,
      rectified.position!.rows.P48,
    ]).toEqual(['5000', '55000', '8800']);
    expect(lines(rectified)).toEqual(['D 4411 80000', 'C 1174 80000']);
  });
});

describe('the exchange difference of the micro months (art. 53 alin. (2) lit. b))', () => {
  const left = (from: string, microFx: AccountTurnover[], input: Record<string, unknown> = {}) =>
    run({
      period: '2026-Q3',
      facts: [fact('income_tax', 'micro', '2026-01-01'), fact('income_tax', 'profit', from)],
      result: [row('704', '0', '10000.00')],
      microFx,
      input,
    });
  const stated = (revenue: string, expenses: string) => ({
    indexedDifferences: { revenue, expenses, evidenceId: EVIDENCE },
  });
  const books = [row('765', '0', '400.00'), row('768', '0', '900.00'), row('668', '250.00')];

  test('768 and 668 of indexed claims and debts are part of the item similar to revenue', () => {
    expect(codes(left('2026-07-01', books))).toContain('MICRO_INDEXED_DIFFERENCES');
    // 400 + 800 − 200 = 1,000; the other 100 and 50 are financial items of another kind.
    const result = left('2026-07-01', books, stated('800.00', '200.00'));
    expect(codes(result)).not.toContain('MICRO_INDEXED_DIFFERENCES');
    expect(result.position!.rows.P8).toBe('1000');
    // Nothing of them is indexed: 765 alone.
    expect(left('2026-07-01', books, stated('0', '0')).position!.rows.P8).toBe('400');
    // An unfavourable difference adds nothing, and the parts stay within the accounts.
    const loss = [row('665', '600.00'), row('768', '0', '500.00')];
    expect(left('2026-07-01', loss, stated('500.00', '0')).position!.rows.P8).toBe('0');
    expect(codes(left('2026-07-01', books, stated('900.01', '0')))).toContain(
      'MICRO_INDEXED_DIFFERENCES',
    );
    expect(codes(left('2026-07-01', books, stated('0', '250.01')))).toContain(
      'MICRO_INDEXED_DIFFERENCES',
    );
  });

  test('a company under profit tax the whole year has no such item', () => {
    const result = run({
      period: '2026-Q3',
      result: [row('704', '0', '10000.00')],
      input: stated('0', '0'),
    });
    expect(codes(result)).toContain('MICRO_INDEXED_DIFFERENCES');
  });
});

describe("the base of the social expenses' limit (art. 25 alin. (3) lit. b))", () => {
  const year = (determinations: Record<string, unknown>[] = []) =>
    run({
      period: '2026',
      answers: [noLosses(), classify('6458', 'social')],
      result: [row('704', '0', '300000.00'), row('641', '100000.00'), row('6458', '6000.00')],
      input: { determinations },
    });
  const mandate = (amount: string, account = '641') => ({
    account,
    rule: 'not_salary',
    amount,
    clause: 'art.25(3)(b)',
    evidenceId: EVIDENCE,
  });

  test("an administrator's mandate is not a salary under the Labour Code", () => {
    // 5% × 100,000 = 5,000: 1,000 over; what 641 may hold beside salaries is named.
    expect(year().position!.rows.P33).toBe('1000');
    expect(codes(year())).toContain('PROFIT_SOCIAL_BASE');
    // Less a mandate of 60,000: 5% × 40,000 = 2,000, 4,000 over; the expense stays deducted.
    const less = year([mandate('60000.00')]);
    expect(less.position!.rows.P33).toBe('4000');
    expect(less.position!.rows.P40).toBe('198000');
    expect(codes(less)).not.toContain('PROFIT_SOCIAL_BASE');
    expect(codes(year([mandate('100000.01')]))).toContain('PROFIT_DETERMINATION');
    expect(codes(year([mandate('10.00', '6458')]))).toContain('PROFIT_DETERMINATION');
  });

  test('the part that is not salary stands apart from other amounts on 641, with its document', () => {
    const other = {
      account: '641',
      rule: 'nondeductible',
      amount: '50000.00',
      clause: 'art.25(4)(f)',
      evidenceId: EVIDENCE,
    };
    // Each up to the whole account: 60,000 + 50,000 is not one sum over 100,000.
    const both = year([mandate('60000.00'), other]);
    expect(codes(both)).not.toContain('PROFIT_DETERMINATION');
    // 4,000 over the limit, and the 50,000 on the same row.
    expect(both.position!.rows.P33).toBe('54000');
    // The limit's line names the document its base comes from.
    const basis = (result: ReturnType<typeof year>) =>
      JSON.stringify(result.effect!.explanation.details).split(EVIDENCE).length;
    expect(basis(year([mandate('60000.00')]))).toBeGreaterThan(basis(year()));
  });

  test('what 641 holds is named in a sentence, for any company, and stops nothing', () => {
    const paid = (accounts: AccountTurnover[], social = '6000.00', employer = true) =>
      run({
        period: '2026',
        facts: [...quarterly, ...(employer ? [fact('employer', 'yes', '2026-01-01')] : [])],
        answers: [noLosses(), classify('6458', 'social')],
        result: [
          row('704', '0', '300000.00'),
          ...(social === '0' ? [] : [row('6458', social)]),
          ...accounts,
        ],
      });
    const base = (result: ReturnType<typeof run>) =>
      result.issues.find(({ code }) => code === 'PROFIT_SOCIAL_BASE');
    for (const result of [
      paid([row('641', '100000.00')]),
      paid([row('641', '100000.00')], '6000.00', false),
      paid([row('641', '60000.00'), row('641.MANDAT', '40000.00')]),
      // Within the limit as well: a smaller base may put them over it.
      paid([row('641', '100000.00')], '1000.00'),
    ]) {
      expect(base(result)?.severity).toBe('info');
      expect(base(result)!.message.match(/\.(\s|$)/g)).toHaveLength(1);
      expect(result.effect).not.toBeNull();
    }
    // No social expenses, or no 641: nothing to say.
    expect(base(paid([row('641', '100000.00')], '0'))).toBeUndefined();
    expect(base(paid([]))).toBeUndefined();
  });
});

describe('a later round of a period books the difference', () => {
  const q1 = (revenue: string, world: Partial<World> = {}) =>
    run({
      period: '2026-Q1',
      date: '2026-04-20',
      result: [row('704', '0', revenue)],
      ...world,
    });
  const first = () => posting(q1('100000.00').position!);
  const items = (result: ReturnType<typeof run>) =>
    result.effect!.openItems.map((item) => `${item.normalSide} ${item.controlAccount}`);

  test('more tax opens an item for the difference; the position holds the whole tax', () => {
    const second = q1('110000.00', { postings: [first()], input: { round: 2 } });
    // 110,000 × 16% = 17,600; 16,000 booked.
    expect(lines(second)).toEqual(['D 691 160000', 'C 4411 160000']);
    expect(items(second)).toEqual(['C 4411']);
    expect(second.position!.tax).toEqual({ cumulative: '17600', declared: '0', due: '17600' });
    // A third round after both: 16,000 + 1,600 booked, 100,000 of revenue again.
    const third = q1('100000.00', {
      postings: [first(), posting(second.position!, 2)],
      booked: { 'e-2026-Q1-2': 1600 },
      input: { round: 3 },
    });
    expect(lines(third)).toEqual(['D 4411 160000', 'C 691 160000']);
    // The next quarter reads the last position: 200,000 × 16% = 32,000, less 17,600.
    const next = run({
      period: '2026-Q2',
      date: '2026-06-30',
      result: [row('704', '0', '200000.00')],
      postings: [first(), posting(second.position!, 2)],
      booked: { 'e-2026-Q1-2': 1600 },
    });
    expect(lines(next)).toEqual(['D 691 1440000', 'C 4411 1440000']);
    expect(codes(next)).not.toContain('PROFIT_QUARTER_BOOKED');
  });

  test('less tax lowers what is still owed; what was paid is to recover', () => {
    const less = (outstanding?: number) =>
      q1('90000.00', {
        postings: [first()],
        ...(outstanding === undefined ? {} : { outstanding: { 'e-2026-Q1': outstanding } }),
        input: { round: 2 },
      });
    // 14,400 now, 16,000 booked.
    expect(lines(less())).toEqual(['D 4411 160000', 'C 691 160000']);
    expect(items(less())).toEqual([]);
    expect(less(1000).effect!.lines.map((line) => [line.openItem ?? null, line.bani])).toEqual([
      ['item-e-2026-Q1', 100000n],
      ['profit', 60000n],
      [null, 160000n],
    ]);
    expect(items(less(0))).toEqual(['D 4411']);
    // The same tax again: a memorandum.
    const same = q1('100000.00', { postings: [first()], input: { round: 2 } });
    expect([same.effect!.journalClass, lines(same)]).toEqual(['memo', []]);
  });

  test('a period before one that stands is refused, unless its tax stays what the later one took off', () => {
    const q2 = run({
      period: '2026-Q2',
      date: '2026-06-30',
      result: [row('704', '0', '200000.00')],
      postings: [first()],
    });
    const later = posting(q2.position!);
    const refusal = (result: ReturnType<typeof run>) =>
      result.issues.find((issue) => issue.code === 'PROFIT_ORDER');
    // The first quarter never computed; then recomputed with another sum.
    const missing = refusal(q1('100000.00', { postings: [later] }));
    expect(missing).toMatchObject({ severity: 'block', details: { entries: [later.entryId] } });
    expect(missing!.message).toContain('2026-Q2 (nota nr.');
    expect(
      refusal(q1('110000.00', { postings: [first(), later], input: { round: 2 } })),
    ).toBeDefined();
    // Booked twice, its tax the same: the round takes the surplus back.
    const doubled = q1('100000.00', {
      postings: [first(), posting(first().position as unknown as ProfitPosition, 2), later],
      booked: { 'e-2026-Q1-2': 16000 },
      input: { round: 3 },
    });
    expect(refusal(doubled)).toBeUndefined();
    expect(lines(doubled)).toEqual(['D 4411 1600000', 'C 691 1600000']);
    // The year before a quarter of it, or after them; another year's do not count.
    const year = run({
      period: '2026',
      result: [row('704', '0', '200000.00')],
      postings: [first(), later],
    });
    expect(refusal(year)).toBeUndefined();
    const closed = posting(year.position!);
    expect(
      refusal(q1('110000.00', { postings: [first(), later, closed], input: { round: 2 } }))!
        .details,
    ).toEqual({ entries: [closed.entryId, later.entryId] });
    const other = posting({ ...q2.position!, year: 2025, period: '2025-Q2' });
    expect(refusal(q1('100000.00', { postings: [other] }))).toBeUndefined();
  });

  test('books that hold the whole tax twice are named, and a new round puts them right', () => {
    const second = q1('110000.00', { postings: [first()] });
    const doubled = {
      postings: [first(), posting(second.position!, 2)],
      booked: { 'e-2026-Q1-2': 17600 },
    };
    const third = q1('110000.00', { ...doubled, input: { round: 3 } });
    expect(lines(third)).toEqual(['D 4411 1600000', 'C 691 1600000']);
    const year = run({ period: '2026', result: [row('704', '0', '200000.00')], ...doubled });
    expect(year.issues.find((issue) => issue.code === 'PROFIT_QUARTER_BOOKED')?.severity).toBe(
      'block',
    );
    const after = run({
      period: '2026',
      result: [row('704', '0', '200000.00')],
      postings: [...doubled.postings, posting(third.position!, 3)],
      booked: { ...doubled.booked, 'e-2026-Q1-3': -16000 },
    });
    expect(lines(after)).toEqual(['D 691 1440000', 'C 4411 1440000']);
  });

  test('a quarter to recompute is confirmed by a later quarter, and not asked of itself', () => {
    const second = q1('110000.00', { postings: [first()] });
    const doubled = {
      postings: [first(), posting(second.position!, 2)],
      booked: { 'e-2026-Q1-2': 17600 },
    };
    const next = run({
      period: '2026-Q2',
      date: '2026-06-30',
      result: [row('704', '0', '200000.00')],
      ...doubled,
    });
    expect(next.issues.find((issue) => issue.code === 'PROFIT_QUARTER_BOOKED')?.severity).toBe(
      'ack',
    );
    expect(next.effect).not.toBeNull();
    // The quarter itself takes the difference back, and so does an earlier one beside it.
    expect(codes(q1('110000.00', { ...doubled, input: { round: 3 } }))).not.toContain(
      'PROFIT_QUARTER_BOOKED',
    );
  });

  test('a person’s note on an item of its own that puts the tax right is not asked again', () => {
    const second = q1('110000.00', { postings: [first()] });
    const doubled = {
      postings: [first(), posting(second.position!, 2)],
      booked: { 'e-2026-Q1-2': 17600 },
    };
    const note = (lei: number) => ({ notes: [{ id: 'note', date: '2026-04-30', lei }] });
    // 16,000 + 17,600 − 16,000 = 17,600: the quarter is right, and so is the year on top of it.
    const quarter = q1('110000.00', { ...doubled, ...note(-16000), input: { round: 3 } });
    expect([quarter.effect!.journalClass, lines(quarter)]).toEqual(['memo', []]);
    expect(codes(quarter)).not.toContain('TAX_CORRECTION');
    const year = (extra: Partial<World>) =>
      run({ period: '2026', result: [row('704', '0', '200000.00')], ...doubled, ...extra });
    const right = year(note(-16000));
    expect(codes(right)).not.toContain('PROFIT_QUARTER_BOOKED');
    expect(codes(right)).toContain('PROFIT_NOTES');
    expect(lines(right)).toEqual(['D 691 1440000', 'C 4411 1440000']);
    // 6,000 short: the note is named and asked about, and no round is advised.
    const short = year(note(-10000));
    expect(short.effect).toBeNull();
    expect(codes(short)).toContain('TAX_CORRECTION');
    expect(codes(short)).not.toContain('PROFIT_QUARTER_BOOKED');
    // Said to be of the quarter: 6,000 too much, which a round of it takes back.
    const said = {
      ...answer(
        'tax.correction',
        { kind: 'entry', id: 'note' },
        { period: '2026-Q1', evidenceId: EVIDENCE },
      ),
      params: { tax: 'profit' },
    };
    expect(codes(year({ ...note(-10000), answers: [noLosses(), said] }))).toContain(
      'PROFIT_QUARTER_BOOKED',
    );
    expect(
      lines(
        q1('110000.00', {
          ...doubled,
          ...note(-10000),
          answers: [noLosses(), said],
          input: { round: 3 },
        }),
      ),
    ).toEqual(['D 4411 600000', 'C 691 600000']);
  });

  test('a quarter taxed by hand before the first one computed is asked about, and not doubled', () => {
    // Q1 booked by hand: 100,000 × 16% = 16,000. xFactura starts with Q2: 150,000, 24,000 in all.
    const byHand = { notes: [{ id: 'hand', date: '2026-03-31', lei: 16000 }] };
    const q2 = (extra: Partial<World> = {}) =>
      run({
        period: '2026-Q2',
        date: '2026-06-30',
        result: [row('704', '0', '150000.00')],
        ...byHand,
        ...extra,
      });
    const asked = q2();
    expect(asked.effect).toBeNull();
    const question = asked.issues.find(({ code }) => code === 'TAX_CORRECTION')!;
    expect(question.details).toMatchObject({
      question: { params: { tax: 'profit', periods: ['2026-Q1', '2026-Q2'] } },
    });
    const said = (value: JsonValue) => ({
      answers: [
        noLosses(),
        {
          ...answer('tax.correction', { kind: 'entry', id: 'hand' }, value),
          params: { tax: 'profit' },
        },
      ],
    });
    // Of the first quarter, which has no computation: it is computed first, or 24,000 would be
    // booked over the 16,000.
    const named = q2(said({ period: '2026-Q1', evidenceId: EVIDENCE }));
    expect(named.issues.find(({ code }) => code === 'PROFIT_QUARTER_BOOKED')?.severity).toBe(
      'block',
    );
    const first = q1('100000.00', byHand);
    expect([first.effect!.journalClass, lines(first)]).toEqual(['memo', []]);
    const after = q2({
      postings: [posting(first.position!)],
      booked: { 'e-2026-Q1': 0 },
    });
    expect(lines(after)).toEqual(['D 691 800000', 'C 4411 800000']);
    // Of no period: named, and the quarter books its own whole.
    const none = q2(said({ none: true, reason: 'Impozitul anului 2025' }));
    expect(codes(none)).toContain('TAX_NOTES_LEFT_OUT');
    expect(lines(none)).toEqual(['D 691 2400000', 'C 4411 2400000']);
    // The same 16,000 due by the second quarter: the note, older than its end, is not its tax.
    expect(codes(q2({ result: [row('704', '0', '100000.00')] }))).toContain('TAX_CORRECTION');
  });

  test('with nothing left to book, a note on the profit tax is named and not asked about', () => {
    const result = q1('100000.00', {
      postings: [first()],
      notes: [{ id: 'note', date: '2026-04-15', lei: 150 }],
      input: { round: 2 },
    });
    expect(codes(result)).toContain('TAX_NOTES_LEFT_OUT');
    expect(codes(result)).not.toContain('TAX_CORRECTION');
    expect([result.effect!.journalClass, lines(result)]).toEqual(['memo', []]);
  });

  test("the year's second round books the difference from the year's first, its quarters aside", () => {
    const quarter = first();
    const year = (revenue: string, postings: ProfitPosting[], round: number) =>
      run({
        period: '2026',
        result: [row('704', '0', revenue)],
        postings,
        input: { round },
      });
    const one = year('200000.00', [quarter], 1);
    expect(lines(one)).toEqual(['D 691 1600000', 'C 4411 1600000']);
    const two = year('210000.00', [quarter, posting(one.position!)], 2);
    expect(lines(two)).toEqual(['D 691 160000', 'C 4411 160000']);
    // What D101 declares is the whole year: 33,600, 16,000 of it by the quarters.
    expect([two.position!.rows.P48, two.position!.rows.P50, two.position!.rows.P52]).toEqual([
      '33600',
      '16000',
      '17600',
    ]);
  });
});

describe('the agent contract and the register', () => {
  test('every classification the question offers, the bridge knows; the register explains each computation', () => {
    expect([...profitNatures]).toEqual([...accountClassifications]);
    expect(profitAgent.questions.map((item) => item.kind)).toContain('profit.account');
    const q1 = run({
      period: '2026-Q1',
      date: '2026-03-31',
      result: [row('704', '0', '10000.00')],
    });
    const rows = fiscalRegister([
      {
        entryId: 'e1',
        date: '2026-03-31',
        period: '2026-Q1',
        kind: 'quarter',
        rows: q1.position!.rows,
        lines: [],
      },
    ]);
    expect(rows.map((item) => [item.number, item.row, item.value])).toEqual([
      [1, 'P1', '10000'],
      [2, 'P7', '10000'],
      [3, 'P35', '10000'],
      [4, 'P40', '10000'],
      [5, 'P41', '1600'],
      [6, 'P48', '1600'],
      [7, 'P52', '1600'],
    ]);
  });
});

/** The entries and the 4411 items of the world's computations, as they booked them. */
function booksOf(world: World) {
  const entries = new Map<string, PostedEntry>();
  const openItems = new Map<string, OpenItemState>();
  for (const { entryId, position, subject, date, seq } of world.postings ?? []) {
    const { tax } = position as unknown as ProfitPosition;
    if (!tax) continue;
    const lei = world.booked?.[entryId] ?? Number(tax.due);
    const amount = BigInt(Math.abs(lei)) * 100n;
    const [side, counter] = lei < 0 ? (['D', 'C'] as const) : (['C', 'D'] as const);
    const item = `item-${entryId}`;
    entries.set(entryId, {
      id: entryId,
      number: seq,
      date,
      journalCode: 'IMPOZITE',
      description: '',
      lines: amount
        ? [
            { account: '691', side: counter, bani: amount },
            { account: '4411', side, bani: amount, openItem: item, partyId: AUTHORITY },
          ]
        : [],
      taxEntries: [],
    });
    if (!amount) continue;
    const outstanding = BigInt(world.outstanding?.[entryId] ?? Math.abs(lei)) * 100n;
    openItems.set(item, {
      id: item,
      controlAccount: '4411',
      partyId: AUTHORITY,
      currency: 'RON',
      normalSide: side,
      balanceBani: side === 'C' ? -outstanding : outstanding,
      origin: { treatmentId: 'tax.profit', subject, date, tag: null },
      history: [entryId],
    } as unknown as OpenItemState);
  }
  for (const [index, { id, date, lei }] of (world.notes ?? []).entries()) {
    const amount = BigInt(Math.abs(lei)) * 100n;
    const [side, counter] = lei < 0 ? (['D', 'C'] as const) : (['C', 'D'] as const);
    entries.set(id, {
      id,
      number: 100 + index,
      date: date as LocalDate,
      journalCode: 'DIVERSE',
      description: '',
      lines: [
        { account: '691', side: counter, bani: amount },
        { account: '4411', side, bani: amount, openItem: `item-${id}`, partyId: AUTHORITY },
      ],
      taxEntries: [],
    });
    openItems.set(`item-${id}`, {
      id: `item-${id}`,
      controlAccount: '4411',
      partyId: AUTHORITY,
      currency: 'RON',
      normalSide: side,
      balanceBani: side === 'C' ? -amount : amount,
      originEntryId: id,
      origin: { treatmentId: 'ledger.general', subject: 'nota', date, tag: null },
      history: [id],
    } as unknown as OpenItemState);
  }
  return { entries, openItems };
}

function posting(position: ProfitPosition, round = 1): ProfitPosting {
  return {
    entryId: round === 1 ? `e-${position.period}` : `e-${position.period}-${round}`,
    treatmentId: 'tax.profit',
    subject: `profit:${position.period}:${round}`,
    date: position.end as LocalDate,
    seq: 1,
    position: position as unknown as JsonValue,
  };
}

function toRows(values: Record<string, string>): D101Rows {
  return deriveD101Rows(
    Object.fromEntries(d101Rows.map((item) => [item, BigInt(values[item] ?? '0')])) as D101Rows,
  );
}

function model() {
  return {
    period: { from: '2026-01-01', to: '2026-12-31' },
    microExitQuarter: null,
    rectifying: false,
    afterReserveCancellation: null,
    declarant: { lastName: 'Popescu', firstName: 'Ana', role: 'Administrator' },
    payer: {
      cui: '18547290',
      caen: '6201',
      name: 'Exemplu Servicii SRL',
      address: 'Str. Lungă 10, Galați',
    },
    rows: toRows({}),
  } as const;
}
