import { describe, expect, test } from 'bun:test';
import type { StatedAbsence } from 'xfactura-core/kernel';
import { monthSuspension } from 'xfactura-core/ro/payroll';
import type { LocalDate, Month } from 'xfactura-core/time';

const absence = (kind: StatedAbsence['kind'], from: string, to: string): StatedAbsence => ({
  kind,
  from: from as LocalDate,
  to: to as LocalDate,
});
const unpaid = (from: string, to: string) => absence('unpaid', from, to);
/** October 2026 has 22 working days, November 20, December 21. */
const of = (
  month: string,
  activeDays: number,
  stated: Record<string, StatedAbsence[]>,
  more: {
    workingDays?: number;
    sickDays?: number;
    startDate?: string;
    endDate?: string;
    unscheduled?: number;
  } = {},
) =>
  monthSuspension({
    month: month as Month,
    contract: {
      startDate: (more.startDate ?? '2025-01-06') as LocalDate,
      endDate: (more.endDate ?? null) as LocalDate | null,
    },
    workingDays: more.workingDays ?? 22,
    activeDays,
    sickDays: more.sickDays ?? 0,
    unscheduled: more.unscheduled,
    stated: Object.entries(stated).map(([key, absences]) => ({ month: key as Month, absences })),
  });

/** Nothing but these: every other count is zero, and no date is given. */
const counts = (more: Partial<ReturnType<typeof monthSuspension>> = {}) => ({
  suspended: 0,
  absent: 0,
  undecided: 0,
  unscheduled: 0,
  unexplained: 0,
  ...more,
});
const day = (date: string) => date as LocalDate;

describe('the days a contract was suspended', () => {
  test('counts unpaid leave, and tells the days nothing stated explains', () => {
    const leave = { '2026-10': [unpaid('2026-10-05', '2026-10-16')] };
    expect(of('2026-10', 12, leave)).toEqual(counts({ suspended: 10 }));
    expect(of('2026-10', 10, leave)).toEqual(counts({ suspended: 10, unexplained: 2 }));
    expect(of('2026-10', 12, {})).toEqual(counts({ unexplained: 10 }));
  });

  test('days the schedule leaves free explain what the absences do not, up to their number', () => {
    const none = { '2026-10': [] };
    expect(of('2026-10', 13, none, { unscheduled: 9 })).toEqual(counts({ unscheduled: 9 }));
    expect(of('2026-10', 12, none, { unscheduled: 9 })).toEqual(
      counts({ unscheduled: 9, unexplained: 1 }),
    );
    // A week of leave, Monday to Friday, takes 3 days of work and 2 of the schedule's free ones.
    const week = { '2026-10': [unpaid('2026-10-05', '2026-10-09')] };
    expect(of('2026-10', 10, week, { unscheduled: 9 })).toEqual(
      counts({ suspended: 3, unscheduled: 9 }),
    );
    // Two weeks stated at once or by their six days of work, and the whole month.
    const monday = (from: number) =>
      [from, from + 2, from + 4].map((date) => {
        const at = `2026-10-${String(date).padStart(2, '0')}`;
        return unpaid(at, at);
      });
    for (const leave of [[unpaid('2026-10-05', '2026-10-16')], [...monday(5), ...monday(12)]])
      expect(of('2026-10', 7, { '2026-10': leave }, { unscheduled: 9 })).toEqual(
        counts({ suspended: 6, unscheduled: 9 }),
      );
    const all = { '2026-10': [unpaid('2026-10-01', '2026-10-31')] };
    expect(of('2026-10', 0, all, { unscheduled: 9 })).toMatchObject({
      suspended: 13,
      unscheduled: 9,
      until: '2026-09-30',
    });
    // Every day of the schedule worked, beside a leave.
    expect(of('2026-10', 13, week, { unscheduled: 9 })).toMatchObject({ contradicted: 5 });
    // Free days that do not fit beside the days worked and the leave.
    for (const active of [14, 17])
      expect(of('2026-10', active, week, { unscheduled: 9 })).toMatchObject({ contradicted: 5 });
    // Sick from 5 to 9, on leave from 12 to 16: 7 of the 9 free days are outside the certificate.
    const sick = {
      '2026-10': [
        absence('medical', '2026-10-05', '2026-10-09'),
        unpaid('2026-10-12', '2026-10-16'),
      ],
    };
    expect(of('2026-10', 7, sick, { unscheduled: 7, sickDays: 5 })).toEqual(
      counts({ suspended: 3, unscheduled: 7, unsure: true }),
    );
    // A leave on days the company is closed suspends nothing, and contradicts nothing.
    const closed = { '2026-10': [unpaid('2026-10-01', '2026-10-02')] };
    expect(of('2026-10', 20, closed, { workingDays: 20 })).toEqual(counts({ unsure: true }));
  });

  test('another absence suspends the contract only as stated', () => {
    const stated = (suspended?: boolean) => ({
      '2026-10': [
        {
          ...absence('other', '2026-10-05', '2026-10-16'),
          ...(suspended === undefined ? {} : { suspended }),
        },
      ],
    });
    expect(of('2026-10', 12, stated())).toEqual(counts({ undecided: 10 }));
    expect(of('2026-10', 12, stated(true))).toEqual(counts({ suspended: 10 }));
    expect(of('2026-10', 12, stated(false))).toEqual(counts({ absent: 10 }));
    // Leave with pay stated as another absence is among the days worked.
    expect(of('2026-10', 22, stated())).toEqual(counts());
    expect(of('2026-10', 22, stated(false))).toEqual(counts());
    expect(of('2026-10', 11, stated(false))).toEqual(counts({ absent: 10, unexplained: 1 }));
  });

  test('a sick day within the leave is sick leave, a day outside the contract is neither', () => {
    expect(
      of(
        '2026-10',
        12,
        {
          '2026-10': [
            unpaid('2026-10-05', '2026-10-16'),
            absence('medical', '2026-10-15', '2026-10-16'),
          ],
        },
        { sickDays: 2 },
      ),
    ).toEqual(counts({ suspended: 8 }));
    // Hired on Monday 12 October: 15 working days, five of them on leave.
    expect(
      of(
        '2026-10',
        10,
        { '2026-10': [unpaid('2026-10-19', '2026-10-23')] },
        { startDate: '2026-10-12' },
      ),
    ).toEqual(counts({ suspended: 5 }));
  });

  test('more days of leave than days not worked contradict the run', () => {
    const stated = { '2026-10': [unpaid('2026-10-05', '2026-10-20')] };
    expect(of('2026-10', 12, stated)).toEqual(counts({ suspended: 10, contradicted: 12 }));
    // A company whose own calendar has a day less is not contradicted by that day.
    expect(of('2026-10', 10, stated, { workingDays: 21 })).toEqual(
      counts({ suspended: 11, unsure: true }),
    );
  });

  test('a leave of a whole month gives the last day worked, then the day of return', () => {
    // From Tuesday 20 October to Friday 4 December, stated month by month or at once.
    const once = { '2026-10': [unpaid('2026-10-20', '2026-12-04')] };
    const monthly = {
      '2026-10': [unpaid('2026-10-20', '2026-10-31')],
      '2026-11': [unpaid('2026-11-01', '2026-11-30')],
      '2026-12': [unpaid('2026-12-01', '2026-12-04')],
    };
    const raising = {
      '2026-10': [{ ...absence('other', '2026-10-20', '2026-12-04'), suspended: true }],
    };
    const november = { workingDays: 20 };
    for (const stated of [once, monthly, raising]) {
      expect(of('2026-10', 13, stated)).toEqual(counts({ suspended: 9, until: day('2026-10-19') }));
      expect(of('2026-11', 0, stated, november)).toMatchObject({ until: '2026-10-19' });
      expect(of('2026-12', 17, stated, { workingDays: 21 })).toMatchObject({ from: '2026-12-07' });
    }
    // Before November is stated, October alone does not tell that the leave goes on.
    expect(of('2026-10', 13, { '2026-10': monthly['2026-10'] })).toEqual(counts({ suspended: 9 }));
    // Back earlier than stated in October, as November's own answer says.
    expect(of('2026-10', 13, { ...once, '2026-11': [] })).toEqual(counts({ suspended: 9 }));
    expect(of('2026-11', 20, { ...once, '2026-11': [] }, november)).toEqual(counts());
  });

  test('a leave of a month or more that covers no calendar month whole changes no date and is told', () => {
    const stated = { '2026-10': [unpaid('2026-10-12', '2026-11-20')] };
    const partial = { from: day('2026-10-12'), to: day('2026-11-20') };
    expect(of('2026-10', 7, stated)).toEqual(counts({ suspended: 15, partial }));
    expect(of('2026-11', 5, stated, { workingDays: 20 })).toEqual(
      counts({ suspended: 15, partial }),
    );
    // To Tuesday 10 November: a day short of a month.
    expect(of('2026-10', 7, { '2026-10': [unpaid('2026-10-12', '2026-11-10')] })).toEqual(
      counts({ suspended: 15 }),
    );
  });

  test('tells when sick leave borders the dates of the leave', () => {
    const stated = {
      '2026-10': [
        absence('medical', '2026-10-19', '2026-10-23'),
        unpaid('2026-10-26', '2026-11-30'),
      ],
      '2026-12': [absence('medical', '2026-12-02', '2026-12-04')],
    };
    expect(of('2026-10', 12, stated, { sickDays: 5 })).toEqual(
      counts({ suspended: 5, until: day('2026-10-23'), besideSick: true }),
    );
    expect(of('2026-12', 18, stated, { workingDays: 21, sickDays: 3 })).toMatchObject({
      from: '2026-12-02',
      besideSick: true,
    });
  });
});
