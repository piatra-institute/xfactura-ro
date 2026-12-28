import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { hashOf } from 'xfactura-core/hash';
import type {
  PayrollStatedLine,
  PayrollStatedState,
  ReadSetEntry,
  StatedAbsence,
  StatedBenefit,
  StatedMonth,
  StatedTerms,
} from 'xfactura-core/kernel';
import { parseMoney } from 'xfactura-core/money';
import { addMonths, monthEnd, monthStart, type LocalDate, type Month } from 'xfactura-core/time';
import type { Transaction } from '../db/database';
import {
  employees,
  employmentTerms,
  parties,
  payrollLines,
  payrollRuns,
  questionAnswers,
  questions,
} from '../db/schema';
import { openAnswer, openRecords, type Seal, type Sealed } from './personal';

/*
 * What is stated of a payroll month besides its run: the terms of its contracts and the answers
 * about its absences and benefits, as `payrollMismatches` (core) compares them with the run.
 */

const statedKinds = ['payroll.absences', 'payroll.benefits'] as const;
type StatedKind = (typeof statedKinds)[number];
type Item = { employeeId: string } & Record<string, unknown>;
type Answered = {
  kind: StatedKind;
  questionId: string;
  answerId: string;
  subject: { kind: string; id: string };
  at: number;
  items: Item[];
};

/** The answers to an employee's month a line was computed under, by their ids. */
export type StatedAnswers = { absences: string | null; benefits: string | null };
/** The entry a line was computed from (`payroll.runs.prepare`), but for what a certificate names
 * of the diagnosis and of a person cared for: the line keeps it sealed whole. */
export type GivenEntry = {
  leaveDays?: number;
  benefits?: {
    kind: string;
    label: string;
    inputValue?: string;
    rent?: string;
    premium?: string;
    value?: string;
    persons?: { value: string }[];
  }[];
} & Record<string, unknown>;
/** A benefit's value as the answer about the month states it: a car's input value or rent, a
 * gift's for all its recipients. */
function givenValue(benefit: NonNullable<GivenEntry['benefits']>[number]) {
  const values = benefit.persons?.map((person) => person.value) ?? [
    benefit.inputValue ?? benefit.rent ?? benefit.premium ?? benefit.value ?? '0',
  ];
  return values.reduce((sum, value) => sum + parseMoney(value, 'RON'), 0n);
}
type Kept = {
  activeDays?: number | null;
  items?: { kind: string; amount: string }[] | null;
  sick?: ({ series: string; number: string; code: string; from: string; to: string } | Sealed)[];
  benefits?: { kind: string }[];
  leave?: { days: number };
  given?: (GivenEntry | Sealed)[];
  stated?: StatedAnswers;
};

type Row = {
  kind: string;
  questionId: string;
  subjectKind: string;
  subjectId: string;
  answerId: string;
  seq: number;
  value: string;
  engineAt: number | null;
};

const answerColumns = {
  kind: questions.kind,
  questionId: questions.id,
  subjectKind: questions.subjectKind,
  subjectId: questions.subjectId,
  answerId: questionAnswers.id,
  seq: questionAnswers.seq,
  value: questionAnswers.value,
  engineAt: questionAnswers.engineAt,
};
const ofQuestion = and(
  eq(questions.companyId, questionAnswers.companyId),
  eq(questions.id, questionAnswers.questionId),
);

function opened(seal: Seal | undefined, companyId: string, row: Row): Answered {
  const value = openAnswer(seal, companyId, row.kind, JSON.parse(row.value)) as {
    absences?: Item[];
    benefits?: Item[];
  };
  return {
    kind: row.kind as StatedKind,
    questionId: row.questionId,
    answerId: row.answerId,
    subject: { kind: row.subjectKind, id: row.subjectId },
    at: row.engineAt ?? 0,
    items: value.absences ?? value.benefits ?? [],
  };
}

/** The month's answers in force: each question's latest, and of the questions about one subject
 * the one answered last (as `standing` in modules/questions.ts picks it). */
async function answersOf(
  tx: Transaction,
  companyId: string,
  month: string,
  seal: Seal | undefined,
): Promise<Answered[]> {
  const rows = await tx
    .select(answerColumns)
    .from(questionAnswers)
    .innerJoin(questions, ofQuestion)
    .where(
      and(
        eq(questionAnswers.companyId, companyId),
        inArray(questions.kind, [...statedKinds]),
        sql`json_extract(${questions.params}, '$.month') = ${month}`,
      ),
    );
  const latest = new Map<string, Row>();
  for (const row of rows)
    if ((latest.get(row.questionId)?.seq ?? 0) < row.seq) latest.set(row.questionId, row);
  const standing = new Map<string, Row>();
  for (const row of latest.values()) {
    const key = [row.kind, row.subjectKind, row.subjectId].join('|');
    const other = standing.get(key);
    if (!other || answeredAfter(row, other)) standing.set(key, row);
  }
  return [...standing.values()].map((row) => opened(seal, companyId, row));
}

const answeredAfter = (
  a: { engineAt: number | null; questionId: string },
  b: { engineAt: number | null; questionId: string },
) =>
  (a.engineAt ?? 0) > (b.engineAt ?? 0) ||
  ((a.engineAt ?? 0) === (b.engineAt ?? 0) && a.questionId > b.questionId);

/** The answer that speaks for an employee: the one about them, else the one about the company,
 * else the latest naming them. An answer about the company given after theirs replaces it for
 * them only when it names them (as `said` reads it on the screen). */
function answerFor(answers: readonly Answered[], kind: StatedKind, employeeId: string) {
  const ofKind = answers.filter((answer) => answer.kind === kind);
  const names = (answer: Answered) => answer.items.some((item) => item.employeeId === employeeId);
  const own = ofKind.find(
    ({ subject }) => subject.kind === 'employee' && subject.id === employeeId,
  );
  const company = ofKind.find(({ subject }) => subject.kind === 'company');
  if (own && company && company.at > own.at && names(company)) return company;
  return (
    own ??
    company ??
    ofKind
      .filter(names)
      .sort((a, b) => a.at - b.at || (a.questionId < b.questionId ? -1 : 1))
      .at(-1)
  );
}

const absencesOf = (answer: Answered | undefined, employeeId: string): StatedAbsence[] | null =>
  answer
    ? answer.items
        .filter((item) => item.employeeId === employeeId && item.kind !== 'schedule')
        .map((item) => ({
          kind: item.kind as StatedAbsence['kind'],
          from: item.from as LocalDate,
          to: item.to as LocalDate,
          ...(item.code ? { code: item.code as string } : {}),
          ...(typeof item.suspended === 'boolean' ? { suspended: item.suspended } : {}),
        }))
    : null;
/** The working days the answer says an employee's schedule leaves free. */
const unscheduledOf = (answer: Answered | undefined, employeeId: string) =>
  (answer?.items ?? [])
    .filter((item) => item.employeeId === employeeId && item.kind === 'schedule')
    .reduce((days, item) => days + Number(item.days), 0);
const benefitsOf = (answer: Answered | undefined, employeeId: string): StatedBenefit[] | null =>
  answer
    ? answer.items
        .filter((item) => item.employeeId === employeeId)
        .map((item) => ({
          kind: item.kind as string,
          label: item.description as string,
          value: parseMoney(item.value as string, 'RON'),
        }))
    : null;

/** The answers in force for each employee of a month, as a line keeps them when it is computed. */
export async function statedAnswers(tx: Transaction, companyId: string, month: string, seal: Seal) {
  const answers = await answersOf(tx, companyId, month, seal);
  return (employeeId: string): StatedAnswers => ({
    absences: answerFor(answers, 'payroll.absences', employeeId)?.answerId ?? null,
    benefits: answerFor(answers, 'payroll.benefits', employeeId)?.answerId ?? null,
  });
}

/** An employee's absences as each month's answer in force states them, and what was read of whom. */
export type StatedAbsences = {
  stated: { month: Month; absences: StatedAbsence[] }[];
  /** The month's own answer, null while nobody gave one, and the working days it says the
   * employee's schedule leaves free. */
  own: { answerId: string; unscheduled: number } | null;
  answers: ReadSetEntry[];
};

/** Reads each employee's absences as stated of a month, of the months before it and, with `ahead`,
 * of the next one, by the answers in force. Each month's answers are read once. */
export function statedAbsences(tx: Transaction, companyId: string, seal: Seal) {
  let asked: Promise<string[]> | undefined;
  const byMonth = new Map<string, Promise<Answered[]>>();
  const answersFor = (month: string) => {
    const read = byMonth.get(month) ?? answersOf(tx, companyId, month, seal);
    byMonth.set(month, read);
    return read;
  };
  const monthsAsked = async () =>
    (
      await tx
        .selectDistinct({ month: sql<string>`json_extract(${questions.params}, '$.month')` })
        .from(questions)
        .where(and(eq(questions.companyId, companyId), eq(questions.kind, 'payroll.absences')))
    )
      .map((row) => row.month)
      .sort();
  return async (month: string) => {
    const next = addMonths(month as Month, 1);
    const months: { month: Month; answers: Answered[] }[] = [];
    for (const of of await (asked ??= monthsAsked()))
      if (of <= next) months.push({ month: of as Month, answers: await answersFor(of) });
    return (employeeId: string, ahead: boolean): StatedAbsences => {
      const own = months.flatMap(({ month: of, answers }) => {
        const answer = answerFor(answers, 'payroll.absences', employeeId);
        return answer && (ahead || of <= month) ? [{ month: of, answer }] : [];
      });
      const monthly = own.find((item) => item.month === month)?.answer;
      return {
        own: monthly
          ? { answerId: monthly.answerId, unscheduled: unscheduledOf(monthly, employeeId) }
          : null,
        stated: own.map(({ month: of, answer }) => ({
          month: of,
          absences: absencesOf(answer, employeeId) ?? [],
        })),
        // The next month's answer tells something even when it names no absence.
        answers: own
          .filter(
            ({ month: of, answer }) =>
              of > month || answer.items.some((item) => item.employeeId === employeeId),
          )
          .map(({ answer }) => ({
            kind: 'answer' as const,
            id: answer.questionId,
            version: answer.answerId,
          })),
      };
    };
  };
}

type Terms = typeof employmentTerms.$inferSelect;
const termsState = (row: Terms): StatedTerms => ({
  seq: row.seq,
  number: row.number,
  kind: row.kind,
  startDate: row.startDate as LocalDate,
  endDate: row.endDate as LocalDate | null,
  dailyHours: row.dailyHours,
  baseSalary: row.baseSalaryBani,
});

/** A run beside what is stated of its month now, and what that read. Without the seal the month's
 * absences are not read: their answers count as none. */
export async function payrollStated(
  tx: Transaction,
  companyId: string,
  runId: string,
  seal: Seal | undefined,
): Promise<{ state: PayrollStatedState; readSet: ReadSetEntry[] } | null> {
  const [run] = await tx
    .select({ month: payrollRuns.month, workingDays: payrollRuns.workingDays })
    .from(payrollRuns)
    .where(and(eq(payrollRuns.companyId, companyId), eq(payrollRuns.id, runId)));
  if (!run) return null;
  const rows = await tx
    .select({
      contractId: payrollLines.contractId,
      employeeId: payrollLines.employeeId,
      termsSeq: payrollLines.termsSeq,
      input: payrollLines.input,
    })
    .from(payrollLines)
    .where(and(eq(payrollLines.companyId, companyId), eq(payrollLines.runId, runId)))
    .orderBy(asc(payrollLines.contractId));
  const versions = await tx
    .select()
    .from(employmentTerms)
    .where(eq(employmentTerms.companyId, companyId))
    .orderBy(asc(employmentTerms.contractId), asc(employmentTerms.seq));
  const start = monthStart(run.month as Month);
  const end = monthEnd(run.month as Month);
  const inForce = new Map<string, Terms>();
  for (const row of versions) if (row.effectiveFrom <= end) inForce.set(row.contractId, row);
  const contracts = new Map(
    [...inForce]
      .filter(([, row]) => row.startDate <= end && (!row.endDate || row.endDate >= start))
      .map(([id, row]) => [
        id,
        {
          employeeId: row.employeeId,
          terms: termsState(row),
          salaries: versions
            .filter((version) => version.contractId === id && version.effectiveFrom <= end)
            .map((version) => ({
              from: version.effectiveFrom as LocalDate,
              baseSalary: version.baseSalaryBani,
            })),
        },
      ]),
  );
  const usedTerms = new Map(versions.map((row) => [`${row.contractId}/${row.seq}`, row]));

  const readable = (answer: Answered) => seal !== undefined || answer.kind !== 'payroll.absences';
  const answers = (await answersOf(tx, companyId, run.month, seal)).filter(readable);
  const people = new Set([
    ...rows.map((row) => row.employeeId),
    ...[...contracts.values()].map((item) => item.employeeId),
    ...answers.flatMap((answer) => answer.items.map((item) => item.employeeId)),
  ]);
  const stated = new Map<string, StatedMonth>(
    [...people].sort().map((employeeId) => [
      employeeId,
      {
        absences: absencesOf(answerFor(answers, 'payroll.absences', employeeId), employeeId),
        unscheduled: unscheduledOf(answerFor(answers, 'payroll.absences', employeeId), employeeId),
        benefits: benefitsOf(answerFor(answers, 'payroll.benefits', employeeId), employeeId),
      },
    ]),
  );

  const kept = rows.map((row) => JSON.parse(row.input) as Kept);
  // The answers the run was computed under, where they are no longer the ones in force.
  const earlierIds = [
    ...new Set(
      kept.flatMap(({ stated: ids }) => [ids?.absences, ids?.benefits].flatMap((id) => id ?? [])),
    ),
  ];
  const before = new Map(
    earlierIds.length
      ? (
          await tx
            .select(answerColumns)
            .from(questionAnswers)
            .innerJoin(questions, ofQuestion)
            .where(
              and(
                eq(questionAnswers.companyId, companyId),
                inArray(questionAnswers.id, earlierIds),
              ),
            )
        )
          .map((row) => opened(seal, companyId, row))
          .filter(readable)
          .map((answer) => [answer.answerId, answer] as const)
      : [],
  );
  const lines = rows.map((row, index): PayrollStatedLine => {
    const input = kept[index]!;
    const ids = input.stated;
    const [given] = seal ? openRecords<GivenEntry>(seal, companyId, input.given) : [];
    const paid = (kind: string) =>
      (input.items ?? [])
        .filter((item) => item.kind === kind)
        .reduce((sum, item) => sum + BigInt(item.amount), 0n);
    return {
      contractId: row.contractId,
      employeeId: row.employeeId,
      terms: termsState(usedTerms.get(`${row.contractId}/${row.termsSeq}`)!),
      activeDays: input.activeDays ?? null,
      salary: paid('salary'),
      leaveDays: input.leave?.days ?? given?.leaveDays ?? null,
      leavePay: paid('leave'),
      sick: seal
        ? openRecords<{ series: string; number: string; code: string; from: string; to: string }>(
            seal,
            companyId,
            input.sick,
          ).map(({ series, number, code, from, to }) => ({
            series,
            number,
            code,
            from: from as LocalDate,
            to: to as LocalDate,
          }))
        : [],
      // A run that did not keep its entry holds only the taxable part of its benefits.
      benefits:
        ids && seal
          ? (given?.benefits ?? []).map((item) => ({
              kind: item.kind,
              label: item.label,
              value: givenValue(item),
            }))
          : input.benefits?.length
            ? null
            : [],
      benefitKinds: (input.benefits ?? []).map((item) => item.kind),
      stated: ids
        ? {
            absences: ids.absences ? absencesOf(before.get(ids.absences), row.employeeId) : null,
            benefits: ids.benefits ? benefitsOf(before.get(ids.benefits), row.employeeId) : null,
          }
        : null,
    };
  });
  const names = new Map(
    people.size
      ? (
          await tx
            .select({ id: employees.id, name: parties.name })
            .from(employees)
            .innerJoin(
              parties,
              and(eq(parties.companyId, employees.companyId), eq(parties.id, employees.partyId)),
            )
            .where(and(eq(employees.companyId, companyId), inArray(employees.id, [...people])))
        ).map((row) => [row.id, row.name])
      : [],
  );
  return {
    state: { month: run.month, workingDays: run.workingDays, lines, contracts, stated, names },
    readSet: [
      {
        kind: 'payrollTerms',
        id: run.month,
        version: hashOf([...contracts].map(([id, { terms }]) => [id, terms.seq])),
      },
      ...answers.map((answer) => ({
        kind: 'answer' as const,
        id: answer.questionId,
        version: answer.answerId,
      })),
    ],
  };
}
