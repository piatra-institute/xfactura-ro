import type { StatedAbsence } from '../../kernel';
import {
  addDays,
  addMonths,
  addMonthsToDate,
  monthEnd,
  monthOf,
  monthStart,
  type LocalDate,
  type Month,
} from '../../time';
import { workingDays, workingDaysBetween } from '../calendar';

/*
 * What D112 declares of the days an employee did not work, from the absences stated: the days
 * the contract was suspended without sick leave (A_7, B1_7) and, for a leave of a whole month or
 * more, when the person left the insured and came back (dataSf, dataAng).
 */

export interface MonthSuspension {
  /** Working days of the month, out of those not worked, on which unpaid leave or another absence
   * stated so suspended the contract. */
  suspended: number;
  /** Those of another absence on which the contract was not suspended. */
  absent: number;
  /** Those of another absence nobody said this of. */
  undecided: number;
  /** Those the contract's schedule leaves free, as stated: no absence, in no field of hours. */
  unscheduled: number;
  /** Working days within the contract neither worked nor stated as an absence of any kind. */
  unexplained: number;
  /** The working days stated to suspend the contract, when more than those not worked: the
   * absences and the run contradict each other. */
  contradicted?: number;
  /** `suspended` is told from numbers of days, not from their dates: beside the leave the month has
   * days the schedule leaves free with sick leave or another absence, or a calendar of the
   * company's own. */
  unsure?: true;
  /** The day of return from a leave that covered a whole month. */
  from?: LocalDate;
  /** The last working day before such a leave, while it lasts. */
  until?: LocalDate;
  /** Sick leave borders the leave those dates are of: `until` or `from` is a day of it. */
  besideSick?: true;
  /** A leave of a month or more, touching this one, that covers no calendar month whole. */
  partial?: { from: LocalDate; to: LocalDate };
}

/** The next (or the previous) working day after `day`. */
function workingDayBeside(day: LocalDate, step: 1 | -1): LocalDate {
  let found = addDays(day, step);
  while (!workingDaysBetween(found, found).length) found = addDays(found, step);
  return found;
}

/**
 * A month's suspension by unpaid leave (Codul muncii art. 54, 153) and by any other absence stated
 * to suspend the contract (art. 51). `stated` is what was stated of the employee's absences in this
 * month, in those before it and in the next one, medical ones included: sick leave interrupts the
 * unpaid one (OUG nr. 158/2005). A month's days are those of its own statement; one without a
 * statement takes them from an absence stated of another month. The hours are OPANAF nr. 605/2026
 * anexa nr. 6, section A rd. 6 (B.1 rd. 6); the dates, its note to boxes 5 and 6 with the D112
 * structure's (dataSf, obs. 4: „concediu fără plată cel puţin o lună întreagă”). The dates are
 * given for a leave that covers a calendar month; a leave as long that covers none is told
 * (`partial`), the text not saying which month it means.
 */
export function monthSuspension(input: {
  month: Month;
  contract: { startDate: LocalDate; endDate: LocalDate | null };
  /** The run's working days in the month, those worked or on paid leave, and on sick leave. */
  workingDays: number;
  activeDays: number;
  sickDays: number;
  /** The working days stated as left free by the contract's schedule, without those within a
   * medical certificate. */
  unscheduled?: number;
  stated: readonly { month: Month; absences: readonly StatedAbsence[] }[];
}): MonthSuspension {
  const { contract } = input;
  const start = monthStart(input.month);
  const end = monthEnd(input.month);
  const last = contract.endDate && contract.endDate < end ? contract.endDate : end;
  // A leave going on after the month is read to the end of the next one, enough to tell whether
  // it covers a whole month.
  const next = monthEnd(addMonths(input.month, 1));
  const reach = contract.endDate && contract.endDate < next ? contract.endDate : next;
  const own = new Set(input.stated.map((item) => item.month));
  const daysOf = (chosen: (item: StatedAbsence) => boolean) =>
    input.stated.flatMap(({ month, absences }) =>
      absences
        .filter(chosen)
        .flatMap((item) =>
          workingDaysBetween(
            item.from > contract.startDate ? item.from : contract.startDate,
            item.to < reach ? item.to : reach,
          ),
        )
        .filter((day) => monthOf(day) === month || !own.has(monthOf(day))),
    );
  const sick = new Set(daysOf((item) => item.kind === 'medical'));
  const leave = [...new Set(daysOf((item) => item.kind === 'unpaid' || item.suspended === true))]
    .filter((day) => !sick.has(day))
    .sort();
  const inMonth = (day: LocalDate) => day >= start && day <= last;
  const taken = new Set([...sick, ...leave]);
  const others = (suspended: false | undefined) => {
    const days = daysOf((item) => item.kind === 'other' && item.suspended === suspended).filter(
      (day) => inMonth(day) && !taken.has(day),
    );
    for (const day of days) taken.add(day);
    return new Set(days).size;
  };
  const undecidedDays = others(undefined);
  const absentDays = others(false);

  const outside =
    workingDays(input.month) -
    workingDaysBetween(contract.startDate > start ? contract.startDate : start, last).length;
  const away = Math.max(
    0,
    input.workingDays - input.activeDays - input.sickDays - Math.max(0, outside),
  );
  const within = leave.filter(inMonth).length;
  // A leave stated from one day to another also spans days the schedule leaves free, whose hours
  // are not suspended. The free days are stated without those within sick leave, which `sickDays`
  // counts already.
  const free = input.unscheduled ?? 0;
  const missed = Math.max(0, away - free);
  const suspended = Math.min(missed, within);
  const absent = Math.min(missed - suspended, absentDays);
  // Another absence may also be leave with pay, among the days worked: only days missing count.
  const undecided = Math.min(missed - suspended - absent, undecidedDays);
  const rest = away - suspended - absent - undecided;
  const unscheduled = Math.min(rest, free);
  const result: MonthSuspension = {
    suspended,
    absent,
    undecided,
    unscheduled,
    unexplained: rest - unscheduled,
  };
  // Days paid as worked contradict the leave, but for those a company's own calendar leaves out.
  const uncounted = Math.max(0, workingDays(input.month) - input.workingDays);
  if (within > away + uncounted || (free > 0 && !missed && within > uncounted))
    return { ...result, contradicted: within };
  if (
    within > 0 &&
    (uncounted > 0 || (free > 0 && input.sickDays + absentDays + undecidedDays > 0))
  )
    result.unsure = true;

  // The leaves without a day of work between them, and of those the ones of a whole month.
  const leaves: LocalDate[][] = [];
  for (const day of leave) {
    const current = leaves.at(-1);
    if (current && workingDayBeside(current.at(-1)!, 1) === day) current.push(day);
    else leaves.push([day]);
  }
  const back = (days: LocalDate[]) => workingDayBeside(days.at(-1)!, 1);
  const whole = (days: LocalDate[]) =>
    [...new Set(days.map(monthOf))].some(
      (month) => days.filter((day) => monthOf(day) === month).length === workingDays(month),
    );
  const partial = leaves.filter(
    (days) =>
      !whole(days) &&
      addMonthsToDate(days[0]!, 1) <= back(days) &&
      (days.some(inMonth) || inMonth(back(days))),
  )[0];
  if (partial) result.partial = { from: partial[0]!, to: partial.at(-1)! };
  const long = leaves.filter(whole);
  const latest = long.at(-1);
  if (!latest) return result;
  const beside = (...days: LocalDate[]) =>
    days.some((day) => sick.has(day)) ? { besideSick: true as const } : {};
  if (back(latest) <= last)
    return {
      ...result,
      from: back(latest),
      ...(inMonth(back(latest)) ? beside(back(latest)) : {}),
    };
  const before = workingDayBeside(latest[0]!, -1);
  const earlier = long.at(-2);
  return {
    ...result,
    ...(earlier ? { from: back(earlier) } : {}),
    ...(before >= contract.startDate ? { until: before, ...beside(before) } : {}),
  };
}
