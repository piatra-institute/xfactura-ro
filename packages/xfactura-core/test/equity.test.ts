import { describe, expect, test } from 'bun:test';
import {
  entriesBetweenKey,
  itemLinesKey,
  turnoverKey,
  type AccountTurnover,
  type EntryBetween,
  type Evaluation,
  type ItemLines,
  type Loaded,
  type ReadPlan,
  type Treatment,
  type TurnoverQuery,
} from '../src/kernel';
import { parseMoney } from '../src/money';
import { productionCost } from '../src/ro/production/treatments';
import { roRegister } from '../src/ro/register';
import { emptyLoaded } from '../src/ro/reviews/specs/world';
import {
  dividendDistribution,
  distributionInput,
  interimDistribution,
  interimInput,
} from '../src/ro/treatments/dividends';
import {
  legalReserve,
  resultClosing,
  resultTag,
  resultTransfer,
} from '../src/ro/treatments/year-end';
import {
  calendarApprovedEnds,
  loanRepaymentNetAssets,
  statementsQueries,
} from '../src/ro/treatments/net-assets';
import { lateRegistration } from '../src/ro/treatments/vat-registration';
import { RuleContext } from '../src/rules';
import type { LocalDate } from '../src/time';

/*
 * The year's result through 121, 129 and 117, and the dividends taken from it, by hand-checked
 * amounts (OMFP nr. 1.802/2014 pct. 419-423 and the functions of 117, 121 and 129; Legea nr.
 * 82/1991 art. 19; Legea nr. 31/1990 art. 183).
 */

const EVIDENCE = '00000000-0000-4000-8000-0000000000e1';
const PERSON = '00000000-0000-4000-8000-0000000000c1';
const rules = () => new RuleContext(roRegister(), 'preview');
const bani = (lei: string) => parseMoney(lei, 'RON');
const moved = (date: string, account: string, debit: string, credit: string) => ({
  date,
  account,
  debit: bani(debit),
  credit: bani(credit),
});
type Move = ReturnType<typeof moved>;
const tagged = (item: string, account: string, debit: string, credit: string): ItemLines => ({
  item,
  account,
  openItem: null,
  debit: bani(debit),
  credit: bani(credit),
  debitMinor: 0n,
  creditMinor: 0n,
});

/** The accounts the tagged closings brought to 121, as before them. */
function beforeClosings(query: TurnoverQuery, items: ItemLines[]): Move[] {
  if (!query.beforeClosing) return [];
  const own = items.filter((line) => line.item === resultTag(query.to));
  const tax = own.filter((line) => line.account === '691').map((line) => line.credit);
  const taxed = tax.reduce((sum, value) => sum + value, 0n);
  const date = query.to;
  return own.flatMap((line) =>
    line.account === '691'
      ? [{ date, account: '691', debit: taxed, credit: 0n }]
      : [
          { date, account: '704', debit: 0n, credit: line.credit + taxed },
          { date, account: '628', debit: line.debit, credit: 0n },
        ],
  );
}

/** The books a plan reads: the moves of its accounts between its dates, summed per account; the
 * moves of a day are one entry. */
function books(plan: ReadPlan, moves: Move[], items: ItemLines[] = []): Loaded {
  const turnover = new Map<string, AccountTurnover[]>();
  for (const query of plan.turnover ?? []) {
    const rows = new Map<string, AccountTurnover>();
    for (const move of [...moves, ...beforeClosings(query, items)]) {
      if (!query.prefixes.some((prefix) => move.account.startsWith(prefix))) continue;
      if (move.date < query.from || move.date > query.to) continue;
      const row = rows.get(move.account) ?? { account: move.account, debit: 0n, credit: 0n };
      rows.set(move.account, {
        account: move.account,
        debit: row.debit + move.debit,
        credit: row.credit + move.credit,
      });
    }
    turnover.set(turnoverKey(query), [...rows.values()]);
  }
  const entriesBetween = new Map<string, EntryBetween[]>();
  for (const query of plan.entriesBetween ?? []) {
    const days = [...new Set(moves.map((move) => move.date))].sort();
    const found = days
      .filter((day) => day >= query.from && day <= query.to)
      .map((day) => {
        const rows = moves.filter((move) => move.date === day);
        const closed = rows
          .filter((row) => /^[67]/.test(row.account))
          .reduce((sum, row) => sum + row.debit - row.credit, 0n);
        return {
          id: day,
          number: days.indexOf(day) + 1,
          date: day as LocalDate,
          rows,
          closed,
        };
      })
      .filter(({ rows }) =>
        [[query.account], query.with].every((prefixes) =>
          rows.some((row) => prefixes.some((prefix) => row.account.startsWith(prefix))),
        ),
      );
    entriesBetween.set(entriesBetweenKey(query), found);
  }
  return {
    ...emptyLoaded([]),
    entriesBetween,
    years: [2025, 2026, 2027, 2028].map((year) => ({
      id: `y${year}`,
      kind: 'financial',
      from: `${year}-01-01` as LocalDate,
      to: `${year}-12-31` as LocalDate,
    })),
    evidence: new Map([
      [EVIDENCE, { id: EVIDENCE, hash: 'h', filename: 'e.pdf', mediaType: 'application/pdf' }],
    ]),
    parties: new Map([
      [
        PERSON,
        { id: PERSON, kind: 'ro_individual', country: 'RO', taxId: null, name: 'Asociat Unic' },
      ],
    ]),
    turnover,
    itemLines: plan.itemLines ? new Map([[itemLinesKey(plan.itemLines), items]]) : new Map(),
  };
}

/** The books a treatment's plan reads and, from them, its follow-up. */
function booksOf<Input>(treatment: Treatment<Input>, input: Input, moves: Move[]): Loaded {
  const plan = treatment.plan(input);
  const { turnover = [], entriesBetween = [] } =
    treatment.followUp?.(input, books(plan, moves)) ?? {};
  return books(
    { ...plan, turnover: [...(plan.turnover ?? []), ...turnover], entriesBetween },
    moves,
  );
}

const lines = (evaluation: Evaluation) =>
  evaluation.effect?.lines.map(
    (line) => `${line.side} ${line.account} ${(Number(line.bani) / 100).toFixed(2)}`,
  );
const codes = (evaluation: Evaluation) =>
  evaluation.issues.map((issue) => `${issue.severity}:${issue.code}`);

test('what closed accounts held is read as before their closing by hand', () => {
  const quarter = { quarterEnd: '2026-06-30', date: '2026-08-10' };
  const read = [
    ...interimDistribution.plan({ ...quarter, shareholders: [] } as never).turnover!,
    ...lateRegistration.plan({ from: '2026-08-31', until: '2026-12-31', excluded: [] } as never)
      .turnover!,
    ...productionCost.plan({
      month: '2026-03',
      labour: { method: 'none' },
      overheads: [{ accounts: ['6811'] }],
      outputs: [],
    } as never).turnover!,
  ].filter((query) => query.prefixes.every((prefix) => /^[67]/.test(prefix)));
  expect(read.map((query) => [query.prefixes, query.beforeClosing])).toEqual([
    [['6', '7'], true],
    [['70'], true],
    [['64'], true],
    [['6811'], true],
  ]);
});

describe('the closing of the result', () => {
  const close = (moves: Move[]) => {
    const input = { yearEnd: '2026-12-31', evidenceId: EVIDENCE };
    return resultClosing.evaluate(input, books(resultClosing.plan(input), moves), rules());
  };

  test('121 takes the revenue on its credit and the expenses on its debit', () => {
    const profit = close([
      moved('2026-05-01', '704', '0', '100'),
      moved('2026-05-01', '628', '60', '0'),
      moved('2026-12-31', '691', '6', '0'),
    ]);
    expect(lines(profit)).toEqual([
      'D 704 100.00',
      'C 628 60.00',
      'C 691 6.00',
      'C 121 100.00',
      'D 121 66.00',
    ]);
    // The 121 lines and the profit tax carry the year's tag.
    expect(
      profit
        .effect!.lines.filter((line) => line.analytics?.item === resultTag('2026-12-31'))
        .map((line) => line.account),
    ).toEqual(['691', '121', '121']);
    // Only expenses: no revenue line on 121.
    expect(lines(close([moved('2026-05-01', '628', '60', '0')]))).toEqual([
      'C 628 60.00',
      'D 121 60.00',
    ]);
  });
});

describe('the result carried to retained earnings', () => {
  const TAG = resultTag('2026-12-31');
  const transfer = (moves: Move[], items: ItemLines[] = [], yearEnd = '2026-12-31') => {
    const input = { yearEnd, evidenceId: EVIDENCE };
    return resultTransfer.evaluate(input, books(resultTransfer.plan(input), moves, items), rules());
  };
  const year2026 = [moved('2026-12-31', '121', '60', '100'), moved('2026-12-31', '129', '2', '0')];

  test('on the next year’s first day, the reserve against 129 and the rest to 1171', () => {
    const evaluation = transfer(year2026, [tagged(TAG, '121', '60', '100')]);
    expect(codes(evaluation)).toEqual([]);
    expect(evaluation.effect!.date).toBe('2027-01-01' as LocalDate);
    expect(lines(evaluation)).toEqual(['D 121 2.00', 'C 129 2.00', 'D 121 38.00', 'C 1171 38.00']);
  });

  test('never sweeps the next year’s result, however late it is recorded', () => {
    const evaluation = transfer(
      [...year2026, moved('2027-12-31', '121', '0', '70'), moved('2027-12-31', '129', '5', '0')],
      [tagged(TAG, '121', '60', '100'), tagged(resultTag('2027-12-31'), '121', '0', '70')],
    );
    expect(lines(evaluation)).toEqual(['D 121 2.00', 'C 129 2.00', 'D 121 38.00', 'C 1171 38.00']);
  });

  test('a loss is carried on the debit of 1171', () => {
    expect(lines(transfer([moved('2026-12-31', '121', '30', '0')]))).toEqual([
      'D 1171 30.00',
      'C 121 30.00',
    ]);
  });

  test('an earlier year still on 121 is transferred first', () => {
    const moves = [...year2026, moved('2027-12-31', '121', '0', '70')];
    const items = [
      tagged(TAG, '121', '60', '100'),
      tagged(resultTag('2027-12-31'), '121', '0', '70'),
    ];
    const both = transfer(moves, items, '2027-12-31');
    expect(codes(both)).toEqual(['block:OTHER_RESULT']);
    expect(both.effect).toBeNull();
    // Once 2026 left on 1 January 2027, 2027 goes alone.
    const alone = transfer(
      [...moves, moved('2027-01-01', '121', '40', '0'), moved('2027-01-01', '129', '0', '2')],
      items,
      '2027-12-31',
    );
    expect(codes(alone)).toEqual([]);
    expect(lines(alone)).toEqual(['D 121 70.00', 'C 1171 70.00']);
    // The same after a transfer dated at the shareholders' decision, as one recorded earlier is.
    const later = transfer(
      [...moves, moved('2027-04-15', '121', '40', '0'), moved('2027-04-15', '129', '0', '2')],
      items,
      '2027-12-31',
    );
    expect(codes(later)).toEqual([]);
    expect(lines(later)).toEqual(['D 121 70.00', 'C 1171 70.00']);
  });

  test('a result taken over in the opening entry of the next year is carried too', () => {
    const evaluation = transfer([moved('2027-01-01', '121', '0', '40')]);
    expect(codes(evaluation)).toEqual([]);
    expect(lines(evaluation)).toEqual(['D 121 40.00', 'C 1171 40.00']);
  });

  test('books taken over in the year keep on 121 the result brought in by their opening', () => {
    // Opened on 1 July with 25 on 121; the closing brought the second half's 15.
    const evaluation = transfer(
      [moved('2026-07-01', '121', '0', '25'), moved('2026-12-31', '121', '0', '15')],
      [tagged(TAG, '121', '0', '15')],
    );
    expect(codes(evaluation)).toEqual([]);
    expect(lines(evaluation)).toEqual(['D 121 40.00', 'C 1171 40.00']);
  });

  test('goes on the first open year when the next one is closed for good, confirmed', () => {
    const input = { yearEnd: '2025-12-31', evidenceId: EVIDENCE };
    const late = (closed: string[], moves: Move[]) => {
      const locked = (loaded: Loaded): Loaded => ({
        ...loaded,
        years: loaded.years.map((year) =>
          closed.includes(year.id) ? { ...year, closed: true as const } : year,
        ),
      });
      const plan = resultTransfer.plan(input);
      const more = resultTransfer.followUp!(input, locked(books(plan, moves)))?.turnover ?? [];
      const loaded = locked(books({ ...plan, turnover: [...plan.turnover!, ...more] }, moves));
      return resultTransfer.evaluate(input, loaded, rules());
    };
    const left = [moved('2025-12-31', '121', '0', '40'), moved('2026-12-31', '121', '0', '70')];
    expect(late([], left).effect!.date).toBe('2026-01-01' as LocalDate);
    const once = late(['y2026'], left);
    expect(codes(once)).toEqual(['ack:RESULT_LATE']);
    expect(once.effect!.date).toBe('2027-01-01' as LocalDate);
    expect(once.issues[0]!.message).toContain('se preia la 01.01.2027');
    // The closed year's own 70 stays on 121 for its own transfer.
    expect(lines(once)).toEqual(['D 121 40.00', 'C 1171 40.00']);
    // Already carried by hand in the first open year, on its first day or later: asked.
    for (const day of ['2027-01-01', '2027-04-15'])
      expect(codes(late(['y2026'], [...left, moved(day, '121', '40', '0')]))).toEqual([
        'ack:RESULT_LATE',
        'ack:RESULT_MOVED',
      ]);
    // That year's own closing, on its last day, is no transfer.
    expect(codes(late(['y2026'], [...left, moved('2027-12-31', '121', '0', '9')]))).toEqual([
      'ack:RESULT_LATE',
    ]);
    // Two closed years, with a transfer by hand in the second.
    const byHand = [...left, moved('2027-05-10', '121', '40', '0')];
    const twice = late(['y2026', 'y2027'], byHand);
    expect(twice.effect!.date).toBe('2028-01-01' as LocalDate);
    expect(codes(twice)).toEqual(['ack:RESULT_LATE', 'ack:RESULT_MOVED']);
    // No open year configured.
    expect(codes(late(['y2026', 'y2027', 'y2028'], left))).toContain('block:YEAR_END');
  });

  test('two years that cancel on 121 name the earlier one', () => {
    const cancelled = transfer(
      [moved('2025-12-31', '121', '40', '0'), moved('2026-12-31', '121', '0', '40')],
      [tagged(TAG, '121', '0', '40')],
    );
    expect(codes(cancelled)).toEqual(['block:NOTHING_TO_TRANSFER']);
    expect(cancelled.issues[0]!.message).toContain('cel rămas de la 31.12.2025 (-40,00 lei)');
    expect(transfer([]).issues[0]!.message).toBe('Contul 121 nu are rezultat de preluat.');
  });

  test('asks when 121 moved later in the year, as a transfer by hand would', () => {
    const evaluation = transfer(
      [...year2026, moved('2027-04-15', '121', '40', '0'), moved('2027-04-15', '129', '0', '2')],
      [tagged(TAG, '121', '60', '100')],
    );
    expect(codes(evaluation)).toEqual(['ack:RESULT_MOVED']);
  });

  test('asks when the year began with a result on 121 and was not closed by the closing note', () => {
    const evaluation = transfer(
      [moved('2026-12-31', '121', '0', '40'), moved('2027-12-31', '121', '0', '70')],
      [],
      '2027-12-31',
    );
    expect(codes(evaluation)).toEqual(['ack:OTHER_RESULT']);
  });
});

describe('the legal reserve', () => {
  const reserve = (amount: string, profit: string, capital: string, held = '0', tax = '0') => {
    const input = { yearEnd: '2026-12-31', amount, evidenceId: EVIDENCE };
    return legalReserve.evaluate(
      input,
      books(
        legalReserve.plan(input),
        [moved('2020-01-01', '1012', '0', capital), moved('2025-12-31', '1061', '0', held)],
        [
          tagged(resultTag('2026-12-31'), '121', '0', profit),
          tagged(resultTag('2026-12-31'), '691', '0', tax),
        ],
      ),
      rules(),
    );
  };

  test('never exceeds the profit it comes from', () => {
    expect(codes(reserve('1200', '1000', '50000'))).toEqual(['block:RESERVE_PROFIT']);
    expect(codes(reserve('1000', '1000', '50000'))).toEqual([]);
  });

  test('above a fifth of the capital it is confirmed', () => {
    // A fifth of 200 is 40.
    expect(codes(reserve('900', '10000', '200'))).toEqual(['ack:LEGAL_RESERVE_CAP']);
    // 500 of 5,000: 450 held and 50 more reach 500 of the cap of 1,000.
    expect(codes(reserve('550', '11000', '5000', '450'))).toEqual([]);
    expect(codes(reserve('551', '11000', '5000', '450'))).toEqual(['ack:LEGAL_RESERVE_CAP']);
  });

  test('its minimum counts the profit before the profit tax', () => {
    // 84,800 after 15,200 of tax: 5% of 100,000 is 5,000, not 4,240.
    expect(codes(reserve('4999.99', '84800', '100000', '0', '15200'))).toEqual([
      'ack:LEGAL_RESERVE',
    ]);
    expect(codes(reserve('5000', '84800', '100000', '0', '15200'))).toEqual([]);
  });

  test('a closing that did not tag 691 gives an approximate minimum, and says so', () => {
    const input = { yearEnd: '2026-12-31', amount: '4999.99', evidenceId: EVIDENCE };
    const with691 = (tax: Move[]) =>
      legalReserve.evaluate(
        input,
        books(
          legalReserve.plan(input),
          [moved('2020-01-01', '1012', '0', '100000'), ...tax],
          [tagged(resultTag('2026-12-31'), '121', '0', '84800')],
        ),
        rules(),
      );
    const asked = with691([
      moved('2026-12-31', '691', '15200', '0'),
      moved('2026-12-31', '691', '0', '15200'),
    ]);
    expect(codes(asked)).toEqual(['ack:LEGAL_RESERVE']);
    expect(asked.issues[0]!.message).toContain('Minimul este aproximativ');
    // Without a profit tax (a micro-enterprise), 5% of 84,800 is 4,240.
    expect(codes(with691([]))).toEqual([]);
  });
});

describe('the dividends’ limit', () => {
  const shareholders = (amount: string) => [{ partyId: PERSON, amount }];
  const interim = (amount: string, moves: Move[], more: Record<string, string> = {}) => {
    const input = interimInput.parse({
      date: '2026-08-10',
      evidenceId: EVIDENCE,
      statementsEvidenceId: EVIDENCE,
      quarterEnd: '2026-06-30',
      reserves: '0',
      fromReserves: '0',
      shareholders: shareholders(amount),
      ...more,
    });
    return interimDistribution.evaluate(input, booksOf(interimDistribution, input, moves), rules());
  };
  const annual = (amount: string, moves: Move[], date = '2026-05-10') => {
    const input = distributionInput.parse({
      date,
      evidenceId: EVIDENCE,
      shareholders: shareholders(amount),
    });
    return dividendDistribution.evaluate(
      input,
      booksOf(dividendDistribution, input, moves),
      rules(),
    );
  };
  const profit = moved('2026-06-30', '704', '0', '50000');
  const loss = moved('2026-03-01', '1174', '30000', '0');

  test('an interim dividend comes after a loss carried on 1174', () => {
    expect(codes(interim('20000', [profit, loss]))).toEqual(['ack:INTERIM_STATEMENTS']);
    expect(codes(interim('20000.01', [profit, loss]))).toEqual(['block:DISTRIBUTABLE']);
    // Less the reserve due.
    expect(codes(interim('17500.01', [profit, loss], { reserves: '2500' }))).toEqual([
      'block:DISTRIBUTABLE',
    ]);
    // A gain on 1174 does not raise it.
    expect(codes(interim('50000.01', [profit, moved('2026-03-01', '1174', '0', '9')]))).toEqual([
      'block:DISTRIBUTABLE',
    ]);
  });

  test('an interim dividend reversed frees the limit, one that stands does not', () => {
    const first = moved('2026-05-02', '463', '10000', '0');
    expect(codes(interim('50000', [profit, first]))).toEqual(['block:DISTRIBUTABLE']);
    expect(
      codes(interim('50000', [profit, first, moved('2026-05-20', '463', '0', '10000')])),
    ).toEqual(['ack:INTERIM_STATEMENTS']);
  });

  test('last year’s interim dividends count until the annual ones regularize them', () => {
    // 2025's 80,000 is on 1171 from 1 January; 60,000 of it was already paid as interim dividends.
    const moves = [
      moved('2026-01-01', '1171', '0', '80000'),
      moved('2025-10-05', '463', '60000', '0'),
    ];
    expect(codes(interim('20000', moves))).toEqual(['ack:INTERIM_STATEMENTS']);
    expect(codes(interim('20000.01', moves))).toEqual(['block:DISTRIBUTABLE']);
  });

  test('the annual distribution comes after the losses carried too', () => {
    const retained = moved('2026-01-01', '1171', '0', '80000');
    expect(codes(annual('80000', [retained]))).toEqual([]);
    expect(codes(annual('50000', [retained, loss]))).toEqual([]);
    expect(codes(annual('50000.01', [retained, loss]))).toEqual(['block:DISTRIBUTABLE']);
  });

  // Capital 100,000 and 20,000 retained.
  const capital = moved('2020-01-01', '1012', '0', '100000');
  const kept = moved('2024-12-31', '1171', '0', '20000');
  const messages = (evaluation: Evaluation) => evaluation.issues.map((issue) => issue.message);

  test('last year’s loss still on 121 comes off the annual dividend', () => {
    const loss2025 = moved('2025-12-31', '121', '5000', '0');
    expect(codes(annual('15000', [capital, kept, loss2025]))).toEqual([]);
    const over = annual('15000.01', [capital, kept, loss2025]);
    expect(codes(over)).toEqual(['block:DISTRIBUTABLE']);
    expect(messages(over)[0]).toContain('year.transferResult');
    // Carried to 1171, the same limit, and nothing left to name.
    const carried = [
      moved('2026-01-01', '1171', '5000', '0'),
      moved('2026-01-01', '121', '0', '5000'),
    ];
    expect(codes(annual('15000', [capital, kept, loss2025, ...carried]))).toEqual([]);
    const after = annual('15000.01', [capital, kept, loss2025, ...carried]);
    expect(codes(after)).toEqual(['block:DISTRIBUTABLE']);
    expect(messages(after)[0]).not.toContain('year.transferResult');
    // On its accounts still, before the closing.
    expect(
      codes(annual('15000.01', [capital, kept, moved('2025-11-30', '628', '5000', '0')])),
    ).toEqual(['block:DISTRIBUTABLE']);
    // A loss above the retained profit leaves nothing, with net assets above half of the capital.
    expect(
      codes(annual('0.01', [capital, kept, moved('2025-12-31', '121', '60000', '0')])),
    ).toEqual(['block:DISTRIBUTABLE']);
  });

  test('a profit still on 121 adds nothing, and the current year’s closing is not last year’s', () => {
    const gain = moved('2025-12-31', '121', '0', '30000');
    expect(codes(annual('20000', [capital, kept, gain]))).toEqual([]);
    expect(codes(annual('20000.01', [capital, kept, gain]))).toEqual(['block:DISTRIBUTABLE']);
    const closing = [
      moved('2026-06-30', '628', '9000', '0'),
      moved('2026-12-31', '628', '0', '9000'),
      moved('2026-12-31', '121', '9000', '0'),
    ];
    expect(codes(annual('20000', [capital, kept, ...closing], '2026-12-31'))).toEqual([]);
  });

  test('the current year’s monthly closings on 121 neither hide nor raise last year’s loss', () => {
    const loss2025 = moved('2025-12-31', '121', '5000', '0');
    const month = (debit: string, credit: string) => moved('2026-03-31', '121', debit, credit);
    // This year's own loss is no ended year's.
    expect(codes(annual('20000', [capital, kept, month('4000', '0')]))).toEqual([]);
    // 5,000 of 2025 stays, under this year's profit, its loss, and a dividend already decided.
    const paid = [
      moved('2026-02-01', '1171', '1000', '0'),
      moved('2026-02-01', '457', '0', '1000'),
    ];
    for (const more of [[month('0', '9000')], [month('4000', '0')]]) {
      expect(codes(annual('15000', [capital, kept, loss2025, ...more]))).toEqual([]);
      expect(codes(annual('15000.01', [capital, kept, loss2025, ...more]))).toEqual([
        'block:DISTRIBUTABLE',
      ]);
      expect(codes(annual('14000.01', [capital, kept, loss2025, ...more, ...paid]))).toEqual([
        'block:DISTRIBUTABLE',
      ]);
    }
    // Carried by hand in April, beside this year's profit: 1171 already holds it.
    const byHand = [
      moved('2026-04-15', '121', '0', '5000'),
      moved('2026-04-15', '1171', '5000', '0'),
    ];
    const after = annual('15000.01', [capital, kept, loss2025, month('0', '9000'), ...byHand]);
    expect(codes(after)).toEqual(['block:DISTRIBUTABLE']);
    expect(messages(after)[0]).not.toContain('year.transferResult');
    expect(codes(annual('15000', [capital, kept, loss2025, ...byHand]))).toEqual([]);
  });

  test('only the entries that take last year’s loss off 121 lower it', () => {
    // 20,000 retained and a loss of 3,000 for 2025 on 121; other reserves of 8,000.
    const base = [
      capital,
      kept,
      moved('2020-01-01', '1068', '0', '8000'),
      moved('2025-12-31', '121', '3000', '0'),
    ];
    const entry = (date: string, debit: string, credit: string, amount: string) => [
      moved(date, debit, amount, '0'),
      moved(date, credit, '0', amount),
    ];
    /** Holds the limit to the ban, on the annual dividend; the loss it names, if any. */
    const limit = (lei: number, ...entries: Move[][]) => {
      const moves = [...base, ...entries.flat()];
      expect(codes(annual(`${lei}`, moves, '2026-07-20'))).toEqual([]);
      const over = annual(`${lei}.01`, moves, '2026-07-20');
      expect(codes(over)).toEqual(['block:DISTRIBUTABLE']);
      return messages(over)[0]!.includes('year.transferResult');
    };
    const byHand = entry('2026-04-15', '1171', '121', '3000');
    const covered = entry('2026-04-15', '1068', '121', '3000');
    const monthly = [
      moved('2026-03-31', '704', '9000', '0'),
      moved('2026-03-31', '628', '0', '4000'),
      moved('2026-03-31', '121', '4000', '9000'),
    ];
    expect(limit(17000)).toBe(true);
    expect(limit(17000, byHand)).toBe(false);
    // Retained profit moved into the capital, and a reserve set aside from the year's profit.
    expect(
      limit(
        12000,
        monthly,
        entry('2026-05-01', '1171', '1012', '5000'),
        entry('2026-06-30', '129', '1061', '400'),
      ),
    ).toBe(true);
    // Covered on 121 itself.
    for (const account of ['1068', '1061', '1041', '1012', '1174', '456', '5121'])
      expect(
        limit(
          account === '1174' ? 17000 : 20000,
          monthly,
          entry('2026-04-15', account, '121', '3000'),
        ),
      ).toBe(false);
    // The legal reserve in part, and with other reserves in one note.
    expect(limit(19000, entry('2026-04-15', '1061', '121', '2000'))).toBe(true);
    expect(
      limit(20000, [
        moved('2026-04-15', '1061', '2000', '0'),
        moved('2026-04-15', '1068', '1000', '0'),
        moved('2026-04-15', '121', '0', '3000'),
      ]),
    ).toBe(false);
    // A revaluation reserve covers no loss: it is off 121, and refused for what it is.
    const revalued = annual(
      '17000.01',
      [...base, ...entry('2026-04-15', '1058', '121', '2000')],
      '2026-07-20',
    );
    expect(codes(revalued)).toEqual(['block:DISTRIBUTABLE']);
    expect(messages(revalued)[0]).toContain('(1000.00 lei) este încă în contul 121');
    expect(messages(revalued)[0]).toContain(
      '2000.00 lei au fost scoși din contul 121 pe seama contului 1058',
    );
    expect(limit(17000, entry('2026-04-15', '1058', '121', '3000'))).toBe(false);
    expect(limit(17000, byHand, monthly, entry('2026-06-30', '129', '1061', '400'))).toBe(false);

    // Reversed, in black and in red: the loss is back on 121.
    for (const reversal of [
      entry('2026-05-02', '121', '1068', '3000'),
      entry('2026-05-02', '1068', '121', '-3000'),
    ])
      expect(limit(17000, covered, reversal)).toBe(true);
    // In two entries, the first alone, and beyond the loss.
    const first = entry('2026-02-15', '1068', '121', '1000');
    expect(limit(18000, first)).toBe(true);
    expect(limit(20000, first, entry('2026-04-15', '1068', '121', '2000'))).toBe(false);
    expect(limit(20000, first, entry('2026-04-15', '1068', '121', '2500'))).toBe(false);
    // In the note of a monthly closing, of a profit (5,000) or of a loss (5,000).
    for (const [revenue, expenses, debit, credit] of [
      ['9000', '4000', '4000', '12000'],
      ['4000', '9000', '9000', '7000'],
    ] as const)
      expect(
        limit(17000, [
          moved('2026-04-30', '704', revenue, '0'),
          moved('2026-04-30', '628', '0', expenses),
          moved('2026-04-30', '121', debit, credit),
          moved('2026-04-30', '1171', '3000', '0'),
        ]),
      ).toBe(false);
    // After the decision, it is still a loss of that day.
    expect(limit(17000, entry('2026-07-21', '1068', '121', '3000'))).toBe(true);
  });

  test('what may cover a loss is read only for books with one', () => {
    const input = distributionInput.parse({
      date: '2026-07-20',
      evidenceId: EVIDENCE,
      shareholders: shareholders('1'),
    });
    const read = (...moves: Move[]) =>
      dividendDistribution.followUp!(
        input,
        books(dividendDistribution.plan(input), [capital, kept, ...moves]),
      )?.entriesBetween?.map((query) => query.with.includes('10'));
    // The entries between 121 and 117 alone, which may move the current year's profit.
    expect(read()).toEqual([false]);
    expect(read(moved('2025-12-31', '121', '0', '3000'))).toEqual([false]);
    expect(read(moved('2025-12-31', '121', '3000', '0'))).toEqual([true]);
  });

  describe('this year’s profit moved to 117 before the year ends', () => {
    const entry = (date: string, debit: string, credit: string, amount: string) => [
      moved(date, debit, amount, '0'),
      moved(date, credit, '0', amount),
    ];
    const loss2025 = moved('2026-01-01', '121', '3000', '0');
    const sale = moved('2026-04-10', '704', '0', '5000');
    const closing = entry('2026-04-30', '704', '121', '5000');
    /** Holds the annual limit to the ban; the message past it. */
    const limit = (lei: number, moves: Move[], date = '2026-07-20') => {
      expect(codes(annual(`${lei}`, [capital, kept, ...moves], date))).toEqual([]);
      const over = annual(`${lei}.01`, [capital, kept, ...moves], date);
      expect(codes(over)).toEqual(['block:DISTRIBUTABLE']);
      return messages(over)[0]!;
    };
    const early = 'din profitul exercițiului în curs';

    test('whole, in part, and in the closing’s own note', () => {
      const whole = [sale, ...closing, ...entry('2026-05-02', '121', '1171', '5000')];
      expect(limit(20000, whole)).toContain(early);
      const text = limit(17000, [loss2025, ...whole]);
      expect(text).toContain('5000.00 lei din profitul exercițiului în curs');
      expect(text).toMatch(/prin nota nr\. \d+ din 2026-05-02\. /);
      expect(text).toContain('Stornați nota;');
      expect(text).toContain('dividends.interim');
      expect(text).toContain('cel mult 17000.00 lei');
      const part = [sale, ...closing, ...entry('2026-05-02', '121', '1171', '1500')];
      expect(limit(20000, part)).toContain(`1500.00 lei ${early}`);
      expect(
        limit(20000, [
          sale,
          moved('2026-04-30', '704', '5000', '0'),
          moved('2026-04-30', '121', '5000', '5000'),
          moved('2026-04-30', '1171', '0', '5000'),
        ]),
      ).toContain(`5000.00 lei ${early}`);
      // After the decision it is not in the books of that day.
      expect(limit(20000, [sale, ...entry('2026-07-21', '121', '1171', '5000')])).not.toContain(
        early,
      );
    });

    test('reversed, the note left standing is the one named', () => {
      const first = entry('2026-05-02', '121', '1171', '2000');
      const second = entry('2026-05-03', '121', '1171', '3000');
      const back = entry('2026-05-04', '1171', '121', '3000');
      const red = entry('2026-05-04', '121', '1171', '-3000');
      for (const reversal of [back, red]) {
        const text = limit(20000, [sale, ...closing, ...first, ...second, ...reversal]);
        expect(text).toContain(`2000.00 lei ${early}`);
        expect(text).toContain('din 2026-05-02. ');
        expect(text).not.toContain('2026-05-03');
      }
      // The earlier one reversed: the later one stands, alone.
      const later = limit(20000, [
        sale,
        ...closing,
        ...first,
        ...second,
        ...entry('2026-05-04', '1171', '121', '2000'),
      ]);
      expect(later).toContain(`3000.00 lei ${early}`);
      expect(later).toMatch(/prin nota nr\. \d+ din 2026-05-03\. /);
      const both = limit(20000, [sale, ...closing, ...first, ...second]);
      expect(both).toContain('prin notele nr. ');
      expect(both).toContain('Stornați notele;');
      expect(limit(20000, [sale, ...closing, ...second, ...back])).not.toContain(early);
    });

    test('beside a loss of the ended year carried or covered', () => {
      const move = [sale, ...closing, ...entry('2026-05-02', '121', '1171', '5000')];
      const carried = entry('2026-02-15', '1171', '121', '3000');
      expect(limit(17000, [loss2025, ...carried, ...move])).toContain('cel mult 17000.00 lei');
      const reserve = moved('2020-01-01', '1068', '0', '8000');
      const covered = entry('2026-02-15', '1068', '121', '3000');
      expect(limit(20000, [reserve, loss2025, ...covered, ...move])).not.toContain(
        'year.transferResult',
      );
      // It hides no loss carried on 1174 either.
      const errors = moved('2026-01-05', '1174', '4000', '0');
      expect(
        limit(16000, [errors, sale, ...closing, ...entry('2026-05-02', '121', '1174', '4000')]),
      ).toContain(`4000.00 lei ${early}`);
    });

    test('the ended year’s profit is carried on 1 January, or by hand later', () => {
      const profit2025 = moved('2025-12-31', '121', '0', '6000');
      const january = entry('2026-01-01', '121', '1171', '6000');
      const march = entry('2026-03-10', '121', '1171', '6000');
      expect(limit(26000, [profit2025, ...january])).not.toContain(early);
      expect(limit(26000, [profit2025, ...march])).not.toContain(early);
      // Beyond it, only the later note is this year's profit.
      const more = entry('2026-05-02', '121', '1171', '5000');
      for (const transfer of [january, march]) {
        const text = limit(26000, [profit2025, ...transfer, sale, ...closing, ...more]);
        expect(text).toContain(`5000.00 lei ${early}`);
        expect(text).toMatch(/prin nota nr\. \d+ din 2026-05-02\. /);
      }
    });

    test('a loss moved early raises nothing', () => {
      const expense = moved('2026-04-10', '628', '5000', '0');
      const moves = [
        expense,
        ...entry('2026-04-30', '121', '628', '5000'),
        ...entry('2026-05-02', '1171', '121', '5000'),
      ];
      expect(limit(15000, moves)).not.toContain(early);
    });

    test('once the year ends, it is retained profit; two years', () => {
      const moves = [
        sale,
        ...closing,
        ...entry('2026-05-02', '121', '1171', '5000'),
        ...entry('2026-11-30', '5121', '704', '3000'),
        ...entry('2026-12-31', '704', '121', '3000'),
      ];
      // The rest of 2026 is still on 121, then carried.
      expect(limit(25000, moves, '2027-06-10')).not.toContain(early);
      const carried = [...moves, ...entry('2027-01-01', '121', '1171', '3000')];
      expect(limit(28000, carried, '2027-06-10')).not.toContain(early);
      // 2027's own profit moved early is held back in its turn.
      const again = [
        ...carried,
        ...entry('2027-03-31', '5121', '121', '900'),
        ...entry('2027-04-02', '121', '1171', '900'),
      ];
      expect(limit(28000, again, '2027-06-10')).toContain(`900.00 lei ${early}`);
    });

    test('the interim dividend counts it once', () => {
      const june = moved('2026-06-30', '704', '0', '5000');
      const moves = [capital, kept, june, ...entry('2026-07-02', '121', '1171', '5000')];
      expect(codes(interim('25000', moves))).toEqual(['ack:INTERIM_STATEMENTS']);
      const over = interim('25000.01', moves);
      expect(codes(over)).toEqual(['block:DISTRIBUTABLE']);
      expect(messages(over)[0]).toContain(`5000.00 lei ${early}`);
    });
  });

  test('last year’s loss still on 121 comes off the interim dividend', () => {
    const loss2025 = moved('2025-12-31', '121', '5000', '0');
    expect(codes(interim('65000', [capital, kept, profit, loss2025]))).toEqual([
      'ack:INTERIM_STATEMENTS',
    ]);
    const over = interim('65000.01', [capital, kept, profit, loss2025]);
    expect(codes(over)).toEqual(['block:DISTRIBUTABLE']);
    expect(messages(over)[0]).toContain('year.transferResult');
  });

  // Legea nr. 31/1990 art. 69^1 alin. (2): own shares bought back lower the net assets and leave
  // the retained profit as it was.
  const own = (amount: string, date = '2025-12-31') => moved(date, '1091', amount, '0');
  test('no dividends while the net assets are below half of the capital', () => {
    const june = '2026-06-10';
    expect(codes(annual('20000', [capital, kept, own('70000')], june))).toEqual([]);
    expect(codes(annual('20000', [capital, kept, own('70000.01')], june))).toEqual([
      'block:NET_ASSETS',
    ]);
    // Restored by the day of the decision: capital raised on a share premium.
    const premium = moved('2026-04-01', '1041', '0', '20000.01');
    expect(codes(annual('20000', [capital, kept, own('90000.02'), premium], june))).toEqual([
      'block:NET_ASSETS',
    ]);
    expect(codes(annual('20000', [capital, kept, own('70000.01'), premium], june))).toEqual([]);
    // Before the law, nothing.
    expect(
      codes(annual('20000', [capital, kept, own('90000', '2024-12-31')], '2025-12-17')),
    ).toEqual([]);
    // This year's loss is in no approved annual statements.
    expect(
      codes(annual('20000', [capital, kept, moved('2026-03-31', '628', '90000', '0')], june)),
    ).toEqual([]);
  });

  test('until 31 May the last approved statements may be the year before’s', () => {
    // Below half on 31 December 2025 only: asked, naming that date; refused from June.
    const late = [capital, kept, own('70000.01')];
    const asked = annual('20000', late, '2026-05-31');
    expect(codes(asked)).toEqual(['ack:NET_ASSETS']);
    expect(messages(asked)[0]).toContain('cele de la 2025-12-31');
    expect(codes(annual('20000', late, '2026-06-01'))).toEqual(['block:NET_ASSETS']);
    // Below half in both: refused whichever is approved.
    const both = [capital, kept, own('70000.01', '2024-12-31')];
    expect(codes(annual('20000', both, '2026-05-31'))).toEqual(['block:NET_ASSETS']);
    // Below half on 31 December 2024 only, restored in part in 2025 to 60,000: no more below.
    const restored = [...both, moved('2025-05-01', '1041', '0', '10000.01')];
    expect(codes(annual('20000', restored, '2026-05-10'))).toEqual([]);
  });

  test('books begun after the statements’ end ask a person', () => {
    const opened = (date: string) => [
      moved(date, '1012', '0', '100000'),
      moved(date, '1171', '0', '20000'),
      moved(date, '1091', '90000', '0'),
    ];
    // An opening on 1 January is the balance at the year's end.
    expect(codes(annual('20000', opened('2026-01-01'), '2026-06-10'))).toEqual([
      'block:NET_ASSETS',
    ]);
    const asked = annual('20000', opened('2026-03-01'));
    expect(codes(asked)).toEqual(['ack:NET_ASSETS']);
    expect(asked.effect).not.toBeNull();
    // Net assets that cover the capital read nothing of the decision's day: the month's other
    // entries, approved with the decision, do not change it.
    const input = distributionInput.parse({
      date: '2026-05-10',
      evidenceId: EVIDENCE,
      shareholders: shareholders('20000'),
    });
    expect(
      dividendDistribution.followUp!(
        input,
        books(dividendDistribution.plan(input), [capital, kept]),
      )?.turnover,
    ).toEqual([]);
  });

  test('an interim dividend reads the interim statements’ net assets', () => {
    // 100,000 + 20,000 − 90,000 + 15,000 of the half-year: 45,000, under 50,000.
    const half = moved('2026-06-30', '704', '0', '15000');
    expect(codes(interim('10000', [capital, kept, own('90000'), half]))).toEqual([
      'block:NET_ASSETS',
    ]);
    expect(codes(interim('10000', [capital, kept, own('85000'), half]))).toEqual([
      'ack:INTERIM_STATEMENTS',
    ]);
  });

  test('the law’s share is read into 2027, and a day past its review refuses a dividend', () => {
    const late = [capital, kept, own('70000.01')];
    const day = (date: string) => {
      const evaluation = annual('20000', late, date);
      return codes(evaluation);
    };
    expect(day('2027-06-30')).toEqual(['block:NET_ASSETS']);
    expect(day('2027-07-01')).toEqual(['block:RULE_GAP']);
  });
});

describe('a shareholder’s loan given back', () => {
  const capital = moved('2020-01-01', '1012', '0', '100000');
  const lost = (amount: string, date = '2025-12-31') => moved(date, '121', amount, '0');
  const repaid = (date: string, moves: Move[]) => {
    const day = date as LocalDate;
    const plan = { turnover: calendarApprovedEnds(day).flatMap(statementsQueries) };
    return loanRepaymentNetAssets(books(plan, moves), rules(), day);
  };

  test('is confirmed while the last approved statements show less than half of the capital', () => {
    expect(repaid('2026-06-10', [capital, lost('50000')])).toEqual([]);
    const [asked] = repaid('2026-06-10', [capital, lost('50000.01')]);
    expect([asked!.severity, asked!.code]).toEqual(['ack', 'SHAREHOLDER_LOAN_REPAYMENT']);
    expect(asked!.message).toContain(
      'pentru obligațiile bugetare restante administrate de organul fiscal central',
    );
  });

  test('until 31 May the year before is read too, and the message names the date', () => {
    // Below half on 31 December 2024, restored in 2025.
    const moves = [capital, lost('60000', '2024-12-31'), moved('2025-06-30', '1041', '0', '60000')];
    const [asked] = repaid('2026-02-10', moves);
    expect(asked!.message).toContain('cele de la 2024-12-31,');
    expect(repaid('2026-06-01', moves)).toEqual([]);
    // Below half since 2025: asked in February too, naming 2025.
    expect(repaid('2026-02-10', [capital, lost('60000')])[0]!.message).toContain(
      'cele de la 2025-12-31,',
    );
  });

  test('a day past the rule’s review asks, never refuses: the payment already left', () => {
    const [asked, ...more] = repaid('2027-07-01', [capital, lost('40000')]);
    expect(more).toEqual([]);
    expect([asked!.severity, asked!.code]).toEqual(['ack', 'SHAREHOLDER_LOAN_REPAYMENT']);
    expect(repaid('2027-07-01', [capital])).toEqual([]);
    // On 1 January 2027 the share is held.
    expect(repaid('2027-01-04', [capital, lost('40000')])).toEqual([]);
  });
});
