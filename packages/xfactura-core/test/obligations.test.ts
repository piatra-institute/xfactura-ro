import { describe, expect, test } from 'bun:test';
import {
  obligationDefinitions,
  obligationDue,
  obligationVersions,
  type ObligationKind,
} from '../src/ro/obligations';
import { profitDeadlineVersions } from '../src/ro/profit/parameters';
import { clauses } from '../src/ro/sources';
import { ParameterRegister, RuleContext, RuleGapError } from '../src/rules';
import type { LocalDate } from '../src/time';

const rules = () =>
  new RuleContext(
    new ParameterRegister(obligationDefinitions, [
      ...obligationVersions,
      ...profitDeadlineVersions,
    ]),
    'preview',
  );
const due = (kind: ObligationKind, start: string, end: string) => {
  const result = obligationDue(kind, { start: start as LocalDate, end: end as LocalDate }, rules());
  return { ...result, nominal: String(result.nominal), due: String(result.due) };
};

describe('filing deadlines', () => {
  test('the 25th of the next month, moved to the next working day', () => {
    expect(due('D300', '2026-10-01', '2026-10-31')).toMatchObject({
      nominal: '2026-11-25',
      due: '2026-11-25',
      versions: ['ro.deadline.D300/2016-01-01', 'ro.deadline.shift/2016-01-01'],
    });
    // 25 October 2026 is a Sunday.
    expect(due('D112', '2026-09-01', '2026-09-30')).toMatchObject({
      nominal: '2026-10-25',
      due: '2026-10-26',
    });
    expect(due('D100.micro', '2026-07-01', '2026-09-30').due).toBe('2026-10-26');
  });

  test('what falls due on 25 December is due on 21 December, or the working day before', () => {
    expect(due('D300', '2026-11-01', '2026-11-30')).toMatchObject({
      nominal: '2026-12-25',
      due: '2026-12-21',
    });
    // 21 December 2025 is a Sunday.
    expect(due('D112', '2025-11-01', '2025-11-30').due).toBe('2025-12-19');
  });

  test('D406 at the end of the next month, D205 in February', () => {
    // 31 October 2026 is a Saturday.
    expect(due('D406', '2026-07-01', '2026-09-30')).toMatchObject({
      nominal: '2026-10-31',
      due: '2026-11-02',
    });
    expect(due('D406', '2026-11-01', '2026-11-30').due).toBe('2026-12-31');
    expect(due('D205', '2026-01-01', '2026-12-31')).toMatchObject({
      nominal: '2027-02-28',
      due: '2027-03-01',
    });
  });

  test('D394 on the 30th, in February on its last day', () => {
    // 30 November and 1 December 2026 are public holidays.
    expect(due('D394', '2026-10-01', '2026-10-31')).toMatchObject({
      nominal: '2026-11-30',
      due: '2026-12-02',
    });
    // 28 February 2026 is a Saturday; 2024 is a leap year.
    expect(due('D394', '2026-01-01', '2026-01-31')).toMatchObject({
      nominal: '2026-02-28',
      due: '2026-03-02',
    });
    expect(due('D394', '2024-01-01', '2024-01-31').nominal).toBe('2024-02-29');
    expect(due('D394', '2026-07-01', '2026-09-30').due).toBe('2026-10-30');
  });

  test('D212 on 25 May of the year after the income’s', () => {
    expect(due('D212', '2025-01-01', '2025-12-31')).toMatchObject({
      nominal: '2026-05-25',
      due: '2026-05-25',
      versions: ['ro.deadline.D212/2025-01-01', 'ro.deadline.shift/2016-01-01'],
    });
    expect(due('D212', '2026-01-01', '2026-12-31').due).toBe('2027-05-25');
  });

  test('the statements and the assets file by 31 May of the next year, whatever its length', () => {
    for (const kind of ['S1003', 'S1005', 'D406.assets'] as const) {
      // 31 May 2026 is a Sunday and 1 June a public holiday.
      expect(due(kind, '2025-01-01', '2025-12-31')).toMatchObject({
        nominal: '2026-05-31',
        due: '2026-06-02',
      });
      expect(due(kind, '2025-01-01', '2025-12-31').conflict).toBeUndefined();
      expect(due(kind, '2026-01-01', '2026-12-31')).toMatchObject({
        nominal: '2027-05-31',
        due: '2027-05-31',
      });
      // 2028 is a leap year: 150 days after 2027 would end on 29 May.
      expect(due(kind, '2027-01-01', '2027-12-31')).toMatchObject({
        nominal: '2028-05-31',
        due: '2028-05-31',
      });
    }
  });

  test('D204 on the last day of February, one reading: OPANAF 138/2026 follows the Code', () => {
    // 28 February 2026 is a Saturday, 28 February 2027 a Sunday.
    expect(due('D204', '2025-01-01', '2025-12-31')).toMatchObject({
      nominal: '2026-02-28',
      due: '2026-03-02',
      versions: ['ro.deadline.D204/2025-01-01', 'ro.deadline.shift/2016-01-01'],
    });
    expect(due('D204', '2025-01-01', '2025-12-31').conflict).toBeUndefined();
    expect(due('D204', '2026-01-01', '2026-12-31').due).toBe('2027-03-01');
  });

  test('the micro tax of quarter IV: 25 June for 2021 to 2025, 25 January before and after', () => {
    const quarter4 = (year: number) => due('D100.micro', `${year}-10-01`, `${year}-12-31`).nominal;
    expect([2020, 2021, 2025, 2026].map(quarter4)).toEqual([
      '2021-01-25',
      '2022-06-25',
      '2026-06-25',
      '2027-01-25',
    ]);
    // The other quarters of those years keep the 25th of the next month.
    expect(due('D100.micro', '2025-07-01', '2025-09-30').nominal).toBe('2025-10-25');
  });

  test('leaving the micro regime in the year: 15 days from the day it happened', () => {
    expect(due('D700.micro_exit', '2026-08-10', '2026-08-10')).toMatchObject({
      nominal: '2026-08-25',
      due: '2026-08-25',
    });
    // 15 August 2026 is a Saturday and a public holiday.
    expect(due('D700.micro_exit', '2026-07-31', '2026-07-31')).toMatchObject({
      nominal: '2026-08-15',
      due: '2026-08-17',
    });
    // Leaving from 1 January keeps 31 March, both readings shown.
    expect(due('D700.micro_exit_january', '2025-01-01', '2025-12-31').due).toBe('2026-03-31');
    // Changes of 1 January 2025, counted from 2024, by the Code as it read in 2025.
    for (const kind of ['D700.micro_entry', 'D700.micro_exit_january'] as const) {
      const { due: day, versions } = due(kind, '2024-01-01', '2024-12-31');
      expect(day).toBe('2025-03-31');
      expect(versions).toContain(`ro.deadline.${kind}/2024-01-01`);
    }
  });

  test("the VAT period's D700: 25 January, or 5 working days after the acquisition's month", () => {
    // 25 January 2026 is a Sunday; 2027's is a Monday.
    expect(due('D700.vat_quarterly', '2025-01-01', '2025-12-31').due).toBe('2026-01-26');
    expect(due('D700.vat_quarterly', '2026-01-01', '2026-12-31').due).toBe('2027-01-25');
    // From Monday 1 June 2026, a public holiday (Pentecost and Children's Day): 2 to 8 June.
    expect(due('D700.vat_monthly', '2026-05-01', '2026-05-31').due).toBe('2026-06-08');
    // 1, 2, 6 and 7 January are public holidays, and two weekends fall between.
    expect(due('D700.vat_monthly', '2026-12-01', '2026-12-31').due).toBe('2027-01-12');
    // 25 January 2025 is a Saturday; 1 December 2025 a public holiday.
    expect(due('D700.vat_quarterly', '2024-01-01', '2024-12-31').due).toBe('2025-01-27');
    expect(due('D700.vat_monthly', '2025-11-01', '2025-11-30').due).toBe('2025-12-08');
  });

  test('the VAT period changed by the turnover: 15 days from 1 January, or both readings', () => {
    // 16 January 2026 is a Friday, 2027's a Saturday.
    expect(due('D700.vat_monthly_turnover', '2026-01-01', '2026-01-01').due).toBe('2026-01-16');
    expect(due('D700.vat_monthly_turnover', '2027-01-01', '2027-01-01').due).toBe('2027-01-18');
    expect(due('D700.vat_monthly_turnover', '2025-01-01', '2025-01-01').due).toBe('2025-01-16');
    const back = due('D700.vat_quarterly_turnover', '2026-01-01', '2026-01-01');
    expect(back).toMatchObject({ nominal: '2026-01-16', due: '2026-01-16' });
    expect(back.conflict?.map((reading) => String(reading.due))).toEqual([
      '2026-01-16',
      '2026-01-26',
    ]);
  });

  test('D390 cites the order in force for its month', () => {
    const cited = (start: string, end: string) => {
      const [id] = due('D390', start, end).versions;
      return obligationVersions.find((version) => version.id === id)!.clauses;
    };
    expect(cited('2020-01-01', '2020-01-31')).toContain('OPANAF591/2016:anexa4.pct.1.1');
    expect(cited('2020-02-01', '2020-02-29')).toContain('OPANAF705/2020:anexa4.pct.1.1');
    expect(cited('2026-11-01', '2026-11-30')).not.toContain('OPANAF591/2016:anexa4.pct.1.1');
  });

  test('the deadlines are read through 30 June 2027, and later periods are a gap', () => {
    expect(due('D300', '2027-01-01', '2027-01-31').due).toBe('2027-02-25');
    expect(due('D112', '2027-05-01', '2027-05-31').due).toBe('2027-06-25');
    expect(() => due('D300', '2027-07-01', '2027-07-31')).toThrow(RuleGapError);
  });

  test('a deadline before its source is a gap, never a guess', () => {
    expect(() => due('D394', '2016-01-01', '2016-01-31')).toThrow(RuleGapError);
    expect(() => due('D406', '2021-10-01', '2021-12-31')).toThrow(RuleGapError);
    // The texts read give D212's deadline from the income of 2025.
    expect(() => due('D212', '2024-01-01', '2024-12-31')).toThrow(RuleGapError);
  });

  test('every deadline cites registered clauses', () => {
    const known = new Set(clauses.map((clause) => clause.id));
    for (const version of [...obligationVersions, ...profitDeadlineVersions]) {
      for (const clause of version.clauses) expect(known.has(clause)).toBe(true);
      const value = version.value as { kind: string; readings?: { clauses: string[] }[] };
      for (const reading of value.readings ?? [])
        for (const clause of reading.clauses) expect(known.has(clause)).toBe(true);
    }
  });
});
