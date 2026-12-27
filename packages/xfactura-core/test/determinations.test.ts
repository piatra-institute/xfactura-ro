import { describe, expect, test } from 'bun:test';
import type { ProfileFact } from '../src/kernel';
import type { MicroConditionsAnswer } from '../src/questions/kinds';
import {
  agent,
  closureRules,
  determineCashVat,
  determineIncomeTax,
  determinePayrollPeriod,
  determineSizeCategory,
  determineVatPeriod,
  determineVatThreshold,
  determineYear,
  evaluateClosure,
  evaluateRules,
  hiddenFacts,
  inEffectOrder,
  nextCategory,
  ordinaryChange,
  standingFacts,
  thresholdWatches,
  type ClosureBooks,
  type ClosureInput,
  type Contract,
  type DeterminationContext,
  type Known,
  type YearFigures,
} from '../src/ro/determinations';
import { roRegister } from '../src/ro/register';
import { d406Begun, d406StartOf } from '../src/ro/saft/applicability';
import { clause } from '../src/ro/sources';
import { RuleContext } from '../src/rules';
import type { LocalDate } from '../src/time';

const register = roRegister();
const rules = () => new RuleContext(register, 'preview');
const EVIDENCE = '00000000-0000-4000-8000-0000000000e1';

const fact = (axis: string, value: string, effectiveFrom = '2026-01-01'): ProfileFact => ({
  axis,
  value,
  effectiveFrom: effectiveFrom as LocalDate,
});
const books = <T>(value: T): Known<T> => ({ known: true, value, source: 'books', ref: null });
/** A BNR rate of 5,0800 lei for 100.000 € = 508.000,00 lei (hypothetical, for the fixtures). */
const RATE = books({ rate: '5.0800', multiplier: 1, date: '2025-12-31' });
const lei = (amount: string) => BigInt(Math.round(Number(amount) * 100));

function figures(year: number, overrides: Partial<YearFigures> = {}): YearFigures {
  return {
    year,
    kept: true,
    turnover: books(lei('300000')),
    netTurnover: books(lei('300000')),
    totalRevenue: books(lei('310000')),
    vatTurnover: books(lei('300000')),
    exemptionTurnover: books(lei('300000')),
    totalAssets: books(lei('200000')),
    averageEmployees: books('2.00'),
    averageEmployeesD112: books('2.00'),
    euGoodsAcquisitions: books(false),
    eurRate: RATE,
    ...overrides,
  };
}
const employee: Contract = {
  employeeId: 'e1',
  start: '2024-03-01' as LocalDate,
  end: null,
  dailyHours: 8,
};
const conditions = (overrides: Partial<MicroConditionsAnswer> = {}): MicroConditionsAnswer => ({
  stateOwned: false,
  dissolution: false,
  excludedActivity: false,
  shareholders: 'only_micro',
  statementsOnTime: 'yes',
  mandate: false,
  established: null,
  lateStatementsFrom: null,
  linked: [],
  evidenceIds: [EVIDENCE],
  ...overrides,
});
function context(overrides: Partial<DeterminationContext> = {}): DeterminationContext {
  return {
    year: 2026,
    facts: [
      fact('entity.form', 'srl', '2020-01-01'),
      fact('income_tax', 'micro', '2025-01-01'),
      fact('vat.status', 'normal_vat', '2020-01-01'),
      fact('vat.cash', 'no', '2020-01-01'),
    ],
    previous: figures(2025),
    current: figures(2026),
    activity: { year: 2026, kept: true, quarterTurnover: [0n, 0n, 0n, 0n], days: [] },
    contracts: [employee],
    micro: { known: true, value: conditions(), source: 'answer', ref: EVIDENCE },
    today: '2026-10-30' as LocalDate,
    ...overrides,
  };
}

describe('micro-enterprise or profit tax', () => {
  test('all conditions met, micro the year before: micro, with the computation and its clauses', () => {
    const result = determineIncomeTax(context(), rules());
    expect(result).toMatchObject({
      status: 'proposed',
      value: 'micro',
      effectiveFrom: '2026-01-01',
    });
    expect(result.changes).toEqual([]);
    expect(result.versions).toContain('ro.micro.revenue_limit_eur/2026-01-01');
    expect(result.clauses).toContain('ANAF/Cod-fiscal-consolidat:art.47(1^1)');
    expect(result.lines.join('\n')).toContain('Lit. c): îndeplinită');
    // Every clause a determination cites is registered.
    for (const id of result.clauses) expect(clause(id)).toBeDefined();
  });

  const failing: [string, Partial<DeterminationContext>, string][] = [
    [
      'c) turnover above 100.000 €',
      { previous: figures(2025, { turnover: books(lei('508000.01')) }) },
      'c',
    ],
    [
      'c) with the linked enterprises',
      {
        micro: books(
          conditions({
            linked: [
              { name: 'Alta SRL', relation: 'c', basis: 'turnover', previousYear: '300000.00' },
            ],
          }),
        ),
      },
      'c',
    ],
    ['g) no employee, no mandate', { contracts: [] }, 'g'],
    ['d) state capital', { micro: books(conditions({ stateOwned: true })) }, 'd'],
    ['e) dissolution', { micro: books(conditions({ dissolution: true })) }, 'e'],
    ['h) not designated', { micro: books(conditions({ shareholders: 'not_designated' })) }, 'h'],
    ['i) statements late', { micro: books(conditions({ statementsOnTime: 'no' })) }, 'i'],
    ['alin. (3) excluded activity', { micro: books(conditions({ excludedActivity: true })) }, '3'],
  ];
  for (const [title, overrides, id] of failing)
    test(`each condition failing gives profit tax: ${title}`, () => {
      const result = determineIncomeTax(context(overrides), rules());
      expect(result.status).toBe('proposed');
      expect(result.value).toBe('profit');
      expect(result.inputs.conditions).toContainEqual({ id, state: 'failed' });
    });

  test('a mandate contract meets the employee condition; the consulting share is no condition', () => {
    const result = determineIncomeTax(
      context({ contracts: [], micro: books(conditions({ mandate: true })) }),
      rules(),
    );
    expect(result.value).toBe('micro');
    expect(result.inputs.conditions).toContainEqual({ id: 'f', state: 'not_applicable' });
  });

  test('unknown owner conditions or turnover: NEEDS_EVIDENCE naming the questions', () => {
    const owner = determineIncomeTax(
      context({ micro: { known: false, reason: 'neîntrebat', question: null } }),
      rules(),
    );
    expect(owner.status).toBe('needs_evidence');
    expect(owner.questions.map((question) => question.kind)).toEqual(['micro.conditions']);
    const turnover = determineIncomeTax(
      context({
        previous: figures(2025, {
          turnover: {
            known: false,
            reason: 'anul 2025 nu este în registre',
            question: {
              kind: 'year.figures',
              subject: { kind: 'year', id: '2025' },
              params: { year: 2025, figures: ['turnover'] },
            },
          },
        }),
      }),
      rules(),
    );
    expect(turnover.status).toBe('needs_evidence');
    expect(turnover.questions[0]).toMatchObject({ kind: 'year.figures', params: { year: 2025 } });
    // Eligible without a recorded regime the year before: the option is asked, never assumed.
    const option = determineIncomeTax(
      context({ facts: [fact('entity.form', 'srl', '2020-01-01')] }),
      rules(),
    );
    expect(option.status).toBe('needs_evidence');
    expect(option.questions[0]).toMatchObject({
      kind: 'profile.fact',
      subject: { id: 'income_tax/2026' },
    });
  });

  test('the limit crossed in the third quarter: profit tax from that quarter', () => {
    const result = determineIncomeTax(
      context({
        activity: {
          year: 2026,
          kept: true,
          quarterTurnover: [lei('150000'), lei('150000'), lei('250000'), 0n],
          days: [],
        },
      }),
      rules(),
    );
    expect(result.value).toBe('micro');
    expect(result.changes).toEqual([
      expect.objectContaining({ value: 'profit', effectiveFrom: '2026-07-01' }),
    ]);
  });

  test('the day the micro regime is left: what the 15 days of its D700 count from', () => {
    const quarterTurnover = [lei('150000'), lei('150000'), lei('250000'), 0n] as const;
    const day = (date: string, turnover: string) => ({
      date: date as LocalDate,
      exemption: 0n,
      vat: 0n,
      turnover: lei(turnover),
    });
    const exit = (days: DeterminationContext['activity']['days']) =>
      determineIncomeTax(
        context({ activity: { year: 2026, kept: true, quarterTurnover, days } }),
        rules(),
      );
    // 300,000 by June; 200,000 on 4 August stays under 508,000; 50,000 on 20 August crosses it.
    const crossed = exit([
      day('2026-02-10', '150000'),
      day('2026-05-10', '150000'),
      day('2026-08-04', '200000'),
      day('2026-08-20', '50000'),
    ]);
    expect(String(crossed.exitDay)).toBe('2026-08-20');
    expect(crossed.lines.at(-1)).toContain('2026-08-20');
    expect(crossed.clauses).toContain('L207/2015:art.88(1)');
    // Without the days' turnover the day is not known, and the line asks for it.
    const unknown = exit([]);
    expect(unknown.exitDay).toBeNull();
    expect(unknown.lines.at(-1)).toContain('nu rezultă din evidență');
    // What a person confirms does not depend on the day: a confirmation given stands.
    expect(crossed.fingerprint).toBe(unknown.fingerprint);
    // The employee: the 30 days to replace them end on 9 June, the exit runs from July.
    const left = determineIncomeTax(
      context({ contracts: [{ ...employee, end: '2026-05-10' as LocalDate }] }),
      rules(),
    );
    expect(left.changes[0]).toMatchObject({ effectiveFrom: '2026-07-01' });
    expect(String(left.exitDay)).toBe('2026-06-09');
    // An excluded activity: the day it started; two exits in a quarter, the earlier day.
    const started = determineIncomeTax(
      context({
        micro: books(
          conditions({
            excludedActivityFrom: '2026-08-15' as LocalDate,
            shareholdersExitFrom: '2026-07-20' as LocalDate,
          }),
        ),
      }),
      rules(),
    );
    expect(String(started.exitDay)).toBe('2026-07-20');
    // The owner's conditions not answered: the books still give the day the limit was crossed.
    const unanswered = determineIncomeTax(
      context({
        micro: { known: false, reason: 'necunoscut', question: null },
        activity: {
          year: 2026,
          kept: true,
          quarterTurnover,
          days: [
            day('2026-02-10', '150000'),
            day('2026-05-10', '150000'),
            day('2026-08-20', '250000'),
          ],
        },
      }),
      rules(),
    );
    expect(unanswered.status).toBe('needs_evidence');
    expect(String(unanswered.exitDay)).toBe('2026-08-20');
    // No exit, no day.
    expect(determineIncomeTax(context(), rules()).exitDay).toBeUndefined();
  });

  test('a new company that hired nobody, and a contract ended around OUG nr. 8/2026: the last of the days', () => {
    const micro = (from: string) => [
      fact('entity.form', 'srl', from),
      fact('income_tax', 'micro', from),
    ];
    const founded = (
      registered: string,
      today: string,
      overrides: Partial<DeterminationContext> = {},
    ) => {
      const year = Number(today.slice(0, 4));
      return determineIncomeTax(
        context({
          year,
          facts: micro(registered),
          previous: figures(year - 1),
          current: figures(year),
          activity: { year, kept: true, quarterTurnover: [0n, 0n, 0n, 0n], days: [] },
          micro: books(conditions({ established: registered, statementsOnTime: 'not_required' })),
          today: today as LocalDate,
          contracts: [],
          ...overrides,
        }),
        rules(),
      );
    };
    /** The D700s of the micro regime, with the day each one's 15 days count from. */
    const d700 = (result: ReturnType<typeof determineIncomeTax>, facts: ProfileFact[]) =>
      closure({
        interval: { from: '2026-01', to: '2026-12' },
        facts: [...known.filter((item) => item.axis !== 'income_tax'), ...facts],
        determinations: [result],
      })
        .obligations.filter((item) => item.kind.startsWith('D700.micro'))
        .map((item) => `${item.kind} ${item.deadlinePeriod}`);

    // Registered on 25 February 2026, 90 days: the regime is left on 26 May, the tax runs from July.
    const lapsed = founded('2026-02-25', '2026-10-30');
    expect(String(lapsed.changes[0]?.effectiveFrom)).toBe('2026-07-01');
    expect(String(lapsed.exitDay)).toBe('2026-05-26');
    expect(
      d700(lapsed, [
        fact('income_tax', 'micro', '2026-02-25'),
        fact('income_tax', 'profit', '2026-07-01'),
      ]),
    ).toEqual(['D700.micro_exit 2026-05-26']);
    // Registered in December 2026, the days past the year's end.
    const next = founded('2026-12-01', '2027-04-10');
    expect(String(next.changes[0]?.effectiveFrom)).toBe('2027-04-01');
    expect(String(next.exitDay)).toBe('2027-03-01');
    // Its days over in the quarter they began in: profit tax from January, an exit all the same.
    const expired = founded('2025-12-15', '2026-01-20');
    expect([expired.value, expired.changes, String(expired.exitDay)]).toEqual([
      'profit',
      [],
      '2026-01-14',
    ]);
    expect(
      d700(expired, [
        fact('income_tax', 'micro', '2025-12-15'),
        fact('income_tax', 'profit', '2026-01-01'),
      ]),
    ).toEqual(['D700.micro_exit 2026-01-14']);
    // Over the limit on 1 January too, it left at the year's end (art. 55 alin. (5)); a company
    // that never chose micro leaves nothing; from the next 1 January, the exit is that year's.
    expect(
      founded('2025-12-15', '2026-01-20', {
        previous: figures(2025, { turnover: books(lei('600000.00')) }),
      }).exitDay,
    ).toBeUndefined();
    expect(
      founded('2026-02-24', '2026-10-30', { facts: [fact('entity.form', 'srl', '2026-02-24')] })
        .exitDay,
    ).toBeUndefined();
    const autumn = founded('2026-08-01', '2026-11-30');
    expect([String(autumn.changes[0]?.effectiveFrom), autumn.exitDay]).toEqual([
      '2027-01-01',
      undefined,
    ]);

    // The contract ended on 10 February 2026, its 30 days on 12 March: which quarter counts waits
    // for a person, the day does not, and stays the same whichever is recorded.
    const left = (facts: ProfileFact[] = []) =>
      determineIncomeTax(
        context({
          contracts: [{ ...employee, end: '2026-02-10' as LocalDate }],
          facts: [...context().facts, ...facts],
        }),
        rules(),
      );
    expect([left().status, String(left().exitDay)]).toEqual(['needs_evidence', '2026-03-12']);
    for (const day of ['2026-01-01', '2026-04-01']) {
      const facts = [fact('income_tax', 'profit', day)];
      expect(String(left(facts).exitDay)).toBe('2026-03-12');
      expect(d700(left(facts), [fact('income_tax', 'micro', '2025-01-01'), ...facts])).toEqual([
        'D700.micro_exit 2026-03-12',
      ]);
    }
    // Ended on 31 December, nobody by 30 January.
    const yearEnd = determineIncomeTax(
      context({ contracts: [{ ...employee, end: '2025-12-31' as LocalDate }] }),
      rules(),
    );
    expect([String(yearEnd.changes[0]?.effectiveFrom), String(yearEnd.exitDay)]).toEqual([
      '2026-01-01',
      '2026-01-30',
    ]);
    // Only the hiring term undecided: the day the turnover crossed the limit is given meanwhile.
    const waiting = founded('2026-12-01', '2027-02-10', {
      activity: {
        year: 2027,
        kept: true,
        quarterTurnover: [lei('600000'), 0n, 0n, 0n],
        days: [
          { date: '2027-02-05' as LocalDate, exemption: 0n, vat: 0n, turnover: lei('600000') },
        ],
      },
    });
    expect([waiting.status, waiting.questions, String(waiting.exitDay)]).toEqual([
      'needs_evidence',
      [],
      '2027-02-05',
    ]);
  });

  test('the only employee leaves and is not replaced in 30 days: profit from the next quarter', () => {
    const left: Contract = { ...employee, end: '2026-04-15' as LocalDate };
    const result = determineIncomeTax(context({ contracts: [left] }), rules());
    expect(result.changes[0]).toMatchObject({ value: 'profit', effectiveFrom: '2026-07-01' });
    const replaced = determineIncomeTax(
      context({
        contracts: [
          left,
          { employeeId: 'e2', start: '2026-05-10' as LocalDate, end: null, dailyHours: 8 },
        ],
      }),
      rules(),
    );
    expect(replaced.changes).toEqual([]);
  });

  test('a replacement for a fixed term counts from 12 months', () => {
    const left: Contract = { ...employee, end: '2026-04-15' as LocalDate };
    const until = (end: string) =>
      determineIncomeTax(
        context({
          contracts: [
            left,
            {
              employeeId: 'e2',
              start: '2026-05-10' as LocalDate,
              end: end as LocalDate,
              dailyHours: 8,
            },
          ],
        }),
        rules(),
      ).changes;
    expect(until('2027-05-09')).toEqual([]);
    expect(until('2027-05-08')[0]).toMatchObject({ effectiveFrom: '2026-07-01' });
  });

  test('the only employee left in December: the 30 days into January decide the new year', () => {
    const at = (end: string, today: string, hired?: string) =>
      determineIncomeTax(
        context({
          year: 2027,
          facts: [...context().facts, fact('income_tax', 'micro', '2026-01-01')],
          previous: figures(2026),
          current: figures(2027),
          activity: { year: 2027, kept: true, quarterTurnover: [0n, 0n, 0n, 0n], days: [] },
          today: today as LocalDate,
          contracts: [
            { ...employee, end: end as LocalDate },
            ...(hired
              ? [{ employeeId: 'e2', start: hired as LocalDate, end: null, dailyHours: 8 }]
              : []),
          ],
        }),
        rules(),
      );
    // Within the 30 days nothing is decided yet; hired in time, the condition holds; not hired,
    // profit tax from 1 January.
    expect(at('2026-12-15', '2027-01-10').status).toBe('needs_evidence');
    const replaced = at('2026-12-15', '2027-02-10', '2027-01-14');
    expect([replaced.value, replaced.changes]).toEqual(['micro', []]);
    expect(at('2026-12-15', '2027-02-10', '2027-01-15').value).toBe('profit');
    // Employed through 31 December, the condition held that day; then nobody came.
    expect(at('2026-12-31', '2027-02-10').changes[0]).toMatchObject({
      value: 'profit',
      effectiveFrom: '2027-01-01',
    });
  });

  describe('the only employee left in the fourth quarter (art. 52 alin. (3))', () => {
    /** The determination of a year, the contract ended on `end` and someone hired on `hired`. */
    const at = (year: number, end: string, today: string, hired?: string, regime?: string) =>
      determineIncomeTax(
        context({
          year,
          facts: [
            ...context().facts,
            fact('income_tax', 'micro', '2026-01-01'),
            ...(regime ? [fact('income_tax', regime, '2027-01-01')] : []),
          ],
          previous: figures(year - 1),
          current: figures(year),
          activity: { year, kept: true, quarterTurnover: [0n, 0n, 0n, 0n], days: [] },
          today: today as LocalDate,
          contracts: [
            { ...employee, end: end as LocalDate },
            ...(hired
              ? [{ employeeId: 'e2', start: hired as LocalDate, end: null, dailyHours: 8 }]
              : []),
          ],
        }),
        rules(),
      );
    // [ended, the last of the 30 days, hired in time, hired late].
    const cases = [
      ['2026-10-15', '2026-11-14', '2026-11-14', '2026-11-15'],
      ['2026-11-30', '2026-12-30', '2026-12-30', '2026-12-31'],
      ['2026-12-20', '2027-01-19', '2027-01-19', '2027-01-20'],
    ] as const;
    const after = '2027-02-10';

    test('not replaced: profit tax from 1 January, said in both years with the D700 and its day', () => {
      for (const [end, last] of cases) {
        const left = at(2026, end, after);
        expect([left.value, String(left.exitDay)]).toEqual(['micro', last]);
        expect(left.changes).toEqual([
          expect.objectContaining({ value: 'profit', effectiveFrom: '2027-01-01' }),
        ]);
        expect(left.summary).toContain('apoi impozit pe profit din 2027-01-01');
        expect(left.lines.join('\n')).toContain(`(D700) se depune în 15 zile`);
        expect(left.lines.join('\n')).not.toContain('trimestrul 5');
        const next = at(2027, end, after);
        expect([next.value, next.changes, String(next.exitDay)]).toEqual(['profit', [], last]);
        expect(next.lines.join('\n')).toContain(`de la ${last}`);
        for (const id of [...left.clauses, ...next.clauses]) expect(clause(id)).toBeDefined();
        // While the days run nothing has changed yet.
        const waiting = at(2026, end, last);
        expect([waiting.value, waiting.changes, waiting.exitDay]).toEqual(['micro', [], undefined]);
      }
    });

    test('replaced in time: micro in both years, nothing to declare', () => {
      for (const [end, , inTime] of cases)
        for (const year of [2026, 2027]) {
          const kept = at(year, end, after, inTime);
          expect([kept.value, kept.changes, kept.exitDay]).toEqual(['micro', [], undefined]);
        }
    });

    test('replaced late but before 31 December: the exit stands, a new option is a person’s', () => {
      for (const [end, last, , late] of cases.slice(0, 2)) {
        expect(at(2026, end, after, late).changes[0]).toMatchObject({
          value: 'profit',
          effectiveFrom: '2027-01-01',
        });
        const open = at(2027, end, after, late);
        expect([open.status, String(open.exitDay)]).toEqual(['needs_evidence', last]);
        expect(open.questions[0]).toMatchObject({ kind: 'profile.fact' });
        for (const id of open.clauses) expect(clause(id)).toBeDefined();
        const profit = at(2027, end, after, late, 'profit');
        expect([profit.status, profit.value, String(profit.exitDay)]).toEqual([
          'proposed',
          'profit',
          last,
        ]);
        // Micro again from 1 January, as the person recorded it: neither year contradicts it.
        const again = at(2027, end, after, late, 'micro');
        expect([again.status, again.value]).toEqual(['proposed', 'micro']);
        expect(at(2026, end, after, late, 'micro').changes).toEqual([]);
      }
      const [end, last, , late] = cases[2];
      const over = at(2027, end, after, late);
      expect([over.value, String(over.exitDay)]).toEqual(['profit', last]);
    });

    test('a mandate keeps the condition; an earlier exit of the year comes first', () => {
      const mandate = determineIncomeTax(
        context({
          contracts: [{ ...employee, end: '2026-10-15' as LocalDate }],
          micro: books(conditions({ mandate: true })),
          today: '2026-12-31' as LocalDate,
        }),
        rules(),
      );
      expect([mandate.value, mandate.changes]).toEqual(['micro', []]);
      const crossed = determineIncomeTax(
        context({
          contracts: [{ ...employee, end: '2026-10-15' as LocalDate }],
          activity: {
            year: 2026,
            kept: true,
            quarterTurnover: [0n, lei('600000'), 0n, 0n],
            days: [
              { date: '2026-05-05' as LocalDate, exemption: 0n, vat: 0n, turnover: lei('600000') },
            ],
          },
          today: '2026-12-31' as LocalDate,
        }),
        rules(),
      );
      expect([crossed.changes.length, String(crossed.changes[0]?.effectiveFrom)]).toEqual([
        1,
        '2026-04-01',
      ]);
      expect(String(crossed.exitDay)).toBe('2026-05-05');
    });

    test('one D700, due 15 days after the last of the 30 days, whichever year is read', () => {
      const due = (from: string, to: string, end: string) =>
        closure({
          interval: { from, to } as ClosureInput['interval'],
          facts: [
            ...known.filter((item) => item.axis !== 'income_tax'),
            fact('income_tax', 'micro', '2025-01-01'),
            fact('income_tax', 'micro', '2026-01-01'),
            fact('income_tax', 'profit', '2027-01-01'),
          ],
          determinations: [2026, 2027]
            .filter((year) => from <= `${year}-12` && to >= `${year}-01`)
            .map((year) => at(year, end, after)),
        })
          .obligations.filter((item) => item.kind.startsWith('D700.micro'))
          .map((item) => `${item.kind} ${item.period} ${item.deadlinePeriod} ${item.state}`);
      const autumn = ['D700.micro_exit 2026 2026-11-14 applies'];
      expect(due('2026-10', '2026-12', '2026-10-15')).toEqual(autumn);
      expect(due('2027-01', '2027-03', '2026-10-15')).toEqual(autumn);
      expect(due('2026-10', '2027-03', '2026-10-15')).toEqual(autumn);
      expect(due('2026-07', '2026-09', '2026-10-15')).toEqual([]);
      const december = ['D700.micro_exit 2027 2027-01-19 applies'];
      expect(due('2027-01', '2027-03', '2026-12-20')).toEqual(december);
      expect(due('2026-10', '2027-03', '2026-12-20')).toEqual(december);
      expect(due('2026-10', '2026-12', '2026-12-20')).toEqual([]);
    });

    test('its D700 is listed while the next year’s conditions wait for the owner', () => {
      const unanswered = (end: string) => {
        const next = determineIncomeTax(
          context({
            year: 2027,
            facts: [...context().facts, fact('income_tax', 'micro', '2026-01-01')],
            previous: figures(2026),
            current: figures(2027),
            activity: { year: 2027, kept: true, quarterTurnover: [0n, 0n, 0n, 0n], days: [] },
            today: after as LocalDate,
            contracts: [{ ...employee, end: end as LocalDate }],
            micro: { known: false } as DeterminationContext['micro'],
          }),
          rules(),
        );
        expect([next.status, next.exitDay]).toEqual(['needs_evidence', undefined]);
        return next;
      };
      const listed = (from: string, to: string, end: string, regime?: string) => {
        const [year, next] = [at(2026, end, after), unanswered(end)];
        const inRange = from < '2027-01';
        return closure({
          interval: { from, to } as ClosureInput['interval'],
          facts: [
            ...known.filter((item) => item.axis !== 'income_tax'),
            fact('income_tax', 'micro', '2025-01-01'),
            fact('income_tax', 'micro', '2026-01-01'),
            ...(regime ? [fact('income_tax', regime, '2027-01-01')] : []),
          ],
          determinations: inRange ? [year, next] : [next],
          ...(inRange ? {} : { yearBefore: year }),
        }).obligations;
      };
      const due = (...range: Parameters<typeof listed>) =>
        listed(...range)
          .filter((item) => item.kind.startsWith('D700.micro'))
          .map((item) => `${item.kind} ${item.period} ${item.deadlinePeriod}`);
      for (const [end, period, last] of [
        ['2026-12-02', '2027', '2027-01-01'],
        ['2026-12-20', '2027', '2027-01-19'],
        ['2026-12-30', '2027', '2027-01-29'],
        ['2026-12-31', '2027', '2027-01-30'],
        ['2026-10-15', '2026', '2026-11-14'],
      ] as const) {
        const exit = [`D700.micro_exit ${period} ${last}`];
        expect(due('2027-01', '2027-03', end)).toEqual(exit);
        expect(due('2026-10', '2027-03', end)).toEqual(exit);
        // With the profit tax recorded it is still an exit of 15 days, never of 31 March.
        expect(due('2027-01', '2027-03', end, 'profit')).toEqual(exit);
        // Nor does micro recorded for the next year end it, with nobody hired by the year's end.
        expect(due('2027-01', '2027-03', end, 'micro')).toEqual(exit);
        expect(due('2026-10', '2027-03', end, 'micro')).toEqual(exit);
        // The tax of the first quarter waits for the same answer: no D100 on the micro tax yet.
        const tax = listed('2027-01', '2027-03', end, 'micro').filter(
          ({ kind }) => kind === 'D100',
        );
        expect(tax.map(({ state }) => state)).toEqual(['needs_evidence']);
        expect(tax[0]!.blockers.length).toBeGreaterThan(0);
      }
    });

    test('several contracts ended: the first day the condition fell is the one said, in any order', () => {
      const half = (id: string, end: string): Contract => ({
        ...employee,
        employeeId: id,
        dailyHours: 4,
        end: end as LocalDate,
      });
      const contracts = [half('e2', '2026-11-20'), half('e1', '2026-10-15')];
      for (const order of [contracts, [...contracts].reverse()])
        for (const year of [2026, 2027]) {
          const left = determineIncomeTax(
            context({
              year,
              facts: [...context().facts, fact('income_tax', 'micro', '2026-01-01')],
              previous: figures(year - 1),
              current: figures(year),
              activity: { year, kept: true, quarterTurnover: [0n, 0n, 0n, 0n], days: [] },
              today: after as LocalDate,
              contracts: order,
            }),
            rules(),
          );
          expect(String(left.exitDay)).toBe('2026-11-14');
          const said = left.lines.find((line) => line.startsWith('Iese din sistemul micro'))!;
          expect(said).toContain('15.10.2026');
          expect(said).not.toContain('20.11.2026');
          expect(said).not.toMatch(/\d{4}-\d{2}-\d{2}/);
        }
    });
  });

  test('a new company has the days the law gave when it was registered to hire (art. 48 alin. (3))', () => {
    const founded = (established: string, hired: string | null, today = '2026-10-30') =>
      determineIncomeTax(
        context({
          facts: [
            fact('entity.form', 'srl', established),
            fact('income_tax', 'micro', established),
          ],
          micro: books(conditions({ established })),
          today: today as LocalDate,
          contracts: hired
            ? [{ employeeId: 'e1', start: hired as LocalDate, end: null, dailyHours: 8 }]
            : [],
        }),
        rules(),
      );
    const lapse = (result: ReturnType<typeof founded>) => [
      result.status,
      result.value,
      result.changes.map((change) => String(change.effectiveFrom)),
    ];
    // From 25 February 2026: 90 days, profit tax from the quarter after the one they end in.
    expect(founded('2026-02-25', '2026-05-26').changes).toEqual([]);
    expect(lapse(founded('2026-02-25', '2026-05-27'))).toEqual([
      'proposed',
      'micro',
      ['2026-07-01'],
    ]);
    expect(founded('2026-02-25', null).versions).toContain('ro.micro.employee/2026-02-25');
    expect(founded('2026-02-25', null, '2026-05-26').status).toBe('needs_evidence');
    // Until 24 February: 30 days, profit tax from the quarter they end in.
    expect(lapse(founded('2026-02-24', '2026-03-27'))).toEqual(['proposed', 'profit', []]);
    expect(founded('2026-02-24', '2026-03-26').value).not.toBe('profit');
    expect(founded('2026-02-24', null).versions).toContain('ro.micro.employee/2026-01-01');
  });

  test('registered in December, its days to hire past the year’s end: they decide lit. g), not 31 December', () => {
    const at = (
      registered: string,
      today: string,
      hired: string | null = null,
      overrides: Partial<DeterminationContext> = {},
    ) => {
      const year = Number(today.slice(0, 4));
      return determineIncomeTax(
        context({
          year,
          facts: [fact('entity.form', 'srl', registered), fact('income_tax', 'micro', registered)],
          previous: figures(year - 1),
          current: figures(year),
          activity: { year, kept: true, quarterTurnover: [0n, 0n, 0n, 0n], days: [] },
          micro: books(conditions({ established: registered, statementsOnTime: 'not_required' })),
          today: today as LocalDate,
          contracts: hired
            ? [{ employeeId: 'e1', start: hired as LocalDate, end: null, dailyHours: 8 }]
            : [],
          ...overrides,
        }),
        rules(),
      );
    };
    // Registered on 1 December 2026: 90 days to 1 March 2027.
    const running = at('2026-12-01', '2027-01-10');
    expect([running.status, running.questions]).toEqual(['needs_evidence', []]);
    expect(running.summary).toContain('termenul de angajare se încheie la 2027-03-01');
    expect(running.summary).not.toContain('întrebați');
    const hired = at('2026-12-01', '2027-03-10', '2027-03-01');
    expect([hired.value, hired.changes]).toEqual(['micro', []]);
    const lapsed = at('2026-12-01', '2027-03-10', '2027-03-02');
    expect([lapsed.value, lapsed.changes.map((change) => String(change.effectiveFrom))]).toEqual([
      'micro',
      ['2027-04-01'],
    ]);
    expect(lapsed.lines.join('\n')).not.toContain('Îndeplinește condițiile');
    // Its days ended in 2026: 31 December decides, as for any company.
    expect(at('2026-08-01', '2027-01-10').value).toBe('profit');
    // Lit. c) stays on the previous year's turnover.
    const large = at('2026-12-01', '2027-01-10', null, {
      previous: figures(2026, { turnover: books(lei('600000.00')) }),
    });
    expect([large.value, large.summary.includes('lit. c)')]).toEqual(['profit', true]);
    // Registered in December 2025: 30 days, profit tax from the quarter they end in.
    expect(at('2025-12-15', '2026-01-10').status).toBe('needs_evidence');
    expect(at('2025-12-15', '2026-01-20', '2026-01-14').value).toBe('micro');
    expect(at('2025-12-15', '2026-01-20').value).toBe('profit');
  });

  test('an answered turnover close to the limit: the net turnover with 7411 is asked first', () => {
    const answered = (turnover: string, netTurnover?: string) =>
      determineIncomeTax(
        context({
          previous: figures(2025, {
            turnover: { known: true, value: lei(turnover), source: 'answer', ref: EVIDENCE },
            netTurnover: netTurnover
              ? { known: true, value: lei(netTurnover), source: 'answer', ref: EVIDENCE }
              : { known: false, reason: 'netTurnover', question: null },
          }),
        }),
        rules(),
      );
    const near = answered('450000.00');
    expect([near.status, near.questions]).toEqual([
      'needs_evidence',
      [
        expect.objectContaining({
          kind: 'year.figures',
          params: { year: 2025, figures: ['netTurnover'] },
        }),
      ],
    ]);
    expect(near.lines.join('\n')).toContain('7411');
    // Asked with the year's other missing figures, in one question.
    const together = {
      kind: 'year.figures' as const,
      subject: { kind: 'year' as const, id: '2025' },
      params: { year: 2025, figures: ['netTurnover', 'totalAssets'] },
    };
    const joined = determineIncomeTax(
      context({
        previous: figures(2025, {
          turnover: { known: true, value: lei('450000.00'), source: 'answer', ref: EVIDENCE },
          netTurnover: { known: false, reason: 'netTurnover', question: together },
        }),
      }),
      rules(),
    );
    expect(joined.questions).toEqual([together]);
    expect(answered('450000.00', '450000.00').value).toBe('micro');
    expect(answered('300000.00').value).toBe('micro');
  });

  test('nobody hired in time and the choice unrecorded: the summary does not say the conditions are met', () => {
    const result = determineIncomeTax(
      context({
        facts: [fact('entity.form', 'srl', '2026-02-25')],
        micro: books(conditions({ established: '2026-02-25' })),
        contracts: [],
      }),
      rules(),
    );
    expect(result.status).toBe('needs_evidence');
    expect(result.lines.join('\n')).toContain('Lit. g): NEÎNDEPLINITĂ');
    expect(result.summary).not.toContain('îndeplinește condițiile');
    expect(result.summary).toContain('impozit pe profit din 2026-07-01');
  });

  test('the employee not replaced: the quarter the contract ended in until OUG nr. 8/2026, the next one after', () => {
    const left = (end: string, facts: ProfileFact[] = []) =>
      determineIncomeTax(
        context({
          contracts: [{ ...employee, end: end as LocalDate }],
          facts: [...context().facts, ...facts],
        }),
        rules(),
      );
    const from = (result: ReturnType<typeof left>) =>
      result.changes.map((change) => String(change.effectiveFrom));
    // The 30 days over by 24 February 2026: art. 52 alin. (2) as it read then.
    expect(from(left('2026-01-10'))).toEqual(['2026-01-01']);
    expect(from(left('2026-01-25'))).toEqual(['2026-01-01']);
    // From 25 February: art. 52 alin. (3) in its new wording.
    expect(from(left('2026-02-25'))).toEqual(['2026-04-01']);
    // Ended before, the days over after: both readings, and a person records the one that counts.
    for (const day of ['2026-01-26', '2026-02-24']) {
      const open = left(day);
      expect(open.status).toBe('needs_evidence');
      expect(open.summary).toContain('din 2026-01-01');
      expect(open.summary).toContain('din 2026-04-01');
      expect(open.questions[0]).toMatchObject({ kind: 'profile.fact' });
      for (const id of open.clauses) expect(clause(id)).toBeDefined();
    }
    for (const day of ['2026-01-01', '2026-04-01'])
      expect(from(left('2026-02-10', [fact('income_tax', 'profit', day)]))).toEqual([day]);
  });

  test('a linked individual enterprise on a norm adds a quarter of its norm per quarter', () => {
    const answer = conditions({
      linked: [
        {
          name: 'PFA Ion',
          relation: 'd',
          basis: 'norma',
          previousYear: '40000.00',
          currentYear: { throughQuarter: 4, amount: '40000.00' },
        },
      ],
    });
    // Own turnover 480.000 lei by Q3; the norm adds 3 × 10.000 lei: 510.000 lei > 508.000 lei.
    const result = determineIncomeTax(
      context({
        micro: books(answer),
        activity: {
          year: 2026,
          kept: true,
          quarterTurnover: [lei('160000'), lei('160000'), lei('160000'), 0n],
          days: [],
        },
      }),
      rules(),
    );
    expect(result.changes[0]).toMatchObject({ effectiveFrom: '2026-07-01' });
  });

  test('an excluded activity started, or the shareholders choosing it to leave: profit from that quarter', () => {
    const exit = (overrides: Partial<MicroConditionsAnswer>) =>
      determineIncomeTax(context({ micro: books(conditions(overrides)) }), rules());
    // Art. 52 alin. (4) and (7): the quarter it happened in.
    expect(exit({ excludedActivityFrom: '2026-05-10' }).changes[0]).toMatchObject({
      value: 'profit',
      effectiveFrom: '2026-04-01',
    });
    const holdings = exit({ shareholdersExitFrom: '2026-08-01' });
    expect(holdings.changes[0]).toMatchObject({ value: 'profit', effectiveFrom: '2026-07-01' });
    expect(holdings.clauses).toContain('ANAF/Cod-fiscal-consolidat:art.52(4),(6)-(7)');
  });

  test('a PFA is not a micro-enterprise; a year before the rule is a RULE_GAP', () => {
    expect(
      determineIncomeTax(context({ facts: [fact('entity.form', 'pfa', '2020-01-01')] }), rules())
        .status,
    ).toBe('not_applicable');
    expect(determineIncomeTax(context({ year: 2025 }), rules()).status).toBe('rule_gap');
  });
});

describe('VAT period and D112 period', () => {
  test('quarterly VAT under 100.000 € and without EU goods; monthly above or with them', () => {
    expect(determineVatPeriod(context(), rules())).toMatchObject({
      status: 'proposed',
      value: 'quarterly',
    });
    expect(
      determineVatPeriod(
        context({ previous: figures(2025, { vatTurnover: books(lei('508000.01')) }) }),
        rules(),
      ).value,
    ).toBe('monthly');
    expect(
      determineVatPeriod(
        context({ previous: figures(2025, { euGoodsAcquisitions: books(true) }) }),
        rules(),
      ).value,
    ).toBe('monthly');
    // Registered during the year: the turnover before registration, recalculated for a whole
    // year (art. 322 alin. (4)); none here, so quarterly from the registration.
    const registered = determineVatPeriod(
      context({
        facts: [
          fact('entity.form', 'srl', '2020-01-01'),
          fact('vat.status', 'non_vat', '2020-01-01'),
          fact('vat.status', 'normal_vat', '2026-05-01'),
        ],
      }),
      rules(),
    );
    expect(registered).toMatchObject({
      status: 'proposed',
      value: 'quarterly',
      effectiveFrom: '2026-05-01',
    });
  });

  test('D112: quarterly for a micro-enterprise under 3 employees on average, monthly at 3', () => {
    const facts = [...context().facts, fact('income_tax', 'micro', '2026-01-01')];
    expect(determinePayrollPeriod(context({ facts }), rules()).value).toBe('quarterly');
    expect(
      determinePayrollPeriod(
        context({ facts, previous: figures(2025, { averageEmployeesD112: books('3.00') }) }),
        rules(),
      ).value,
    ).toBe('monthly');
    // A profit-tax payer also needs total revenues of at most 100.000 €.
    const profit = [...context().facts, fact('income_tax', 'profit', '2026-01-01')];
    expect(
      determinePayrollPeriod(
        context({ facts: profit, previous: figures(2025, { totalRevenue: books(lei('600000')) }) }),
        rules(),
      ).value,
    ).toBe('monthly');
    // The regime of the year not recorded yet: it depends on it.
    expect(determinePayrollPeriod(context(), rules())).toMatchObject({
      status: 'needs_evidence',
      dependsOn: ['income_tax'],
    });
    // A PFA with employees: quarterly (art. 80 alin. (2) lit. d)).
    expect(
      determinePayrollPeriod(
        context({ facts: [fact('entity.form', 'pfa', '2020-01-01')] }),
        rules(),
      ).value,
    ).toBe('quarterly');
  });
});

describe('size category over two years', () => {
  const small = {
    totalAssets: books(lei('3000000')),
    netTurnover: books(lei('5000000')),
    averageEmployees: books('8.00'),
  };
  const large = {
    totalAssets: books(lei('30000000')),
    netTurnover: books(lei('60000000')),
    averageEmployees: books('60.00'),
  };
  const year = (
    previousCategory: string,
    before: Partial<YearFigures>,
    now: Partial<YearFigures>,
    today = '2027-02-01',
  ) =>
    determineSizeCategory(
      context({
        facts: [...context().facts, fact('size.category', previousCategory, '2025-01-01')],
        previous: figures(2025, before),
        current: figures(2026, now),
        today: today as LocalDate,
      }),
      rules(),
    );

  test('a microentity stays one unless both years exceed two criteria', () => {
    expect(year('micro', {}, small).value).toBe('micro');
    expect(year('micro', small, {}).value).toBe('micro');
    expect(year('micro', small, small).value).toBe('small');
    // Before the year ends, a crossing year before needs the year's figures.
    expect(year('micro', small, small, '2026-10-30').status).toBe('needs_evidence');
    // Without a crossing, the category is known before the year ends.
    expect(year('micro', {}, {}, '2026-10-30').value).toBe('micro');
  });

  test('two categories up in one year moves one step: to the lower of the two', () => {
    expect(nextCategory('micro', 'medium_large', 'small')).toBe('small');
    expect(nextCategory('small', 'micro', 'micro')).toBe('micro');
    expect(year('small', small, large).value).toBe('small');
  });

  test('medium or large, and the audit, are UNSUPPORTED', () => {
    const result = year('small', large, large);
    expect(result.status).toBe('unsupported');
    expect(result.unsupported?.trigger).toBe('AUDIT_REQUIRED');
    const audit = {
      totalAssets: books(lei('17000000')),
      netTurnover: books(lei('33000000')),
      averageEmployees: books('20.00'),
    };
    expect(year('small', audit, audit).unsupported?.trigger).toBe('AUDIT_REQUIRED');
  });

  test('the previous category unknown: asked, never assumed', () => {
    const result = determineSizeCategory(context(), rules());
    expect(result.status).toBe('needs_evidence');
    expect(result.questions[0]).toMatchObject({ subject: { id: 'size.category/2025' } });
  });
});

describe('VAT thresholds', () => {
  const nonPayer = [
    fact('entity.form', 'srl', '2020-01-01'),
    fact('vat.status', 'non_vat', '2020-01-01'),
  ];
  const days = [
    { date: '2026-03-10' as LocalDate, exemption: lei('200000'), vat: 0n },
    { date: '2026-09-15' as LocalDate, exemption: lei('150000'), vat: 0n },
    { date: '2026-10-05' as LocalDate, exemption: lei('50000'), vat: 0n },
  ];
  test('art. 310: the day the threshold is crossed, registration due and valid from then', () => {
    const result = determineVatThreshold(
      context({
        facts: nonPayer,
        activity: { year: 2026, kept: true, quarterTurnover: [0n, 0n, 0n, 0n], days },
      }),
      rules(),
    );
    expect(result).toMatchObject({
      status: 'proposed',
      value: 'under',
      changes: [{ value: 'exceeded', effectiveFrom: '2026-10-05' }],
      unsupported: null,
    });
    expect(result.inputs.crossed).toBe('2026-10-05');
    expect(
      determineVatThreshold(
        context({
          facts: nonPayer,
          activity: {
            year: 2026,
            kept: true,
            quarterTurnover: [0n, 0n, 0n, 0n],
            days: days.slice(0, 2),
          },
        }),
        rules(),
      ).value,
    ).toBe('under');
  });

  test('watches report the threshold at 80% and over', () => {
    const at88 = thresholdWatches(
      context({
        facts: nonPayer,
        activity: {
          year: 2026,
          kept: true,
          quarterTurnover: [0n, 0n, 0n, 0n],
          days: days.slice(0, 2),
        },
      }),
      rules(),
    );
    expect(at88).toEqual([
      expect.objectContaining({ key: 'ro.vat.exemption.threshold', percent: 88 }),
    ]);
    expect(thresholdWatches(context({ facts: nonPayer }), rules())).toEqual([]);
  });

  test('VAT on collection: ineligible above the ceiling the year before; exit after the next period', () => {
    const cash = [
      ...context().facts,
      fact('vat.cash', 'yes', '2025-01-01'),
      fact('vat.period', 'monthly', '2026-01-01'),
    ];
    expect(
      determineCashVat(
        context({
          facts: cash,
          previous: figures(2025, {
            vatTurnover: books(lei('5000000.01')),
            vatDays: [{ date: '2025-06-20' as LocalDate, vat: lei('5000000.01') }],
          }),
        }),
        rules(),
      ),
    ).toMatchObject({ status: 'proposed', value: 'no' });
    const crossing = determineCashVat(
      context({
        facts: cash,
        activity: {
          year: 2026,
          kept: true,
          quarterTurnover: [0n, 0n, 0n, 0n],
          days: [{ date: '2026-06-20' as LocalDate, exemption: 0n, vat: lei('5000000.01') }],
        },
      }),
      rules(),
    );
    expect(crossing.value).toBe('yes');
    expect(crossing.changes).toEqual([
      expect.objectContaining({ value: 'no', effectiveFrom: '2026-08-01' }),
    ]);
  });

  test('VAT on collection: the year before is tested against its own ceiling (art. 282 alin. (3^1) lit. a))', () => {
    const at = (year: number, turnover: string) =>
      determineCashVat(
        context({
          year,
          facts: [...context().facts, fact('vat.cash', 'yes', '2025-01-01')],
          previous: figures(year - 1, {
            vatTurnover: books(lei(turnover)),
            vatDays: [{ date: `${year - 1}-06-20` as LocalDate, vat: lei(turnover) }],
          }),
          activity: { year, kept: true, quarterTurnover: [0n, 0n, 0n, 0n], days: [] },
        }),
        rules(),
      );
    // 2025's turnover against 4.500.000 lei, not the 5.000.000 lei of March 2026.
    expect(at(2026, '4500000')).toMatchObject({ value: 'yes' });
    expect(at(2026, '4500000.01')).toMatchObject({ value: 'no', effectiveFrom: '2026-01-01' });
    // 2026's against 5.000.000 lei, not 2027's 5.500.000.
    expect(at(2027, '5000000')).toMatchObject({ value: 'yes' });
    expect(at(2027, '5000000.01')).toMatchObject({ value: 'no', effectiveFrom: '2027-01-01' });
    // 2027's against 5.500.000 lei: a determination of 2028 reads no version past 2027's.
    expect(at(2028, '5500000.01')).toMatchObject({ value: 'no', effectiveFrom: '2028-01-01' });
  });

  test('VAT on collection: past the ceiling in the last period of the year, yes until the end of the next one (art. 282 alin. (5))', () => {
    const at = (date: string | null, period: string | null, recorded = 'yes') =>
      determineCashVat(
        context({
          year: 2027,
          facts: [
            ...context().facts,
            fact('vat.cash', recorded, '2025-01-01'),
            ...(period ? [fact('vat.period', period, '2026-01-01')] : []),
          ],
          previous: figures(2026, {
            vatTurnover: books(lei('5000000.01')),
            ...(date
              ? {
                  vatDays: [
                    { date: '2026-03-10' as LocalDate, vat: lei('1000000') },
                    { date: date as LocalDate, vat: lei('4000000.01') },
                  ],
                }
              : {}),
          }),
          activity: { year: 2027, kept: true, quarterTurnover: [0n, 0n, 0n, 0n], days: [] },
        }),
        rules(),
      );
    const until = {
      status: 'proposed',
      value: 'yes',
      effectiveFrom: '2027-01-01',
      changes: [{ value: 'no', effectiveFrom: '2027-02-01' }],
    };
    expect(at('2026-12-15', 'monthly')).toMatchObject(until);
    expect(at('2026-12-15', 'monthly').clauses).toContain(
      'ANAF/Cod-fiscal-consolidat:norme.art.282.pct.26(5)',
    );
    // December is in the last period whatever its length; October only of a quarter. The next
    // period is January: past the ceiling the year's returns are monthly.
    expect(at('2026-12-15', null)).toMatchObject(until);
    expect(at('2026-10-15', 'quarterly')).toMatchObject(until);
    // An earlier period: the system ended within 2026.
    const no = { status: 'proposed', value: 'no', effectiveFrom: '2027-01-01', changes: [] };
    expect(at('2026-11-15', 'monthly')).toMatchObject(no);
    expect(at('2026-09-15', 'quarterly')).toMatchObject(no);
    expect(at('2026-12-15', 'monthly', 'no')).toMatchObject(no);
    // What decides and is not known is asked, never presumed.
    expect(at('2026-10-15', null)).toMatchObject({
      status: 'needs_evidence',
      questions: [{ subject: { id: 'vat.period/2026' } }],
    });
    expect(at(null, 'monthly')).toMatchObject({
      status: 'needs_evidence',
      questions: [{ kind: 'year.figures', params: { year: 2026, figures: ['cashVatCeilingDay'] } }],
    });
  });

  test('VAT on collection: past the ceiling in the last quarter, out from 1 February', () => {
    const passed = determineCashVat(
      context({
        facts: [
          ...context().facts,
          fact('vat.cash', 'yes', '2025-01-01'),
          fact('vat.period', 'quarterly', '2026-01-01'),
        ],
        activity: {
          year: 2026,
          kept: true,
          quarterTurnover: [0n, 0n, 0n, 0n],
          days: [{ date: '2026-11-20' as LocalDate, exemption: 0n, vat: lei('5000000.01') }],
        },
      }),
      rules(),
    );
    expect(passed.changes).toEqual([
      expect.objectContaining({ value: 'no', effectiveFrom: '2027-02-01' }),
    ]);
  });

  test('VAT on collection: the period in force the day the ceiling is passed decides, in both years', () => {
    // Quarterly from January, monthly from July: past the ceiling on 20 November, the system ends
    // with December.
    const facts = [
      ...context().facts,
      fact('vat.cash', 'yes', '2025-01-01'),
      fact('vat.period', 'quarterly', '2026-01-01'),
      fact('vat.period', 'monthly', '2026-07-01'),
    ];
    const day = { date: '2026-11-20' as LocalDate, vat: lei('5000000.01') };
    const during = determineCashVat(
      context({
        facts,
        activity: {
          year: 2026,
          kept: true,
          quarterTurnover: [0n, 0n, 0n, 0n],
          days: [{ ...day, exemption: 0n }],
        },
      }),
      rules(),
    );
    expect(during.changes).toEqual([
      expect.objectContaining({ value: 'no', effectiveFrom: '2027-01-01' }),
    ]);
    const after = determineCashVat(
      context({
        year: 2027,
        facts,
        previous: figures(2026, { vatTurnover: books(day.vat), vatDays: [day] }),
        activity: { year: 2027, kept: true, quarterTurnover: [0n, 0n, 0n, 0n], days: [] },
      }),
      rules(),
    );
    expect(after).toMatchObject({ value: 'no', effectiveFrom: '2027-01-01', changes: [] });
  });

  test('VAT on collection: past 4.500.000 lei in January or February 2026 the company stays in (OUG 8/2026 art. 9)', () => {
    const crossing = (date: string, vat: string) =>
      determineCashVat(
        context({
          facts: [
            ...context().facts,
            fact('vat.cash', 'yes', '2025-01-01'),
            fact('vat.period', 'monthly', '2026-01-01'),
          ],
          activity: {
            year: 2026,
            kept: true,
            quarterTurnover: [0n, 0n, 0n, 0n],
            days: [{ date: date as LocalDate, exemption: 0n, vat: lei(vat) }],
          },
        }),
        rules(),
      );
    const stays = crossing('2026-02-10', '5000000');
    expect(stays.changes).toEqual([]);
    expect(stays.clauses).toContain('OUG8/2026:art.9');
    for (const id of stays.clauses) expect(clause(id)).toBeDefined();
    expect(crossing('2026-01-20', '5000000.01').changes).toEqual([
      expect.objectContaining({ value: 'no', effectiveFrom: '2026-03-01' }),
    ]);
  });
});

// ---------------------------------------------------------------------------------------------

const noBooks: ClosureBooks = {
  firstDay: '2026-01-01',
  financialYearEnds: ['2026-12-31'],
  employmentMonths: [],
  payrollEventMonths: [],
  euServiceMonths: [],
  dividendMonths: [],
  foreignPurchases: [],
  stockMonths: [],
  sponsorshipMonths: [],
  payrollWithoutContractMonths: [],
  incomeSources: [],
  assetYears: [],
};
/** `ro.d406.start` for every month of 2025–2026, as the engine reads it. */
const d406Start = d406StartOf(
  rules(),
  [2025, 2026].flatMap((year) =>
    Array.from({ length: 12 }, (_, index) => `${year}-${String(index + 1).padStart(2, '0')}`),
  ),
);
/** A non-VAT services SRL on micro tax, no employees, with every fact known. */
const known = [
  fact('entity.form', 'srl', '2020-01-01'),
  fact('vat.status', 'non_vat', '2020-01-01'),
  fact('vat.eu', 'none', '2020-01-01'),
  fact('employer', 'no', '2020-01-01'),
  fact('income_tax', 'micro', '2026-01-01'),
  fact('size.category', 'micro', '2026-01-01'),
  fact('activity.goods', 'no', '2020-01-01'),
  fact('regime.excluded', 'none', '2020-01-01'),
];
function closure(overrides: Partial<ClosureInput> = {}, determinationFacts = known) {
  const facts = overrides.facts ?? determinationFacts;
  return evaluateClosure({
    interval: { from: '2026-07', to: '2026-12' },
    facts,
    determinations: determineYear(
      context({
        facts,
        micro: books(conditions()),
        previous: figures(2025),
        contracts: [{ ...employee, dailyHours: 0 }],
        today: '2026-10-30' as LocalDate,
      }),
      rules(),
    ).filter((item) => item.axis !== 'income_tax'),
    confirmed: {},
    books: noBooks,
    d406Start,
    ...overrides,
  });
}
const lines = (result: ReturnType<typeof evaluateClosure>) =>
  result.obligations.map((item) => `${item.kind} ${item.period} ${item.state}`);

describe('obligation closure', () => {
  test('everything known and covered: ELIGIBLE, each return with its rule and facts', () => {
    const result = closure();
    expect(result.status).toBe('ELIGIBLE');
    expect(lines(result)).toEqual([
      'D100 2026-09 applies',
      'D406 2026-Q3 applies',
      'D100 2026-12 applies',
      'D406 2026-Q4 applies',
      'S1005 2026 applies',
    ]);
    const d406 = result.obligations[1]!;
    expect(d406.rule).toBe('obligation.d406@2026-09');
    expect(d406.facts).toEqual([
      'vat@2026-09=non_vat (fapt vat.status)',
      'vatPeriod@2026-09=none (neplătitor de TVA)',
      'form@2026-09=srl (fapt entity.form)',
      'd406Begun@2026-09=yes (toate categoriile de contribuabili, de la 2025-01-01 (anexa nr. 5 pct. 1.1 lit. d)–g)))',
    ]);
    expect(d406.clauses).toEqual(['OPANAF1783/2021:anexa4.pct.1-4', 'OPANAF407/2025:anexa5.pct.4']);
    expect(result.trace.length).toBeGreaterThan(0);
    // Every clause a rule cites is registered.
    for (const rule of closureRules({
      interval: { from: '2026-01', to: '2026-12' },
      facts: known,
      determinations: [],
      confirmed: {},
      books: {
        ...noBooks,
        euServiceMonths: ['2026-03'],
        dividendMonths: ['2026-04'],
        foreignPurchases: [{ month: '2026-05', documentId: 'd', country: 'IE' }],
        assetYears: ['2026'],
      },
      d406Start,
    }))
      for (const id of rule.clauses) expect(clause(id)).toBeDefined();
  });

  test("CONFORMANCE: a non-VAT company's Irish software purchase is UNSUPPORTED, with its invoice", () => {
    const result = closure({
      books: {
        ...noBooks,
        foreignPurchases: [{ month: '2026-08', documentId: 'invoice-ie', country: 'IE' }],
      },
    });
    expect(result.status).toBe('UNSUPPORTED');
    expect(result.unsupported).toEqual([
      expect.objectContaining({
        trigger: 'FOREIGN_SERVICE_PURCHASE',
        missingCapabilities: ['FOREIGN_PURCHASE_TREATMENT'],
        evidenceIds: ['invoice-ie'],
      }),
    ]);
  });

  test('CONFORMANCE: a VAT-ceiling transition fails closed', () => {
    // Art. 310: a non-payer crossing the threshold.
    const crossing = determineVatThreshold(
      context({
        facts: known,
        activity: {
          year: 2026,
          kept: true,
          quarterTurnover: [0n, 0n, 0n, 0n],
          days: [{ date: '2026-08-03' as LocalDate, exemption: lei('400000'), vat: 0n }],
        },
      }),
      rules(),
    );
    // Registration is due from the crossing day: the returns wait on it, asked.
    const result = closure({ determinations: [crossing] });
    expect(result.status).toBe('NEEDS_EVIDENCE');
    expect(result.needs).toContainEqual(
      expect.objectContaining({
        code: 'DETERMINATION_CONFLICT',
        fact: 'vat.status',
        question: expect.objectContaining({ params: { axis: 'vat.status', from: '2026-08-03' } }),
      }),
    );
    // VAT on collection: the ceiling crossed while the recorded regime stays on it.
    const payer = [
      ...known.filter((item) => !item.axis.startsWith('vat.')),
      fact('vat.status', 'normal_vat', '2020-01-01'),
      fact('vat.period', 'monthly', '2026-01-01'),
      fact('vat.cash', 'yes', '2025-01-01'),
    ];
    const cash = determineCashVat(
      context({
        facts: payer,
        activity: {
          year: 2026,
          kept: true,
          quarterTurnover: [0n, 0n, 0n, 0n],
          days: [{ date: '2026-08-03' as LocalDate, exemption: 0n, vat: lei('5000001') }],
        },
      }),
      rules(),
    );
    const vatPeriod = determineVatPeriod(
      context({ facts: payer, previous: figures(2025, { vatTurnover: books(lei('600000')) }) }),
      rules(),
    );
    const transition = closure({ facts: payer, determinations: [cash, vatPeriod] });
    expect(transition.status).toBe('NEEDS_EVIDENCE');
    expect(transition.needs).toContainEqual(
      expect.objectContaining({
        code: 'DETERMINATION_CONFLICT',
        fact: 'vat.cash/2026',
        question: expect.objectContaining({ kind: 'determination.confirm' }),
      }),
    );
  });

  test('CONFORMANCE: no normal VAT, yet D406 applies; unknown VAT blocks it, never drops it', () => {
    expect(lines(closure())).toContain('D406 2026-Q3 applies');
    const facts = known.filter((item) => item.axis !== 'vat.status');
    const result = closure({ facts });
    expect(result.status).toBe('NEEDS_EVIDENCE');
    expect(lines(result)).toContain('D406 2026-07 needs_evidence');
    expect(result.needs).toContainEqual(
      expect.objectContaining({
        code: 'FACT_UNKNOWN',
        fact: 'vat.status',
        question: {
          kind: 'profile.fact',
          subject: { kind: 'profile', id: 'vat.status' },
          params: { axis: 'vat.status' },
        },
      }),
    );
  });

  test('CONFORMANCE: payroll-type remuneration of the administrator without employees is UNSUPPORTED', () => {
    const result = closure({ books: { ...noBooks, payrollWithoutContractMonths: ['2026-09'] } });
    expect(result.status).toBe('UNSUPPORTED');
    expect(result.unsupported[0]).toMatchObject({ trigger: 'PAYROLL_WITHOUT_EMPLOYEES' });
  });

  test('CONFORMANCE: sponsorship triggers the credit and D107, UNSUPPORTED', () => {
    const result = closure({ books: { ...noBooks, sponsorshipMonths: ['2026-11'] } });
    expect(result.unsupported.map((item) => item.trigger)).toEqual(['SPONSORSHIP']);
  });

  test('every unknown material fact is a need naming its question; known uncovered cases win', () => {
    const result = closure({ facts: [] });
    expect(result.status).toBe('NEEDS_EVIDENCE');
    expect(result.needs.map((need) => need.fact).sort()).toEqual([
      'activity.goods',
      'employer',
      'entity.form',
      'regime.excluded',
      'vat.status',
    ]);
    // The form unknown: a company's statements wait on it; an individual's D212 is not listed.
    expect(lines(result)).toContain('S1005 2026 needs_evidence');
    expect(lines(result).filter((line) => /^D2(12|04) /.test(line))).toEqual([]);
    // Goods (G1): the stock register's written policies are asked for; once recorded they are
    // covered, but for the retail price method.
    const withGoods = [
      ...known.filter((item) => item.axis !== 'regime.excluded'),
      fact('activity.goods', 'yes', '2026-01-01'),
    ];
    const goods = closure({ facts: withGoods });
    expect(goods.status).toBe('NEEDS_EVIDENCE');
    expect(goods.needs.map((need) => need.fact).sort()).toEqual([
      'policy.stock.inventory',
      'policy.stock.negative',
      'policy.stock.valuation',
      'regime.excluded',
      // A company with goods is asked about the import scheme (V4).
      'vat.ioss/2026',
    ]);
    const policies = [
      fact('policy.stock.valuation', 'fifo', '2026-01-01'),
      fact('policy.stock.inventory', 'permanent', '2026-01-01'),
      fact('policy.stock.negative', 'refuse', '2026-01-01'),
      fact('regime.excluded', 'none', '2026-01-01'),
      fact('vat.ioss', 'none', '2026-01-01'),
    ];
    expect(closure({ facts: [...withGoods, ...policies] }).unsupported).toEqual([]);
    // Goods at their retail price (G2): covered on the perpetual inventory, without the cost
    // method's policies; with the intermittent one the method does not apply (pct. 291 alin. (5)).
    const retailFacts = [
      ...withGoods,
      fact('policy.stock.inventory', 'permanent', '2026-01-01'),
      fact('regime.excluded', 'none', '2026-01-01'),
      fact('vat.ioss', 'none', '2026-01-01'),
      fact('policy.stock.retail', 'retail', '2026-01-01'),
    ];
    const retail = closure({ facts: retailFacts });
    expect(retail.unsupported).toEqual([]);
    expect(retail.needs.map((need) => need.fact)).not.toContain('policy.stock.valuation');
    // A warehouse kept at cost by its own fact (`policy.stock.retail.<id>`) needs the cost
    // method's policies, asked once for every such warehouse; one at retail price does not.
    const depot = fact(
      'policy.stock.retail.00000000-0000-4000-8000-0000000000d1',
      'cost',
      '2026-01-01',
    );
    const mixed = closure({
      facts: [
        ...retailFacts,
        depot,
        fact('policy.stock.retail.00000000-0000-4000-8000-0000000000d2', 'cost', '2026-03-01'),
        fact('policy.stock.retail.00000000-0000-4000-8000-0000000000d3', 'retail', '2026-01-01'),
      ],
    });
    expect(mixed.needs.map((need) => need.id)).toEqual([
      'profile.fact|profile:policy.stock.valuation',
      'profile.fact|profile:policy.stock.negative',
    ]);
    expect(mixed.needs[0]!.message).toContain('2 gestiuni sunt ținute la cost');
    expect(closure({ facts: [...retailFacts, depot, ...policies.slice(0, 3)] }).needs).toEqual([]);
    // A company at cost whose shop's warehouse keeps the retail price: not with the intermittent
    // inventory either.
    const shopAtRetail = closure({
      facts: [
        ...withGoods,
        ...policies,
        fact('policy.stock.retail.00000000-0000-4000-8000-0000000000d3', 'retail', '2026-01-01'),
        fact('policy.stock.inventory', 'intermittent', '2026-02-01'),
      ],
    });
    expect(shopAtRetail.unsupported.map((item) => item.trigger)).toEqual(['RETAIL_INTERMITTENT']);
    const intermittent = closure({
      facts: [...retailFacts, fact('policy.stock.inventory', 'intermittent', '2026-02-01')],
    });
    expect(intermittent.status).toBe('UNSUPPORTED');
    expect(intermittent.unsupported.map((item) => item.trigger)).toEqual(['RETAIL_INTERMITTENT']);
    // Production (G4): covered once its cost method is recorded, on the perpetual inventory.
    const producing = { ...noBooks, productionMonths: ['2026-09'] };
    const manufacturer = closure({ facts: [...withGoods, ...policies], books: producing });
    expect(manufacturer.needs.map((need) => need.fact)).toEqual(['policy.production.cost']);
    const costed = closure({
      facts: [...withGoods, ...policies, fact('policy.production.cost', 'standard', '2026-01-01')],
      books: producing,
    });
    expect([costed.needs, costed.unsupported]).toEqual([[], []]);
    const counted = closure({
      facts: [
        ...withGoods,
        ...policies,
        fact('policy.production.cost', 'standard', '2026-01-01'),
        fact('policy.stock.inventory', 'intermittent', '2026-02-01'),
      ],
      books: producing,
    });
    expect(counted.unsupported.map((item) => item.trigger)).toEqual(['PRODUCTION_INTERMITTENT']);
  });

  test('a yearly determination missing, or contradicted by the books, blocks what depends on it', () => {
    const facts = known.filter((item) => item.axis !== 'income_tax');
    const missing = closure({ facts });
    expect(lines(missing)).toContain('D100 2026-09 needs_evidence');
    expect(missing.needs.find((need) => need.fact === 'income_tax/2026')).toMatchObject({
      code: 'DETERMINATION_MISSING',
      question: { kind: 'profile.fact', subject: { id: 'income_tax/2026' } },
    });
    // A fact carried from 2025 is not the 2026 determination.
    const carried = closure({ facts: [...facts, fact('income_tax', 'micro', '2025-01-01')] });
    expect(carried.needs.map((need) => need.fact)).toContain('income_tax/2026');
  });

  test('profit tax: D100 for quarters I–III and D101 for the year, once the system is known', () => {
    const facts = [
      ...known.filter((item) => item.axis !== 'income_tax'),
      fact('income_tax', 'profit', '2026-01-01'),
    ];
    // Not after a micro year: the quarterly system (art. 41 alin. (1)) or the option for the
    // annual one is the company's fact.
    const unknown = closure({ facts });
    expect(unknown.status).toBe('NEEDS_EVIDENCE');
    expect(lines(unknown)).toEqual(
      expect.arrayContaining(['D100 2026-09 needs_evidence', 'D101 2026 needs_evidence']),
    );
    expect(unknown.needs.find((need) => need.fact === 'profit.system')).toMatchObject({
      code: 'FACT_UNKNOWN',
      question: { kind: 'profile.fact', subject: { id: 'profit.system' } },
    });
    const quarterly = closure({
      facts: [...facts, fact('profit.system', 'quarterly', '2026-01-01')],
    });
    expect(quarterly.status).toBe('ELIGIBLE');
    expect(lines(quarterly)).toEqual(
      expect.arrayContaining(['D100 2026-09 applies', 'D101 2026 applies']),
    );
    expect(quarterly.obligations.find((item) => item.kind === 'D101')).toMatchObject({
      deadline: 'D101',
      period: '2026',
    });
    expect(quarterly.obligations.find((item) => item.kind === 'D100')?.deadline).toBe(
      'D100.profit',
    );
    const annual = closure({ facts: [...facts, fact('profit.system', 'annual', '2026-01-01')] });
    expect(annual.unsupported.map((item) => item.trigger)).toEqual(['PROFIT_ANNUAL_SYSTEM']);
  });

  test('leaving micro in the year: micro D100 before, D101 for the rest, and the D700 that declares it', () => {
    const exit = closure({
      facts: [...known, fact('income_tax', 'profit', '2026-10-01')],
      microExitDays: { '2026-10-01': '2026-10-20' },
    });
    expect(exit.status).toBe('ELIGIBLE');
    expect(lines(exit)).toEqual(
      expect.arrayContaining([
        'D100 2026-09 applies',
        'D101 2026 applies',
        'D700.micro_exit 2026 applies',
      ]),
    );
    expect(exit.obligations.find((item) => item.kind === 'D100')?.deadline).toBe('D100.micro');
    expect(exit.obligations.find((item) => item.kind === 'D700.micro_exit')).toMatchObject({
      deadline: 'D700.micro_exit',
      // No computation of the exit: counted from the day a person gave.
      deadlinePeriod: '2026-10-20',
      rule: 'scope.income_tax.transition@2026',
    });
    // Nobody gave it: asked, without a deadline, never counted from the quarter's first day.
    const undated = closure({ facts: [...known, fact('income_tax', 'profit', '2026-10-01')] });
    expect(undated.obligations.find((item) => item.kind === 'D700.micro_exit')).toMatchObject({
      deadline: null,
      deadlinePeriod: null,
      state: 'needs_evidence',
      blockers: ['micro.exitDay|year:2026'],
    });
    expect(undated.needs.find((need) => need.id === 'micro.exitDay|year:2026')?.question).toEqual({
      kind: 'micro.exitDay',
      subject: { kind: 'year', id: '2026' },
      params: { year: 2026, from: '2026-10-01' },
    });
    const computed = determineIncomeTax(
      context({
        activity: {
          year: 2026,
          kept: true,
          quarterTurnover: [0n, 0n, 0n, lei('600000')],
          days: [
            {
              date: '2026-10-12' as LocalDate,
              exemption: 0n,
              vat: 0n,
              turnover: lei('600000'),
            },
          ],
        },
      }),
      rules(),
    );
    const dated = closure({
      facts: [...known, fact('income_tax', 'profit', '2026-10-01')],
      determinations: [computed],
    }).obligations.find((item) => item.kind === 'D700.micro_exit');
    expect(dated?.deadlinePeriod).toBe('2026-10-12');
    expect(dated?.facts.at(-1)).toContain('2026-10-12');
    // The day the books give for the recorded quarter serves while the computation waits.
    const waiting = closure({
      facts: [...known, fact('income_tax', 'profit', '2026-10-01')],
      determinations: [{ ...computed, status: 'needs_evidence', value: null, changes: [] }],
    }).obligations.find((item) => item.kind === 'D700.micro_exit');
    expect(waiting?.deadlinePeriod).toBe('2026-10-12');
    // Another quarter's day is not this exit's.
    const other = closure({
      interval: { from: '2026-04', to: '2026-12' },
      facts: [...known, fact('income_tax', 'profit', '2026-07-01')],
      determinations: [{ ...computed, status: 'needs_evidence', value: null, changes: [] }],
    }).obligations.find((item) => item.kind === 'D700.micro_exit');
    expect(other).toMatchObject({ deadlinePeriod: null, blockers: ['micro.exitDay|year:2026'] });
    expect(exit.unsupported).toEqual([]);
  });

  /** A company on the micro regime since 2025 that crosses the limit on a day of 2026. */
  const crossing = (date: string) => {
    const quarter = Math.ceil(Number(date.slice(5, 7)) / 3) - 1;
    return determineIncomeTax(
      context({
        activity: {
          year: 2026,
          kept: true,
          quarterTurnover: [0, 1, 2, 3].map((index) =>
            index === quarter ? lei('600000') : 0n,
          ) as unknown as DeterminationContext['activity']['quarterTurnover'],
          days: [{ date: date as LocalDate, exemption: 0n, vat: 0n, turnover: lei('600000') }],
        },
      }),
      rules(),
    );
  };
  const d700s = (result: ReturnType<typeof closure>) =>
    result.obligations
      .filter((item) => item.kind.startsWith('D700'))
      .map((item) => `${item.kind} ${item.period} ${item.deadlinePeriod} ${item.state}`);
  const withoutTax = known.filter((item) => item.axis !== 'income_tax');
  const year2026 = { from: '2026-01', to: '2026-12' };
  // Books kept since 2025: the year before is theirs to know.
  const since2025 = { ...noBooks, firstDay: '2025-01-01' };

  test('leaving micro in the first quarter: 15 days from the crossing, never 31 March', () => {
    const computed = crossing('2026-02-10');
    expect(computed.changes[0]).toMatchObject({ value: 'profit', effectiveFrom: '2026-01-01' });
    const before = [...withoutTax, fact('income_tax', 'micro', '2025-01-01')];
    const left = closure({
      interval: year2026,
      books: since2025,
      facts: [...before, fact('income_tax', 'profit', '2026-01-01')],
      determinations: [computed],
    });
    expect(d700s(left)).toEqual(['D700.micro_exit 2026 2026-02-10 applies']);
    // Left at the previous year's end, by option or for its conditions: art. 55 alin. (5).
    const option = closure({
      interval: year2026,
      books: since2025,
      facts: [...before, fact('income_tax', 'profit', '2026-01-01')],
    });
    expect(d700s(option)).toEqual(['D700.micro_exit_january 2026 2025 applies']);
    // On profit tax already the year before: nothing changed, nothing to declare.
    const already = closure({
      interval: year2026,
      books: since2025,
      facts: [
        ...withoutTax,
        fact('income_tax', 'profit', '2025-01-01'),
        fact('income_tax', 'profit', '2026-01-01'),
      ],
      determinations: [computed],
    });
    expect(d700s(already)).toEqual([]);
  });

  test('a computed exit nobody confirmed: its D700 waits, with the day it counts from', () => {
    const facts = [...withoutTax, fact('income_tax', 'micro', '2026-01-01')];
    for (const day of ['2026-02-10', '2026-08-10']) {
      const determinations = [crossing(day)];
      const waiting = closure({ interval: year2026, books: since2025, facts, determinations });
      expect(d700s(waiting)).toEqual([`D700.micro_exit 2026 ${day} needs_evidence`]);
      expect(waiting.obligations.find((item) => item.kind === 'D700.micro_exit')?.blockers).toEqual(
        ['determination.confirm|profile:income_tax/2026'],
      );
    }
  });

  test('an exit is listed whenever its quarter touches the range, one D700 a quarter', () => {
    const facts = [
      ...withoutTax,
      fact('income_tax', 'micro', '2025-01-01'),
      fact('income_tax', 'micro', '2026-01-01'),
      fact('income_tax', 'profit', '2026-07-01'),
    ];
    const determinations = [crossing('2026-08-10')];
    const over = (from: string, to = '2026-12', recorded = facts) =>
      d700s(closure({ interval: { from, to }, books: since2025, facts: recorded, determinations }));
    for (const from of ['2026-01', '2026-07', '2026-09'])
      expect(over(from)).toEqual(['D700.micro_exit 2026 2026-08-10 applies']);
    expect(over('2026-10')).toEqual([]);
    expect(over('2026-01', '2026-06')).toEqual([]);
    // Recorded from August where the computation says July: one exit, still to confirm.
    expect(
      over('2026-01', '2026-12', [
        ...facts.slice(0, -1),
        fact('income_tax', 'profit', '2026-08-01'),
      ]),
    ).toEqual(['D700.micro_exit 2026 2026-08-10 needs_evidence']);
  });

  test("books that begin in the exit's quarter: the D700 of a company set up in it", () => {
    const setUp = (day: string, tax: ReturnType<typeof fact>[]) =>
      closure({
        interval: { from: day.slice(0, 7), to: '2026-12' },
        books: { ...noBooks, firstDay: day },
        facts: [
          ...withoutTax.map((item) => ({ ...item, effectiveFrom: day as LocalDate })),
          ...tax,
        ],
        determinations: [crossing(day.startsWith('2026-08') ? '2026-09-10' : '2026-03-10')],
      });
    // Not confirmed yet, in the third quarter and in the first.
    expect(d700s(setUp('2026-08-05', [fact('income_tax', 'micro', '2026-08-05')]))).toEqual([
      'D700.micro_exit 2026 2026-09-10 needs_evidence',
    ]);
    expect(d700s(setUp('2026-02-05', [fact('income_tax', 'micro', '2026-02-05')]))).toEqual([
      'D700.micro_exit 2026 2026-03-10 needs_evidence',
    ]);
    // Confirmed: no month of the books is on micro.
    expect(
      d700s(
        setUp('2026-08-05', [
          fact('income_tax', 'micro', '2026-01-01'),
          fact('income_tax', 'profit', '2026-07-01'),
        ]),
      ),
    ).toEqual(['D700.micro_exit 2026 2026-09-10 applies']);
    // Only the change was recorded: the computation says what it left.
    expect(d700s(setUp('2026-08-05', [fact('income_tax', 'profit', '2026-07-01')]))).toEqual([
      'D700.micro_exit 2026 2026-09-10 applies',
    ]);
    // On profit tax since the year before: the exit the computation gives was not one.
    expect(
      d700s(
        setUp('2026-08-05', [
          fact('income_tax', 'profit', '2025-01-01'),
          fact('income_tax', 'profit', '2026-07-01'),
        ]),
      ),
    ).toEqual([]);
    // Both recorded on the day it was set up, and nothing computed: the day is asked.
    const undated = closure({
      interval: { from: '2026-08', to: '2026-12' },
      books: { ...noBooks, firstDay: '2026-08-05' },
      facts: [
        ...withoutTax,
        fact('income_tax', 'micro', '2026-08-05'),
        fact('income_tax', 'profit', '2026-08-05'),
      ],
    });
    expect(d700s(undated)).toEqual(['D700.micro_exit 2026 null needs_evidence']);
    // On profit tax from the day it was set up: nothing to declare.
    expect(d700s(setUp('2026-10-05', [fact('income_tax', 'profit', '2026-10-05')]))).toEqual([]);
  });

  test("profit tax from the exit's quarter, before the day the company was set up", () => {
    const left = (
      setUpOn: string,
      from: string,
      determinations: ClosureInput['determinations'] = [],
    ) =>
      closure({
        interval: year2026,
        books: { ...noBooks, firstDay: '2026-01-01' },
        // In effect order, as the engine gives them: the profit tax recorded after the micro.
        facts: [
          ...withoutTax,
          fact('income_tax', 'micro', setUpOn),
          fact('income_tax', 'profit', from),
        ],
        determinations,
      });
    const september = left('2026-08-05', '2026-07-01');
    expect(d700s(september)).toEqual(['D700.micro_exit 2026 null needs_evidence']);
    expect(
      september.needs.find((need) => need.id === 'micro.exitDay|year:2026')?.question.params,
    ).toEqual({ year: 2026, from: '2026-07-01' });
    expect(d700s(left('2026-08-05', '2026-07-01', [crossing('2026-09-10')]))).toEqual([
      'D700.micro_exit 2026 2026-09-10 applies',
    ]);
    // In the first quarter too, whose profit tax runs from 1 January.
    expect(d700s(left('2026-02-05', '2026-01-01'))).toEqual([
      'D700.micro_exit 2026 null needs_evidence',
    ]);
    // From an earlier quarter: the micro was never the company's, and nothing was left.
    expect(d700s(left('2026-08-05', '2026-01-01'))).toEqual([]);
  });

  test('entering micro and leaving it in one year: two D700s, each its own return', () => {
    const both = closure({
      interval: year2026,
      books: since2025,
      facts: [
        ...withoutTax,
        fact('income_tax', 'profit', '2025-01-01'),
        fact('income_tax', 'micro', '2026-01-01'),
        fact('income_tax', 'profit', '2026-07-01'),
      ],
      determinations: [crossing('2026-08-10')],
    });
    expect(d700s(both)).toEqual([
      'D700.micro_entry 2026 2025 applies',
      'D700.micro_exit 2026 2026-08-10 applies',
    ]);
  });

  describe("the VAT period's D700 (art. 322 alin. (6)-(8))", () => {
    const vat = (
      period: string | null,
      extra: ReturnType<typeof fact>[] = [],
      since = '2020-01-01',
    ) => [
      ...known.filter((item) => item.axis !== 'vat.status'),
      fact('vat.status', 'normal_vat', since),
      ...(period ? [fact('vat.period', period, '2026-01-01')] : []),
      ...extra,
    ];
    /** The period recorded for 2025, then this year's. */
    const after = (last: string, now: string | null) =>
      vat(now, [fact('vat.period', last, '2025-01-01')]);
    const vatD700s = (
      facts: ReturnType<typeof vat>,
      input: Partial<Parameters<typeof closure>[0]> = {},
    ) =>
      d700s(closure({ interval: year2026, facts, ...input })).filter((line) =>
        line.startsWith('D700.vat_'),
      );
    const computed = (turnover: string, facts = vat(null)) =>
      determineVatPeriod(
        context({ facts, previous: figures(2025, { vatTurnover: books(lei(turnover)) }) }),
        rules(),
      );

    test("a quarterly payer declares last year's turnover, counted from that year", () => {
      const facts = vat('quarterly', [fact('vat.period', 'quarterly', '2025-01-01')]);
      const result = closure({
        interval: year2026,
        facts,
        determinations: [computed('300000', facts)],
      });
      const row = result.obligations.find((item) => item.kind === 'D700.vat_quarterly');
      expect(row).toMatchObject({ period: '2026', deadlinePeriod: '2025', state: 'applies' });
      expect(row?.facts.at(-1)).toContain('300000.00 lei');
      // Monthly recorded where the books compute the quarter: contradicted, so it waits.
      expect(vatD700s(vat('monthly'))).toEqual(['D700.vat_quarterly 2026 2025 needs_evidence']);
      const exempt = vat(null).filter((item) => item.axis !== 'vat.status');
      expect(vatD700s([...exempt, fact('vat.status', 'small_exempt', '2020-01-01')])).toEqual([]);
    });

    test('one not confirmed waits, unless it is computed monthly', () => {
      expect(vatD700s(vat(null), { determinations: [computed('300000')] })).toEqual([
        'D700.vat_quarterly 2026 2025 needs_evidence',
      ]);
      expect(
        vatD700s([...vat(null), fact('vat.period', 'monthly', '2025-01-01')], {
          determinations: [computed('600000')],
        }),
      ).toEqual([]);
    });

    test("last year's period nobody recorded: asked once, the return waiting with its deadline", () => {
      const question = {
        kind: 'profile.fact' as const,
        subject: { kind: 'profile', id: 'vat.period/2025' },
        params: { axis: 'vat.period', from: '2025-01-01' },
      };
      const from2026 = { ...noBooks, firstDay: '2026-01-01' };
      const asked = (
        facts: ReturnType<typeof vat>,
        input: Partial<Parameters<typeof closure>[0]> = {},
      ) => {
        const result = closure({
          interval: year2026,
          books: from2026,
          facts,
          determinations: [],
          ...input,
        });
        return {
          rows: d700s(result).filter((line) => line.startsWith('D700.vat_')),
          needs: result.needs.filter((need) => need.fact === 'vat.period/2025'),
        };
      };
      const waiting = ['D700.vat_monthly_turnover 2026 2026-01-01 needs_evidence'];
      const monthly = asked(vat('monthly'));
      expect(monthly.rows).toEqual(waiting);
      expect(monthly.needs.map((need) => need.question)).toEqual([question]);
      expect(monthly.needs[0]!.message).not.toContain('abia din');
      const quarterly = asked(vat('quarterly'));
      expect(quarterly.rows).toEqual(['D700.vat_quarterly 2026 2025 needs_evidence']);
      expect(quarterly.needs).toHaveLength(1);
      // Everything dated from the books' first day, as the setup records it: nothing says whether
      // the company was registered before.
      const setUp = asked(vat('monthly', [], '2026-01-01'));
      expect(setUp.rows).toEqual(waiting);
      expect(setUp.needs[0]!.message).toContain('abia din 2026');
      expect(asked(vat('quarterly', [], '2026-01-01')).rows).toEqual([
        'D700.vat_quarterly 2026 2025 needs_evidence',
      ]);
      // A holder's activity begun this year had no VAT period last year; one begun earlier may
      // have, and a company, which has no such day, too.
      const begun = (activityStart: string | null, status = '2026-01-01') =>
        asked(vat('monthly', [], status), { books: { ...from2026, activityStart } });
      for (const day of ['2026-01-01', '2026-03-10'])
        expect(begun(day)).toEqual({ rows: [], needs: [] });
      expect(begun('2025-12-31')).toEqual(setUp);
      expect(begun(null)).toEqual(setUp);
      // Registered since before is said by the VAT status itself.
      expect(begun('2026-01-01', '2020-01-01').rows).toEqual(waiting);
      // Leaving VAT for the exemption at the quarterly payer's January request: nothing to ask.
      expect(asked(vat('quarterly', [fact('vat.status', 'small_exempt', '2026-02-01')]))).toEqual({
        rows: [],
        needs: [],
      });
      // Answered, either way.
      const answered = (last: string, now: string) =>
        asked(vat(now, [fact('vat.period', last, '2025-01-01')], '2026-01-01'));
      expect(answered('quarterly', 'monthly')).toEqual({
        rows: ['D700.vat_monthly_turnover 2026 2026-01-01 applies'],
        needs: [],
      });
      expect(answered('monthly', 'monthly')).toEqual({ rows: [], needs: [] });
      expect(answered('quarterly', 'quarterly').rows).toEqual([
        'D700.vat_quarterly 2026 2025 applies',
      ]);
      expect(answered('monthly', 'quarterly').rows).toEqual([
        'D700.vat_quarterly_turnover 2026 2026-01-01 applies',
      ]);
      // Not asked: registered from this year, set up during it, outside VAT, January outside the
      // range, or an acquisition of last year that explains the month.
      const none = { rows: [], needs: [] };
      const exempt = fact('vat.status', 'small_exempt', '2020-01-01');
      expect(asked([exempt, ...vat('monthly', [], '2026-01-01')])).toEqual(none);
      expect(asked(vat('monthly', [], '2026-01-15'))).toEqual(none);
      expect(
        asked(vat('monthly', [], '2026-01-10'), { books: { ...noBooks, firstDay: '2026-01-10' } }),
      ).toEqual(none);
      expect(asked([...vat('monthly').slice(0, -2), exempt])).toEqual(none);
      expect(asked(vat('monthly'), { interval: { from: '2026-02', to: '2026-12' } })).toEqual(none);
      expect(asked(vat('monthly'), { books: { ...from2026, euGoodsMonths: ['2025-12'] } })).toEqual(
        none,
      );
    });

    test('registered this year, or leaving VAT for the exemption of art. 310: none', () => {
      expect(
        vatD700s([
          ...vat('quarterly', [], '2026-01-01').filter((item) => item.axis !== 'vat.status'),
          fact('vat.status', 'small_exempt', '2020-01-01'),
          fact('vat.status', 'normal_vat', '2026-01-01'),
        ]),
      ).toEqual([]);
      const leaving = (date: string) =>
        vatD700s([...after('quarterly', 'quarterly'), fact('vat.status', 'small_exempt', date)]);
      expect(leaving('2026-01-28')).toEqual([]);
      expect(leaving('2026-02-03')).toEqual([]);
      expect(leaving('2026-04-28')).toEqual(['D700.vat_quarterly 2026 2025 applies']);
    });

    test('an intra-community acquisition of goods moves a quarterly payer to the month', () => {
      const facts = vat('quarterly');
      const moved = (months: string[], recorded = facts, determinations = [computed('300000')]) =>
        closure({
          interval: year2026,
          facts: recorded,
          determinations,
          books: { ...noBooks, euGoodsMonths: months },
        }).obligations.find((item) => item.kind === 'D700.vat_monthly');
      // The first one only, from the month alin. (7) names.
      expect(moved(['2026-05', '2026-08'])).toMatchObject({ deadlinePeriod: '2026-05' });
      expect(moved(['2026-05'])?.facts.at(-1)).toContain('2026-06-01');
      expect(moved(['2026-04'])?.facts.at(-1)).toContain('2026-04-01');
      expect(moved(['2026-12'])?.facts.at(-1)).toContain('2027-01-01');
      // Recorded monthly since: still owed for the acquisition that moved it, January's included.
      expect(
        moved(['2026-05'], [...facts, fact('vat.period', 'monthly', '2026-06-01')]),
      ).toMatchObject({ deadlinePeriod: '2026-05' });
      expect(moved(['2026-01'], vat('monthly'))).toMatchObject({ deadlinePeriod: '2026-01' });
      // Monthly already, or without acquisitions: nothing changes.
      expect(moved(['2026-05'], vat('monthly'), [computed('600000')])).toBeUndefined();
      expect(moved([])).toBeUndefined();
      // The books cannot compute the period, and the month was recorded over the quarter of
      // January, from the same day or after last year's.
      const january = { deadlinePeriod: '2026-01', state: 'applies' };
      expect(
        moved(['2026-01'], vat('quarterly', [fact('vat.period', 'monthly', '2026-01-01')]), []),
      ).toMatchObject(january);
      expect(
        moved(['2026-01'], vat('monthly', [fact('vat.period', 'quarterly', '2025-01-01')]), []),
      ).toMatchObject(january);
      expect(moved(['2026-01'], vat('monthly'), [])).toBeUndefined();
    });

    test("last year's turnover moves a quarterly payer to the month: 15 days from 1 January", () => {
      const determinations = [computed('600000')];
      expect(vatD700s(after('quarterly', 'monthly'), { determinations })).toEqual([
        'D700.vat_monthly_turnover 2026 2026-01-01 applies',
      ]);
      expect(vatD700s(after('quarterly', null), { determinations })).toEqual([
        'D700.vat_monthly_turnover 2026 2026-01-01 needs_evidence',
      ]);
      // Recorded, where the books cannot compute it.
      expect(vatD700s(after('quarterly', 'monthly'), { determinations: [] })).toEqual([
        'D700.vat_monthly_turnover 2026 2026-01-01 applies',
      ]);
      // Monthly last year too: no change to declare.
      expect(vatD700s(after('monthly', 'monthly'), { determinations })).toEqual([]);
      // Moved by an acquisition of last year, which has its own D700; one in January explains the
      // month only while the turnover does not.
      const acquired = (month: string, computation = determinations) =>
        vatD700s(after('quarterly', 'monthly'), {
          determinations: computation,
          books: { ...noBooks, euGoodsMonths: [month] },
        });
      expect(acquired('2025-12')).toEqual([]);
      expect(acquired('2026-01', [])).toEqual(['D700.vat_monthly 2026 2026-01 applies']);
      expect(acquired('2026-01')).toEqual(['D700.vat_monthly_turnover 2026 2026-01-01 applies']);
    });

    test('back to the quarter because the turnover fell: one D700, by the earlier of two readings', () => {
      const determinations = [computed('300000')];
      const books = (month: string) => ({ ...noBooks, euGoodsMonths: [month] });
      const facts = after('monthly', 'quarterly');
      expect(vatD700s(facts, { determinations })).toEqual([
        'D700.vat_quarterly_turnover 2026 2026-01-01 applies',
      ]);
      const row = closure({ interval: year2026, facts, determinations }).obligations.find(
        (item) => item.kind === 'D700.vat_quarterly_turnover',
      );
      expect(row?.facts.at(-2)).toContain('devine trimestrul de la 2026-01-01');
      expect(row?.facts.at(-1)).toContain('300000.00 lei');
      // The month kept the year after an acquisition ends as alin. (8) says: 25 January alone.
      for (const month of ['2024-06', '2025-06'])
        expect(vatD700s(facts, { determinations, books: books(month) })).toEqual([
          'D700.vat_quarterly 2026 2025 applies',
        ]);
      expect(vatD700s(after('quarterly', 'quarterly'), { determinations })).toEqual([
        'D700.vat_quarterly 2026 2025 applies',
      ]);
    });
  });

  test('two rules missing from the register each keep their own message', () => {
    const result = closure({
      interval: { from: '2026-06', to: '2026-06' },
      d406Start: {},
      books: {
        ...noBooks,
        halfYear: [
          { year: '2026', status: 'gap', due: null, message: 'Lipsește ordinul.', missing: [] },
        ],
      },
    });
    expect(result.unsupported.map((item) => item.trigger).sort()).toEqual([
      'RULE_GAP:ro.d406.start',
      'RULE_GAP:ro.halfyear.report',
    ]);
    const report = result.obligations.find((item) => item.kind === 'SF.halfyear');
    expect(report?.blockers).toEqual(['RULE_GAP:ro.halfyear.report']);
    expect(
      result.unsupported.find((item) => item.trigger === 'RULE_GAP:ro.halfyear.report')?.message,
    ).toBe('Lipsește ordinul.');
  });

  test('a fact missing in one month and contradicted in another is contradicted', () => {
    const result = closure({
      interval: year2026,
      facts: [...withoutTax, fact('income_tax', 'profit', '2026-03-01')],
      determinations: [determineIncomeTax(context(), rules())],
    });
    expect(result.needs.find((need) => need.fact === 'income_tax/2026')?.code).toBe(
      'DETERMINATION_CONFLICT',
    );
  });

  test("entering micro on 1 January: the previous year's D101 and the D700 by 31 March", () => {
    const facts = [
      ...known.filter((item) => item.axis !== 'income_tax' && item.axis !== 'size.category'),
      fact('income_tax', 'profit', '2025-01-01'),
      fact('income_tax', 'micro', '2026-01-01'),
      fact('profit.system', 'quarterly', '2025-01-01'),
      fact('size.category', 'micro', '2025-01-01'),
      fact('size.category', 'micro', '2026-01-01'),
    ];
    const entry = closure({
      interval: { from: '2025-12', to: '2026-03' },
      facts,
      books: {
        ...noBooks,
        firstDay: '2025-01-01',
        financialYearEnds: ['2025-12-31', '2026-12-31'],
      },
    });
    expect(lines(entry)).toEqual(
      expect.arrayContaining([
        'D101 2025 applies',
        'D100 2026-03 applies',
        'D700.micro_entry 2026 applies',
      ]),
    );
    expect(entry.obligations.find((item) => item.kind === 'D700.micro_entry')).toMatchObject({
      deadline: 'D700.micro_entry',
      deadlinePeriod: '2025',
    });
    // Profit again within the year is no entry: a micro-enterprise cannot enter mid-year.
    const midyear = closure({
      interval: { from: '2026-01', to: '2026-12' },
      facts: [
        ...facts,
        fact('income_tax', 'profit', '2026-04-01'),
        fact('income_tax', 'micro', '2026-07-01'),
      ],
    });
    expect(midyear.unsupported.map((item) => item.trigger)).toContain('MICRO_ENTRY_MIDYEAR');
  });

  test('a quarterly D112: each month after the quarter, except a month with sick leave and the months before it', () => {
    const facts = [
      ...known.filter((item) => item.axis !== 'employer'),
      fact('employer', 'yes', '2026-01-01'),
      fact('payroll.period', 'quarterly', '2026-01-01'),
    ];
    const result = closure({ facts, books: { ...noBooks, payrollEventMonths: ['2026-08'] } });
    const d112 = result.obligations.filter((item) => item.kind === 'D112');
    expect(d112.map((item) => [item.period, item.deadline, item.deadlinePeriod])).toEqual([
      // Art. 147 alin. (11): August's sick leave brings July with it, to 25 September.
      ['2026-07', 'D112', '2026-08'],
      ['2026-08', 'D112', null],
      ['2026-09', 'D112.quarterly', '2026-Q3'],
      ['2026-10', 'D112.quarterly', '2026-Q4'],
      ['2026-11', 'D112.quarterly', '2026-Q4'],
      ['2026-12', 'D112.quarterly', '2026-Q4'],
    ]);
  });

  test('nothing before the first financial year: no returns, no needs, no annual return of the year before', () => {
    // Books from 1 January 2026, every fact recorded from then: 2025 is unknown, and not asked.
    const fromBooks = known.map((item) => ({ ...item, effectiveFrom: '2026-01-01' as LocalDate }));
    const interval = { from: '2025-10', to: '2026-03' };
    const result = closure({ interval, facts: fromBooks });
    expect(result.status).toBe('ELIGIBLE');
    expect(lines(result)).toEqual(['D100 2026-03 applies', 'D406 2026-Q1 applies']);
    expect(result.needs).toEqual([]);
    expect(result.trace.filter((item) => item.rule.includes('@2025'))).toEqual([]);
    // A range wholly before the books evaluates nothing.
    const before = closure({ interval: { from: '2025-01', to: '2025-12' }, facts: fromBooks });
    expect([before.obligations, before.needs, before.unsupported]).toEqual([[], [], []]);
    // A first year starting mid-month covers that month: a monthly payer's D300 from February.
    const late = closure({
      interval: { from: '2026-01', to: '2026-03' },
      facts: [
        ...fromBooks.filter((item) => !item.axis.startsWith('vat.')),
        fact('vat.status', 'normal_vat', '2026-01-01'),
        fact('vat.period', 'monthly', '2026-01-01'),
        fact('vat.cash', 'no', '2026-01-01'),
      ],
      determinations: [],
      books: { ...noBooks, firstDay: '2026-02-15' },
    });
    expect(lines(late).filter((line) => line.startsWith('D300'))).toEqual([
      'D300 2026-02 applies',
      'D300 2026-03 applies',
    ]);
    expect(late.needs).toEqual([]);
    expect(late.trace.some((item) => item.rule.endsWith('@2026-01'))).toBe(false);
    // No financial year at all: no restriction, the months before the facts are asked.
    const unkept = closure({
      interval,
      facts: fromBooks,
      books: { ...noBooks, firstDay: null, financialYearEnds: [] },
    });
    expect(unkept.status).toBe('NEEDS_EVIDENCE');
    expect(lines(unkept)).toContain('D300 2025-10 needs_evidence');
    expect(unkept.needs.map((need) => need.fact)).toContain('vat.status');
  });

  test("the form unknown: an individual's D212 and D204 wait, its need is listed, D406 is blocked", () => {
    const facts = known.filter((item) => item.axis !== 'entity.form');
    const result = closure({ facts });
    const form = 'profile.fact|profile:entity.form';
    expect(result.status).toBe('NEEDS_EVIDENCE');
    expect(result.needs.find((need) => need.id === form)).toMatchObject({
      code: 'FACT_UNKNOWN',
      fact: 'entity.form',
      rules: expect.arrayContaining(['fact.entity.form@2026-07']),
    });
    expect(lines(result).filter((line) => /^D2(12|04) /.test(line))).toEqual([]);
    // What depends on the form names its need: the micro tax, and D406 (a company's return, an
    // open question for an individual).
    expect(result.obligations.find((item) => item.kind === 'D100')).toMatchObject({
      period: '2026-09',
      state: 'needs_evidence',
      blockers: [form],
    });
    expect(result.obligations.find((item) => item.kind === 'D406')).toMatchObject({
      period: '2026-Q3',
      state: 'needs_evidence',
      blockers: [form],
      rule: 'obligation.d406@2026-09',
    });
    // A VAT payer whose form is unknown: D300 and D394 do not read the form, D406 does.
    const payer = [
      ...facts.filter((item) => !item.axis.startsWith('vat.')),
      fact('vat.status', 'normal_vat', '2020-01-01'),
      fact('vat.period', 'monthly', '2026-01-01'),
      fact('vat.cash', 'no', '2020-01-01'),
    ];
    const monthly = lines(closure({ facts: payer, determinations: [] }));
    expect(monthly.filter((line) => line.includes(' 2026-07 '))).toEqual([
      'D300 2026-07 applies',
      'D394 2026-07 applies',
      'D406 2026-07 needs_evidence',
    ]);
    // Known, an IF in the real system files D212 and D204.
    const family = closure({
      facts: [...facts, fact('entity.form', 'if', '2020-01-01')],
      books: { ...noBooks, incomeSources: [{ year: '2026', count: 1, real: true }] },
    });
    expect(lines(family)).toEqual(
      expect.arrayContaining(['D204 2026 applies', 'D212 2026 applies']),
    );
  });

  test('a single-entry PFA: no S1005, no D101 nor micro tax, and no D406 (OPANAF nr. 1.783/2021 anexa nr. 5 pct. 4)', () => {
    // Even a profit-tax fact recorded by mistake: income tax follows the form (title IV).
    const facts = [
      ...known.filter(
        (item) => !['entity.form', 'income_tax', 'size.category'].includes(item.axis),
      ),
      fact('entity.form', 'pfa', '2020-01-01'),
      fact('income_tax', 'profit', '2026-01-01'),
    ];
    const result = closure({
      facts: [
        ...facts,
        fact('cas.status', 'liable', '2020-01-01'),
        fact('cass.exception', 'none', '2020-01-01'),
      ],
      books: {
        ...noBooks,
        incomeSources: [{ year: '2026', count: 1, real: true }],
        holderStated: true,
      },
    });
    expect(result.status).toBe('ELIGIBLE');
    expect(lines(result)).toEqual(['D212 2026 applies']);
    // Without them the return still applies, and each is asked for.
    const unset = closure({ facts });
    expect(unset.status).toBe('NEEDS_EVIDENCE');
    expect(lines(unset)).toEqual(['D212 2026 applies']);
    expect(unset.needs.map((need) => [need.fact, need.question.kind])).toEqual([
      ['pfa.source', 'evidence.missing'],
      ['cas.status', 'profile.fact'],
      ['cass.exception', 'profile.fact'],
      ['pfa.holder', 'pit.holder'],
    ]);
    expect(result.unsupported).toEqual([]);
    // The D406 rule read the form and listed nothing: PFA, II and IF are exempt.
    expect(result.trace.find((item) => item.rule === 'obligation.d406@2026-09')?.read).toEqual(
      expect.arrayContaining(['form@2026-09=pfa (fapt entity.form)']),
    );
    // The statements follow the books: single entry has none (OMFP nr. 170/2015 cap. II pct. 11).
    expect(result.trace.find((item) => item.rule === 'fact.size.category@2026')?.produced).toEqual([
      'size@2026=none (partidă simplă)',
    ]);
    // A VAT-paying PFA: D300 and D394 as for any payer, and still no D406.
    const payer = closure({
      facts: [
        ...facts.filter((item) => !item.axis.startsWith('vat.')),
        fact('vat.status', 'normal_vat', '2020-01-01'),
        fact('vat.period', 'monthly', '2026-01-01'),
        fact('vat.cash', 'no', '2020-01-01'),
      ],
      determinations: [],
    });
    expect(lines(payer).filter((line) => line.includes(' 2026-07 '))).toEqual([
      'D300 2026-07 applies',
      'D394 2026-07 applies',
    ]);
  });

  test('cyclic or unresolved rules are a named gap, never a pass', () => {
    const evaluation = evaluateRules([
      {
        id: 'a',
        clauses: [],
        reads: ['y'],
        derives: ['x'],
        run: (read, emit) => emit.derive('x', read('y')),
      },
      {
        id: 'b',
        clauses: [],
        reads: ['x'],
        derives: ['y'],
        run: (read, emit) => emit.derive('y', read('x')),
      },
      { id: 'c', clauses: [], reads: ['z'], derives: [], run: () => undefined },
    ]);
    expect(evaluation.gaps).toEqual([
      expect.objectContaining({ code: 'CYCLE', rules: ['a', 'b'], slots: ['y', 'x'] }),
      expect.objectContaining({ code: 'UNRESOLVED', rules: ['c'], slots: ['z'] }),
    ]);
  });
});

describe('agent-ready', () => {
  test('documents, questions, detectors and templates', () => {
    expect(agent.documentTypes.map((item) => item.id)).toEqual([
      'onrc.extract',
      'registration.certificate',
      'd700',
      'shareholders.register',
      'annual.statements',
    ]);
    expect(agent.questions.map((item) => item.kind)).toEqual([
      'determination.confirm',
      'micro.conditions',
      'micro.exitDay',
      'year.figures',
      'profile.fact',
    ]);
    expect(agent.detectors.map((item) => item.kind)).toEqual([
      'determination.missing',
      'threshold.approaching',
      'closure.need',
    ]);
    expect(agent.templates).toEqual([]);
  });
});

describe('D406 by taxpayer category and the annual assets file', () => {
  const start = d406StartOf(rules(), ['2024-06']);
  const at = start['2024-06']!;
  if ('gap' in at) throw new Error(at.gap);
  const category = (value: string, from: string) => fact('taxpayer.category', value, from);

  test('from 1 January 2025 every category files; before it, the category decides', () => {
    const begun = (facts: ProfileFact[], date: string) => {
      const result = d406Begun(facts, at.start, date);
      return result.state === 'known' ? result.value : 'unknown';
    };
    expect(begun([], '2025-01-01')).toBe(true);
    expect(begun([], '2024-06-30')).toBe('unknown');
    expect(begun([], '2021-12-31')).toBe(false);
    expect(begun([category('small', '2020-01-01')], '2024-06-30')).toBe(false);
    expect(begun([category('large', '2020-01-01')], '2022-01-31')).toBe(true);
    // Large from 1 January 2022 only (lit. b)): from 1 July 2022.
    expect(begun([category('large', '2022-01-01')], '2022-06-30')).toBe(false);
    expect(begun([category('large', '2022-01-01')], '2022-07-31')).toBe(true);
    expect(begun([category('medium', '2020-01-01')], '2023-01-31')).toBe(true);
    // Medium in 2021, small from 2023: the medium date never came while medium (pct. 1.2 a)).
    expect(
      begun([category('medium', '2020-01-01'), category('small', '2023-01-01')], '2024-06-30'),
    ).toBe(false);
    // Once begun, it continues (pct. 2): large in 2022, small from 2023.
    expect(
      begun([category('large', '2020-01-01'), category('small', '2023-01-01')], '2024-06-30'),
    ).toBe(true);
  });

  test('books before 2025 ask the category; a small taxpayer files from 2025', () => {
    const before = closure({
      interval: { from: '2024-10', to: '2025-03' },
      books: { ...noBooks, firstDay: '2024-01-01', financialYearEnds: ['2024-12-31'] },
      d406Start: d406StartOf(
        rules(),
        ['2024', '2025'].flatMap((year) =>
          Array.from({ length: 12 }, (_, index) => `${year}-${String(index + 1).padStart(2, '0')}`),
        ),
      ),
    });
    expect(lines(before).filter((line) => line.startsWith('D406'))).toEqual([
      'D406 2024-Q4 needs_evidence',
      'D406 2025-Q1 applies',
    ]);
    expect(before.needs.map((need) => need.fact)).toContain('taxpayer.category');
    const small = closure(
      {
        interval: { from: '2024-10', to: '2025-03' },
        books: { ...noBooks, firstDay: '2024-01-01', financialYearEnds: ['2024-12-31'] },
        d406Start: d406StartOf(
          rules(),
          ['2024', '2025'].flatMap((year) =>
            Array.from(
              { length: 12 },
              (_, index) => `${year}-${String(index + 1).padStart(2, '0')}`,
            ),
          ),
        ),
      },
      [...known, category('small', '2020-01-01')],
    );
    expect(lines(small).filter((line) => line.startsWith('D406'))).toEqual([
      'D406 2025-Q1 applies',
    ]);
    // A month the rule does not reach is a gap, never a guess.
    expect(closure({ d406Start: {} }).unsupported.map((item) => item.trigger)).toContain(
      'RULE_GAP:ro.d406.start',
    );
  });

  test('the annual assets file applies to a company holding fixed assets for a whole year', () => {
    const held = closure({ books: { ...noBooks, assetYears: ['2026'] } });
    expect(
      held.obligations.find((item) => item.period === '2026' && item.kind === 'D406'),
    ).toMatchObject({
      deadline: 'D406.assets',
      state: 'applies',
      rule: 'obligation.d406.assets@2026',
    });
    expect(lines(closure()).filter((line) => line === 'D406 2026 applies')).toEqual([]);
    // A first year from 10 June has fewer than twelve months: the validator refuses it.
    const short = closure({
      books: { ...noBooks, assetYears: ['2026'], firstDay: '2026-06-10' },
    });
    expect(short.unsupported.map((item) => item.trigger)).toContain('D406_ASSETS_SHORT_YEAR');
    // A PFA files no D406 at all.
    const pfa = closure({ books: { ...noBooks, assetYears: ['2026'] } }, [
      ...known.filter((item) => item.axis !== 'entity.form'),
      fact('entity.form', 'pfa', '2020-01-01'),
    ]);
    expect(lines(pfa).filter((line) => line.startsWith('D406'))).toEqual([]);
  });
});

describe('the half-year report in the closure', () => {
  const half = (status: 'required' | 'none' | 'unknown' | 'gap', missing: string[] = []) =>
    closure({
      interval: { from: '2026-06', to: '2026-06' },
      books: {
        ...noBooks,
        halfYear: [
          { year: '2026', status, due: '2026-08-18', message: 'Raportarea la 30 iunie.', missing },
        ],
      },
    });
  test('owed, it is UNSUPPORTED and kept outside; unknown, it names its question; a rule gap is one', () => {
    const owed = half('required');
    expect(owed.status).toBe('UNSUPPORTED');
    expect(owed.obligations).toContainEqual(
      expect.objectContaining({ kind: 'SF.halfyear', period: '2026-06', state: 'unsupported' }),
    );
    expect(owed.unsupported.map((item) => item.trigger)).toEqual(['HALFYEAR_REPORT']);
    const unknown = half('unknown', ['cifra de afaceri netă 2025']);
    expect(unknown.needs.map((need) => need.question.kind)).toEqual(['year.figures']);
    expect(half('gap').unsupported.map((item) => item.trigger)).toEqual([
      'RULE_GAP:ro.halfyear.report',
    ]);
    expect(half('none').obligations.map((item) => item.kind)).not.toContain('SF.halfyear');
  });
});

describe('the order recorded facts take effect in', () => {
  /** Facts in the order they were recorded, sorted by date as the engine reads them. */
  const recorded = (...facts: [string, string, string][]) =>
    facts
      .map(([axis, value, effectiveFrom], seq) => ({ axis, value, effectiveFrom, seq }))
      .sort((a, b) => (a.effectiveFrom < b.effectiveFrom ? -1 : 1) || a.seq - b.seq);
  const order = (...facts: [string, string, string][]) =>
    inEffectOrder(recorded(...facts)).map((item) => `${item.value} ${item.effectiveFrom}`);
  const hidden = (...facts: [string, string, string][]) =>
    hiddenFacts(inEffectOrder(recorded(...facts))).map(
      (pair) =>
        `${pair.fact.value} ${pair.fact.effectiveFrom} until ${pair.by.effectiveFrom}${ordinaryChange(pair) ? ' (ordinary)' : ''}`,
    );

  test('profit tax recorded after a later micro of its year stands over it', () => {
    expect(
      order(['income_tax', 'micro', '2026-08-05'], ['income_tax', 'profit', '2026-07-01']),
    ).toEqual(['micro 2026-08-05', 'profit 2026-07-01']);
    // Next year's regime is its own, and a micro recorded after the profit tax is read by date.
    expect(
      order(['income_tax', 'micro', '2027-01-01'], ['income_tax', 'profit', '2026-07-01']),
    ).toEqual(['profit 2026-07-01', 'micro 2027-01-01']);
    expect(
      order(['income_tax', 'profit', '2026-07-01'], ['income_tax', 'micro', '2026-08-05']),
    ).toEqual(['profit 2026-07-01', 'micro 2026-08-05']);
    expect(
      order(['vat.period', 'quarterly', '2026-08-05'], ['vat.period', 'monthly', '2026-07-01']),
    ).toEqual(['monthly 2026-07-01', 'quarterly 2026-08-05']);
  });

  test('a fact a later-dated one recorded before it stops is told', () => {
    expect(
      hidden(['vat.period', 'quarterly', '2026-05-10'], ['vat.period', 'monthly', '2026-03-01']),
    ).toEqual(['monthly 2026-03-01 until 2026-05-10']);
    expect(
      hidden(['income_tax', 'profit', '2026-08-05'], ['income_tax', 'micro', '2026-01-01']),
    ).toEqual(['micro 2026-01-01 until 2026-08-05']);
    // The year's history recorded backwards.
    expect(
      hidden(['income_tax', 'profit', '2026-07-01'], ['income_tax', 'micro', '2026-01-01']),
    ).toEqual(['micro 2026-01-01 until 2026-07-01 (ordinary)']);
    expect(
      hidden(['vat.period', 'monthly', '2026-06-01'], ['vat.period', 'quarterly', '2026-01-01']),
    ).toEqual(['quarterly 2026-01-01 until 2026-06-01 (ordinary)']);
    // Recorded in order, the same value, another year, or made to hold from that day too.
    const month: [string, string, string] = ['vat.period', 'monthly', '2026-03-01'];
    expect(hidden(month, ['vat.period', 'quarterly', '2026-05-10'])).toEqual([]);
    expect(hidden(['vat.period', 'monthly', '2026-05-10'], month)).toEqual([]);
    expect(hidden(['vat.period', 'quarterly', '2027-01-01'], month)).toEqual([]);
    expect(
      hidden(['vat.period', 'quarterly', '2026-05-10'], month, [
        'vat.period',
        'monthly',
        '2026-05-10',
      ]),
    ).toEqual([]);
    // The micro that gives way to the profit tax never applies; from its own quarter, as the law
    // has it.
    expect(
      hidden(['income_tax', 'micro', '2026-08-05'], ['income_tax', 'profit', '2026-07-01']),
    ).toEqual(['micro 2026-08-05 until 2026-07-01 (ordinary)']);
    const early: [string, string, string] = ['income_tax', 'profit', '2026-01-01'];
    expect(hidden(['income_tax', 'micro', '2026-08-05'], early)).toEqual([
      'micro 2026-08-05 until 2026-01-01',
    ]);
    // Either value recorded again from its own day settles it.
    expect(hidden(['income_tax', 'micro', '2026-08-05'], early, early)).toEqual([]);
    expect(
      hidden(['income_tax', 'micro', '2026-08-05'], early, ['income_tax', 'micro', '2026-08-05']),
    ).toEqual([]);
  });

  /** A recorded row; `replaces` is the index of the one it corrects. */
  type Row = [value: string, effectiveFrom: string, replaces?: number];
  const rowsOf = (rows: Row[], axis = 'income_tax') =>
    rows.map(([value, effectiveFrom, replaces], seq) => ({
      id: String(seq),
      axis,
      value,
      effectiveFrom,
      seq,
      supersedesId: replaces === undefined ? null : String(replaces),
    }));
  const valueOn = (rows: ReturnType<typeof rowsOf>, day: string) =>
    inEffectOrder(standingFacts(rows))
      .filter((item) => item.effectiveFrom <= day)
      .at(-1)?.value ?? null;
  const days = ['2026-07-01', '2026-07-31', '2026-08-01', '2026-08-05', '2026-08-06', '2026-12-31'];
  const values = (...rows: Row[]) => days.map((day) => valueOn(rowsOf(rows), day));
  const micro: Row = ['micro', '2026-08-05'];
  const profit: Row = ['profit', '2026-07-01'];
  const all = (value: string) => days.map(() => value);

  test('a micro recorded after the profit tax undoes it', () => {
    expect(values(micro, profit)).toEqual(all('profit'));
    expect(values(profit, micro)).toEqual([
      'profit',
      'profit',
      'profit',
      'micro',
      'micro',
      'micro',
    ]);
    expect(values(micro, profit, ['micro', '2026-07-01'])).toEqual(all('micro'));
    expect(values(micro, profit, ['micro', '2026-08-01'])).toEqual([
      'profit',
      'profit',
      ...all('micro').slice(2),
    ]);
    expect(values(micro, profit, micro)).toEqual([
      'profit',
      'profit',
      'profit',
      ...all('micro').slice(3),
    ]);
    // Of several profit facts it gives way to, the last by day holds, then the last recorded.
    const holder = (...rows: Row[]) => inEffectOrder(standingFacts(rowsOf(rows))).at(-1)!.id;
    expect(holder(micro, profit, ['profit', '2026-08-01'])).toBe('2');
    expect(holder(micro, ['profit', '2026-08-01'], profit)).toBe('1');
    expect(holder(micro, profit, profit)).toBe('2');
    // And the profit tax recorded once more passes them all.
    expect(values(micro, profit, ['micro', '2026-07-01'], profit)).toEqual(all('profit'));
  });

  test('a correction keeps the place of the fact it replaces', () => {
    // The micro's day corrected, or a document added to it; then the correction corrected.
    expect(values(micro, profit, ['micro', '2026-08-06', 0])).toEqual(all('profit'));
    expect(values(micro, profit, ['micro', '2026-08-05', 0])).toEqual(all('profit'));
    expect(values(micro, profit, ['micro', '2026-08-06', 0], ['micro', '2026-08-01', 2])).toEqual(
      all('profit'),
    );
    // The profit tax corrected to micro, and back.
    expect(values(micro, profit, ['micro', '2026-07-01', 1])).toEqual(all('micro'));
    expect(values(micro, profit, ['micro', '2026-07-01', 1], ['profit', '2026-07-01', 2])).toEqual(
      all('profit'),
    );
    // The correction that gives way is named, with the profit tax it gives way to.
    const named = hiddenFacts(
      inEffectOrder(standingFacts(rowsOf([micro, profit, ['micro', '2026-08-06', 0]]))),
    );
    expect(named.map(({ fact, by }) => [fact.id, by.id])).toEqual([['2', '1']]);
    // Another axis: a correction of what a later fact of its day had replaced stays behind it.
    const corrected = rowsOf(
      [
        ['monthly', '2026-01-01'],
        ['quarterly', '2026-01-01'],
        ['monthly', '2026-01-01', 0],
      ],
      'vat.period',
    );
    expect(valueOn(corrected, '2026-12-31')).toBe('quarterly');
    expect(
      hiddenFacts(inEffectOrder(standingFacts(corrected))).map(({ fact, by }) => [fact.id, by.id]),
    ).toEqual([['2', '1']]);
  });

  test('random histories follow the rule as facts.ts states it, in whatever order they arrive', () => {
    let seed = 20261226;
    const random = (below: number) => {
      seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;
      return (seed >> 8) % below;
    };
    const dates = [
      '2025-07-01',
      '2025-08-05',
      '2026-01-01',
      '2026-02-05',
      '2026-07-01',
      '2026-08-01',
      '2026-08-05',
      '2026-09-10',
      '2026-10-01',
      '2027-01-01',
    ];
    const probes = [...dates, '2025-12-31', '2026-07-15', '2026-12-31', '2027-06-30'];
    let gaveWay = 0;
    let undone = 0;
    for (let round = 0; round < 20_000; round++) {
      const axis = random(5) ? 'income_tax' : 'vat.period';
      const options = axis === 'income_tax' ? ['micro', 'profit'] : ['monthly', 'quarterly'];
      const history: Row[] = [];
      for (let index = 0, length = 2 + random(6); index < length; index++)
        history.push([
          options[random(2)]!,
          dates[random(dates.length)]!,
          ...(index && random(3) === 0 ? [random(index)] : []),
        ] as Row);
      const rows = rowsOf(history, axis);
      const text = JSON.stringify(history);

      // The rule, day by day, from the statement alone.
      const place = (index: number): number =>
        history[index]![2] === undefined ? index : place(history[index]![2]!);
      const standing = history
        .map(([value, day], index) => ({ value, day, index, place: place(index) }))
        .filter(({ index }) => !history.some((row) => row[2] === index));
      const after = (a: { place: number; index: number }, b: { place: number; index: number }) =>
        a.place > b.place || (a.place === b.place && a.index > b.index);
      const ruled = (day: string) => {
        let last: (typeof standing)[number] | undefined;
        for (const fact of standing)
          if (
            fact.day <= day &&
            (!last || fact.day > last.day || (fact.day === last.day && after(fact, last)))
          )
            last = fact;
        if (last?.value !== 'micro') return { last, value: last?.value ?? null };
        const found = last;
        const later = standing.filter(
          (fact) => after(fact, found) && fact.day.slice(0, 4) === found.day.slice(0, 4),
        );
        const passing = later.filter((fact) => fact.value === 'profit' && fact.day < found.day);
        const stands = passing.some(
          (fact) =>
            !later.some(
              (undo) =>
                undo.value === 'micro' &&
                after(undo, fact) &&
                undo.day >= fact.day &&
                undo.day <= found.day,
            ),
        );
        if (stands) gaveWay++;
        else if (passing.length) undone++;
        return { last, value: stands ? 'profit' : 'micro' };
      };

      const order = inEffectOrder(standingFacts(rows));
      for (const day of probes) {
        const holds = order.filter((item) => item.effectiveFrom <= day).at(-1);
        expect(holds?.value ?? null, `${text} on ${day}`).toBe(ruled(day).value);
      }
      // The same list whatever order the rows arrive in.
      const shuffled = [...rows];
      for (let index = shuffled.length - 1; index > 0; index--) {
        const other = random(index + 1);
        [shuffled[index], shuffled[other]] = [shuffled[other]!, shuffled[index]!];
      }
      const ids = (list: { id: string }[]) => list.map((item) => item.id);
      expect(ids(inEffectOrder(standingFacts(shuffled))), text).toEqual(ids(order));
      expect(ids(inEffectOrder([...order].reverse())), text).toEqual(ids(order));

      // Every fact its rule keeps from applying on its own day is named, unless the profit tax was
      // recorded twice from its day.
      const named = new Set(hiddenFacts(order).map(({ fact }) => fact.id));
      for (const fact of standing) {
        const { last, value } = ruled(fact.day);
        const passed = last === fact && value !== fact.value;
        const behind = last !== fact && last!.value !== fact.value && last!.index < fact.index;
        const twice = standing.some(
          (one) =>
            one.value === 'profit' &&
            standing.some((two) => two !== one && two.value === 'profit' && two.day === one.day),
        );
        if ((passed || (behind && value !== fact.value)) && !twice)
          expect(named.has(String(fact.index)), `${text} names ${fact.index}`).toBe(true);
      }
      // Recorded again as the warning says, or from the worklist's day, either value settles it.
      for (const settle of ['fact', 'by', 'step'] as const) {
        const recorded = [...rows];
        const list = () => hiddenFacts(inEffectOrder(standingFacts(recorded)));
        for (let left = 12, open = list(); open.length && left > 0; left--, open = list()) {
          const { fact, by } = open[0]!;
          const again = settle === 'by' ? by : fact;
          const stops = by.effectiveFrom > fact.effectiveFrom;
          recorded.push({
            id: `again-${left}`,
            axis,
            value: again.value,
            effectiveFrom: settle === 'fact' && !stops ? fact.effectiveFrom : by.effectiveFrom,
            seq: 1000 - left,
            supersedesId: null,
          });
        }
        expect(list(), `${text} settled by ${settle}`).toEqual([]);
      }
    }
    expect(gaveWay).toBeGreaterThan(1000);
    expect(undone).toBeGreaterThan(1000);
  });
});
