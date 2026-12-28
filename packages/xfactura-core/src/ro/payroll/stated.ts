import type {
  Issue,
  PayrollStatedLine,
  PayrollStatedState,
  StatedAbsence,
  StatedBenefit,
  StatedTerms,
} from '../../kernel';
import { monthEnd, monthStart, type LocalDate, type Month } from '../../time';
import { workingDays, workingDaysBetween } from '../calendar';
import { lei, roDate } from '../texts';

/*
 * A payroll run beside what is stated of its month: the contracts' terms in force and the answers
 * about absences and benefits (`payroll.absences`, `payroll.benefits`). A run is computed from
 * what a person enters and never changes, so what is stated afterwards, or was entered otherwise
 * than answered, shows only here. `payroll.recognize` refuses such a run, and the worklist names
 * a posted month it is true of.
 */

export const mismatchCodes = [
  'RUN_TERMS',
  'RUN_PAY',
  'RUN_BENEFITS',
  'RUN_ABSENCES',
  'RUN_DAYS',
] as const;

export interface PayrollMismatch {
  code: (typeof mismatchCodes)[number];
  /** `block`: the run is wrong; `ack`: the engine cannot tell, a reviewer confirms it. */
  severity: 'block' | 'ack';
  employeeId: string;
  contractId: string | null;
  /** From the answer about absences, which is health data whole. */
  health?: true;
  message: string;
}

type DatedSalary = { from: LocalDate; baseSalary: bigint };

const later = (a: LocalDate, b: LocalDate) => (a > b ? a : b);
const earlier = (a: LocalDate, b: LocalDate) => (a < b ? a : b);
const span = (item: { from: string; to: string }) =>
  item.from === item.to ? roDate(item.from) : `${roDate(item.from)}–${roDate(item.to)}`;
const daysText = (count: number, one: string, many: string) =>
  count === 1
    ? `1 zi ${one}`
    : `${count} ${count === 0 || count % 100 === 0 || count % 100 >= 20 ? 'de ' : ''}zile ${many}`;
const activeDaysText = (count: number) => daysText(count, 'activă', 'active');

/** The working days some absences cover within a range. */
function daysOf(
  absences: readonly { from: LocalDate; to: LocalDate }[],
  start: LocalDate,
  end: LocalDate,
) {
  return new Set(
    absences.flatMap((item) =>
      workingDaysBetween(later(item.from, start), earlier(item.to, end)).map(String),
    ),
  );
}

/** Each calendar day of the month under a medical certificate, with the code known for it. */
function sickDays(
  items: readonly { from: LocalDate; to: LocalDate; code?: string }[],
  start: LocalDate,
  end: LocalDate,
) {
  const days = new Map<string, string | undefined>();
  for (const item of items) {
    const to = earlier(item.to, end);
    for (
      let day = new Date(`${later(item.from, start)}T00:00:00Z`);
      day.toISOString().slice(0, 10) <= to;
      day = new Date(day.getTime() + 86_400_000)
    )
      days.set(day.toISOString().slice(0, 10), item.code);
  }
  return days;
}

/** Whether the days of `item` are all among `days`, under its code where both are known. */
function covered(
  item: { from: LocalDate; to: LocalDate; code?: string },
  days: ReadonlyMap<string, string | undefined>,
  start: LocalDate,
  end: LocalDate,
) {
  for (const [day, code] of sickDays([item], start, end))
    if (!days.has(day) || (code && days.get(day) && days.get(day) !== code)) return false;
  return true;
}

const absenceKey = (item: StatedAbsence) =>
  [item.kind, item.from, item.to, item.code ?? ''].join('|');
const same = <T>(a: readonly T[], b: readonly T[], key: (item: T) => string) =>
  JSON.stringify(a.map(key).sort()) === JSON.stringify(b.map(key).sort());

/** Takes out of both lists the pairs with one key; returns what is left of each. */
function unmatched<T>(a: readonly T[], b: readonly T[], key: (item: T) => string): [T[], T[]] {
  const left = [...a];
  const right = [...b];
  for (let index = left.length - 1; index >= 0; index -= 1) {
    const found = right.findIndex((item) => key(item) === key(left[index]!));
    if (found < 0) continue;
    left.splice(index, 1);
    right.splice(found, 1);
  }
  return [left, right];
}

/** The benefits answered for an employee against those the run's lines hold. */
function benefitMismatches(
  answered: readonly StatedBenefit[],
  lines: readonly PayrollStatedLine[],
  name: string,
): Pick<PayrollMismatch, 'severity' | 'message'>[] {
  if (lines.some((line) => line.benefits === null)) {
    const [missing] = unmatched(
      answered.map((item) => item.kind),
      lines.flatMap((line) => line.benefitKinds),
      (kind) => kind,
    );
    if (missing.length)
      return answered
        .filter((item) => missing.includes(item.kind))
        .map((item) => ({
          severity: 'block' as const,
          message: `${name}: avantajul „${item.label}” (${lei(item.value)} lei), declarat pentru lună, lipsește din statul de plată.`,
        }));
    return answered.length
      ? [
          {
            severity: 'ack' as const,
            message: `${name}: valorile avantajelor din statul de plată nu pot fi comparate cu cele declarate pentru lună. Confirmați-le.`,
          },
        ]
      : [];
  }
  const [missing, extra] = unmatched(
    answered,
    lines.flatMap((line) => line.benefits ?? []),
    (item) => `${item.kind}|${item.value}`,
  );
  const [absent, unasked] = unmatched(missing, extra, (item) => item.kind);
  return [
    ...missing
      .filter((item) => !absent.includes(item))
      .map(
        (item) =>
          `${name}: avantajul „${item.label}” este declarat cu valoarea de ${lei(item.value)} lei, alta decât cea din statul de plată.`,
      ),
    ...absent.map(
      (item) =>
        `${name}: avantajul „${item.label}” (${lei(item.value)} lei), declarat pentru lună, lipsește din statul de plată.`,
    ),
    ...unasked.map(
      (item) =>
        `${name}: avantajul „${item.label}” (${lei(item.value)} lei) din statul de plată nu este printre cele declarate pentru lună.`,
    ),
  ].map((message) => ({ severity: 'block' as const, message }));
}

/** An employee's absences answered against the days and certificates of the run's lines. */
function absenceMismatches(
  state: PayrollStatedState,
  { absences, unscheduled }: { absences: readonly StatedAbsence[]; unscheduled: number },
  lines: readonly PayrollStatedLine[],
  name: string,
): Pick<PayrollMismatch, 'code' | 'severity' | 'contractId' | 'message'>[] {
  const start = monthStart(state.month as Month);
  const end = monthEnd(state.month as Month);
  const found: Pick<PayrollMismatch, 'code' | 'severity' | 'contractId' | 'message'>[] = [];
  const medical = absences.filter((item) => item.kind === 'medical');
  // An administrator's mandate is not suspended by leave the way an employment contract is: what
  // the month pays them is for a person to say.
  const employed = lines.filter((line) => line.terms.kind === 'employment');
  const paid = employed.flatMap((line) => line.sick);
  const answered = sickDays(medical, start, end);
  const inRun = sickDays(paid, start, end);
  if (employed.length) {
    for (const item of medical)
      if (!covered(item, inRun, start, end))
        found.push({
          code: 'RUN_ABSENCES',
          severity: 'block',
          contractId: null,
          message: `${name}: concediul medical ${span(item)}${item.code ? ` (cod ${item.code})` : ''}, declarat pentru lună, nu se regăsește în statul de plată.`,
        });
    for (const item of paid)
      if (!covered(item, answered, start, end))
        found.push({
          code: 'RUN_ABSENCES',
          severity: 'block',
          contractId: null,
          message: `${name}: certificatul ${item.series} ${item.number} (${span(item)}, cod ${item.code}) din statul de plată nu se regăsește în absențele declarate pentru lună.`,
        });
  }

  const suspending = absences.filter((item) => item.kind !== 'other');
  // A company with its own calendar counts other days than the public one: a month worked whole
  // is moved by the difference, and nothing about it is certain.
  const shift = state.workingDays - workingDays(state.month as Month);
  const days = lines.flatMap((line) => {
    if (line.activeDays === null) return [];
    const from = later(line.terms.startDate, start);
    const to = line.terms.endDate ? earlier(line.terms.endDate, end) : end;
    const window = workingDaysBetween(from, to).map(String);
    const away = daysOf([...suspending, ...line.sick], from, to);
    const maybe = daysOf(absences, from, to);
    const whole = from === start && to === end ? shift : 0;
    const most = Math.max(0, window.filter((day) => !away.has(day)).length + whole);
    const unsaid = window.filter((day) => !away.has(day) && maybe.has(day)).length;
    return [{ line, active: line.activeDays, most, least: Math.max(0, most - unsaid), unsaid }];
  });
  // Leave from one of several contracts leaves the others' days whole.
  const certain = shift === 0 && days.every((item) => item.active > item.most);
  for (const { line, active, most, least, unsaid } of days) {
    const own = { contractId: line.contractId };
    const about = `${name}, contractul ${line.terms.number}`;
    // The days the schedule leaves free are stated by their number: some may also fall within an
    // absence, so any number of them explains fewer days worked. None taken out is to confirm.
    const lowest = Math.max(0, least - unscheduled);
    if (unscheduled ? active >= lowest && active < least : active === least) continue;
    // Another absence entered as leave with pay is among the active days.
    if (unsaid > 0 && active === most && line.leaveDays === unsaid) continue;
    if (active > most && certain && line.terms.kind === 'employment')
      found.push({
        ...own,
        code: 'RUN_ABSENCES',
        severity: 'block',
        message: `${about}: statul de plată are ${activeDaysText(active)}, dar absențele declarate pentru lună lasă cel mult ${activeDaysText(most)}.`,
      });
    else if (
      // Days missing that nothing stated explains. A part-time contract may have fewer days in
      // the week, and leave from one of several contracts is stated without saying which; a
      // full-time day on fewer days a week is stated in the answer.
      active < lowest &&
      shift === 0 &&
      line.terms.kind === 'employment' &&
      line.terms.dailyHours >= 8 &&
      (!(absences.length || unscheduled) || lines.length === 1)
    )
      found.push({
        ...own,
        code: 'RUN_ABSENCES',
        severity: 'block',
        message: `${about}: statul de plată are numai ${activeDaysText(active)}, iar ${
          unscheduled
            ? `absențele și zilele în afara programului de lucru, declarate pentru lună, lasă cel puțin ${activeDaysText(lowest)}`
            : absences.length
              ? `absențele declarate pentru lună lasă ${activeDaysText(least)}`
              : `pentru lună s-a declarat că nu a absentat (${activeDaysText(least)})`
        }. Dacă programul de lucru nu cuprinde toate zilele lucrătoare ale lunii, adăugați în răspunsul despre absențe zilele în afara programului.`,
      });
    else
      found.push({
        ...own,
        code: 'RUN_DAYS',
        severity: 'ack',
        message: `${about}: statul de plată are ${activeDaysText(active)}, iar în afara absențelor declarate pentru lună ${unscheduled ? 'și a programului de lucru ' : ''}rămân ${daysText(lowest, 'lucrătoare', 'lucrătoare')}. Confirmați zilele active.`,
      });
  }
  return found;
}

/** A difference the rounding of a month's pay to whole lei may leave, in bani. */
const rounding = 100n;

/**
 * The pay entered for a line's active days against the base salary of the terms in force on them,
 * as the proportion of the month's days. Less than the base for a whole month is wrong; any other
 * difference may have a cause the engine does not know (pay by hours, a scale of its own), which
 * a reviewer confirms.
 */
function payMismatch(
  state: PayrollStatedState,
  line: PayrollStatedLine,
  { terms, salaries }: { terms: StatedTerms; salaries: readonly DatedSalary[] },
  absences: readonly StatedAbsence[],
  name: string,
): Pick<PayrollMismatch, 'severity' | 'message'> | null {
  const active = line.activeDays;
  if (active === null || state.workingDays <= 0) return null;
  const start = monthStart(state.month as Month);
  const end = monthEnd(state.month as Month);
  const from = later(terms.startDate, start);
  const to = terms.endDate ? earlier(terms.endDate, end) : end;
  const away = daysOf(
    [...absences.filter((item) => item.kind !== 'other'), ...line.sick],
    from,
    to,
  );
  const baseOn = (day: string) =>
    salaries.filter((item) => item.from <= day).at(-1)?.baseSalary ?? terms.baseSalary;
  const daily = workingDaysBetween(from, to)
    .map(String)
    .filter((day) => !away.has(day))
    .map(baseOn);
  const bases = daily.length ? daily : [terms.baseSalary];
  const month = BigInt(state.workingDays);
  const lowest = bases.reduce((a, b) => (a < b ? a : b));
  const highest = bases.reduce((a, b) => (a > b ? a : b));
  /** What some of the active days are paid by the base salary: a range when it changed within the
   * month and which of its days they are is not known. */
  const due = (days: number): [bigint, bigint] =>
    lowest !== highest && days === daily.length
      ? [
          daily.reduce((sum, base) => sum + base, 0n) / month,
          daily.reduce((sum, base) => sum + base, 0n) / month,
        ]
      : [(lowest * BigInt(days)) / month, (highest * BigInt(days)) / month];
  const total = line.salary + line.leavePay;
  const [least, most] = due(active);
  const about = `${name}, contractul ${terms.number}`;
  // Named in whole lei, as the month's computation rounds the salary for part of a month.
  const whole = (bani: bigint) => ((bani + 50n) / 100n) * 100n;
  const base = (low: bigint, high: bigint) =>
    low === high ? `${lei(low)} lei` : `între ${lei(low)} și ${lei(high)} lei`;
  if (
    terms.kind === 'employment' &&
    active === state.workingDays &&
    total < least - (lowest === highest ? 0n : rounding)
  )
    return {
      severity: 'block',
      message: `${about}: pentru luna lucrată întreagă, statul de plată are ${lei(total)} lei, mai puțin decât salariul de bază din contract, ${base(least, most)}.`,
    };
  // Leave is paid by an average no lower than the base salary: only the pay of the days worked
  // has an upper bound, and only when the leave's days are known.
  const worked = line.leaveDays === null ? null : Math.max(0, active - line.leaveDays);
  const separate = line.leavePay > 0n && worked !== null;
  const [paid, low, high] = separate ? [line.salary, ...due(worked)] : [total, least, most];
  const leave = separate ? due(line.leaveDays!)[0] : 0n;
  const above =
    !separate && line.leavePay > 0n ? line.salary > high + rounding : paid > high + rounding;
  if (separate && line.leavePay < leave - rounding && !(paid < low - rounding) && !above)
    return {
      severity: 'ack',
      message: `${about}: indemnizația de concediu din statul de plată este de ${lei(line.leavePay)} lei, iar după salariul de bază din contract ar fi de cel puțin ${lei(whole(leave))} lei. Confirmați suma.`,
    };
  if (paid < low - rounding || above)
    return {
      severity: 'ack',
      message: `${about}: salariul din statul de plată pentru zilele active este de ${lei(paid)} lei, iar după salariul de bază din contract ar fi de ${base(whole(low), whole(high))}. Confirmați suma.`,
    };
  return null;
}

/** Where a run differs from what is stated of its month now, contract by contract. */
export function payrollMismatches(state: PayrollStatedState): PayrollMismatch[] {
  const found: PayrollMismatch[] = [];
  const nameOf = (employeeId: string) => state.names.get(employeeId) ?? 'Un salariat';
  const inRun = new Map(state.lines.map((line) => [line.contractId, line]));
  for (const [contractId, { employeeId, terms }] of state.contracts) {
    const line = inRun.get(contractId);
    if (line?.terms.seq === terms.seq) continue;
    const about = `${nameOf(employeeId)}, contractul ${terms.number}`;
    found.push({
      code: 'RUN_TERMS',
      severity: 'block',
      employeeId,
      contractId,
      message: !line
        ? `${about}: este activ în lună, dar nu se află în statul de plată.`
        : line.terms.baseSalary === terms.baseSalary
          ? `${about}: condițiile contractuale s-au modificat după calcul.`
          : `${about}: condițiile contractuale s-au modificat după calcul; salariul de bază este de ${lei(terms.baseSalary)} lei, nu de ${lei(line.terms.baseSalary)} lei.`,
    });
  }
  for (const line of state.lines)
    if (!state.contracts.has(line.contractId))
      found.push({
        code: 'RUN_TERMS',
        severity: 'block',
        employeeId: line.employeeId,
        contractId: line.contractId,
        message: `${nameOf(line.employeeId)}, contractul ${line.terms.number}: este în statul de plată, dar nu mai este activ în lună.`,
      });
  for (const line of state.lines) {
    const contract = state.contracts.get(line.contractId);
    // Terms changed since are told above: the month is computed again first.
    if (!contract || contract.terms.seq !== line.terms.seq) continue;
    const pay = payMismatch(
      state,
      line,
      contract,
      state.stated.get(line.employeeId)?.absences ?? [],
      nameOf(line.employeeId),
    );
    if (pay)
      found.push({
        ...pay,
        code: 'RUN_PAY',
        employeeId: line.employeeId,
        contractId: line.contractId,
      });
  }
  for (const [employeeId, stated] of state.stated) {
    const lines = state.lines.filter((line) => line.employeeId === employeeId);
    const name = nameOf(employeeId);
    if (stated.benefits && lines.length)
      for (const item of benefitMismatches(stated.benefits, lines, name))
        found.push({ ...item, code: 'RUN_BENEFITS', employeeId, contractId: null });
    else if (
      stated.benefits?.length &&
      ![...state.contracts.values()].some((item) => item.employeeId === employeeId)
    )
      found.push({
        code: 'RUN_BENEFITS',
        severity: 'block',
        employeeId,
        contractId: null,
        message: `${name}: are avantaje declarate pentru lună, dar niciun contract activ. Verificați răspunsul despre avantajele lunii.`,
      });
    if (!stated.absences || !lines.length) continue;
    const absent = absenceMismatches(
      state,
      { absences: stated.absences, unscheduled: stated.unscheduled ?? 0 },
      lines,
      name,
    );
    const before = lines.flatMap((line) =>
      line.stated?.absences ? [line.stated.absences] : [],
    )[0];
    if (
      before &&
      !absent.some((item) => item.severity === 'block') &&
      !same(before, stated.absences, absenceKey)
    )
      absent.unshift({
        code: 'RUN_ABSENCES',
        severity: 'block',
        contractId: null,
        message: `${name}: absențele declarate pentru lună s-au modificat după calcul.`,
      });
    for (const item of absent) found.push({ ...item, employeeId, health: true });
  }
  return found;
}

const recompute = 'Calculați din nou salariile lunii.';

/**
 * The mismatches as a proposal's issues. The proposal is read by more people than the absences
 * are, so an issue about absences says neither whose they are nor which: a reader of health data
 * finds them in the run (`payroll.runs.get`).
 */
export function mismatchIssues(mismatches: readonly PayrollMismatch[]): Issue[] {
  const named = mismatches.filter((item) => !item.health);
  const issues: Issue[] = named
    .filter((item) => item.severity === 'block')
    .map((item) => ({
      code: item.code,
      severity: item.severity,
      message: `${item.message} ${recompute}`,
      path: 'runId',
    }));
  // A reviewer acknowledges a code, so what is to confirm under one is said in one issue.
  for (const code of new Set(
    named.filter((item) => item.severity === 'ack').map((item) => item.code),
  ))
    issues.push({
      code,
      severity: 'ack',
      message: named
        .filter((item) => item.severity === 'ack' && item.code === code)
        .map((item) => item.message)
        .join(' '),
      path: 'runId',
    });
  const health = mismatches.filter((item) => item.health);
  if (health.some((item) => item.severity === 'block'))
    issues.push({
      code: 'RUN_ABSENCES',
      severity: 'block',
      message: `Statul de plată nu corespunde absențelor declarate pentru lună; diferențele sunt arătate în statul de plată. ${recompute}`,
      path: 'runId',
    });
  if (health.some((item) => item.severity === 'ack'))
    issues.push({
      code: 'RUN_DAYS',
      severity: 'ack',
      message:
        'Zilele active din statul de plată nu pot fi verificate cu absențele declarate pentru lună; diferențele sunt arătate în statul de plată. Confirmați că sunt corecte.',
      path: 'runId',
    });
  return issues;
}

/** The issues as a reader who may not read pay sees them: that the contracts or the benefits say
 * otherwise, not whose nor how much. */
export function mismatchesWithoutPay<Item extends { code: string; message: string }>(
  issues: readonly Item[],
): Item[] {
  return issues.map((issue) =>
    issue.code === 'RUN_TERMS'
      ? {
          ...issue,
          message: `Statul de plată nu corespunde condițiilor contractuale în vigoare. ${recompute}`,
        }
      : issue.code === 'RUN_PAY'
        ? {
            ...issue,
            message: 'Salariul din statul de plată nu corespunde salariului de bază din contract.',
          }
        : issue.code === 'RUN_BENEFITS'
          ? {
              ...issue,
              message: `Statul de plată nu corespunde avantajelor în natură declarate pentru lună. ${recompute}`,
            }
          : issue,
  );
}
