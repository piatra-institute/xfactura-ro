import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { hashOf } from 'xfactura-core/hash';
import type { JsonValue, ReadSetEntry } from 'xfactura-core/kernel';
import { answerClasses, questionKind } from 'xfactura-core/questions/kinds';
import {
  statedAbout,
  statedKindIds,
  type AdjustmentsFact,
  type AmountFact,
  type AttributionFact,
  type ChoicesFact,
  type EurRateFact,
  type IncomeFact,
  type LossesFact,
  type MemberFact,
  type NormFact,
  type StatedKind,
} from 'xfactura-core/ro/pit';
import type { Transaction } from '../db/database';
import { questionAnswers, questions } from '../db/schema';

/*
 * What people stated about the years of a PFA, II or IF that no register holds (core
 * `ro/pit/stated.ts`): the answers in force, read by the fiscal register, the D212 and the D204.
 */

/** In a return's read facts, the losses last stated before a year (`Stated.losses`), by the year
 * and the member: whichever year's statement holds. */
const lossesBefore = 'pit.losses.before';

/** An answer in force, with who it is about. */
export interface StatedAnswer {
  kind: StatedKind;
  subject: { kind: string; id: string };
  year: number;
  sourceId: string | null;
  partyId: string | null;
  questionId: string;
  /** How many answers it was given, this one counted. */
  versions: number;
  value: unknown;
  evidenceId: string;
  answeredBy: string;
  at: string;
}

/** The answers in force on these questions, one a subject, in a stable order. */
export async function statedAnswers(tx: Transaction, companyId: string): Promise<StatedAnswer[]> {
  const rows = await tx
    .select({
      kind: questions.kind,
      subjectKind: questions.subjectKind,
      subjectId: questions.subjectId,
      questionId: questions.id,
      value: questionAnswers.value,
      evidenceId: questionAnswers.evidenceId,
      answeredBy: questionAnswers.answeredBy,
      at: questionAnswers.createdAt,
    })
    .from(questionAnswers)
    .innerJoin(
      questions,
      and(
        eq(questions.companyId, questionAnswers.companyId),
        eq(questions.id, questionAnswers.questionId),
      ),
    )
    .where(and(eq(questionAnswers.companyId, companyId), inArray(questions.kind, statedKindIds)))
    .orderBy(
      sql`coalesce(${questionAnswers.engineAt}, 0)`,
      asc(questionAnswers.questionId),
      asc(questionAnswers.seq),
    );
  const held = new Map<string, StatedAnswer>();
  for (const { subjectKind, subjectId, value, ...row } of rows) {
    const kind = row.kind as StatedKind;
    const subject = { kind: subjectKind, id: subjectId };
    const about = statedAbout(kind, subject);
    if (!about) continue;
    const key = `${kind}|${subjectId}`;
    held.set(key, {
      ...row,
      ...about,
      kind,
      subject,
      versions: (held.get(key)?.versions ?? 0) + 1,
      value: questionKind(kind)!.answer({}).parse(JSON.parse(value)),
    });
  }
  return [...held.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, answer]) => answer);
}

/** The same, each found by what it is about. It remembers what was looked for (`read`), found or
 * not: a return is stale once one of those facts changes, or is first stated, and no other. */
export class Stated {
  private readonly byKey: Map<string, StatedAnswer>;
  private readonly seen = new Set<string>();
  constructor(readonly answers: readonly StatedAnswer[]) {
    this.byKey = new Map(answers.map((answer) => [`${answer.kind}|${answer.subject.id}`, answer]));
  }
  private get<T>(kind: StatedKind, ...id: (string | number)[]) {
    const key = `${kind}|${id.join('/')}`;
    this.seen.add(key);
    return this.byKey.get(key)?.value as T | undefined;
  }
  /** The same without what is personal data: a register computed from them tells nothing of it. */
  withoutPersonal(): Stated {
    return new Stated(
      this.answers.filter(
        ({ kind, subject }) => !answerClasses(kind, subject).includes('personal'),
      ),
    );
  }
  /** Whether the holder stated something of theirs that the year's contributions or tax count:
   * other income, or an income chosen for CAS. Salaries or a pension count only with it. */
  countsPersonal(year: number): boolean {
    const income = this.byKey.get(`pit.income|${year}`)?.value as IncomeFact | undefined;
    const choices = this.byKey.get(`pit.choices|${year}`)?.value as ChoicesFact | undefined;
    return Boolean(
      income?.declared.length || income?.activities || choices?.casIncome !== undefined,
    );
  }
  /** What was looked for so far, as `statedInputs` reads it again. */
  get read(): string[] {
    return [...this.seen].sort();
  }
  /** Counts a fact as read that was taken from `answers`, or not found there. */
  note(kind: StatedKind, ...id: (string | number)[]) {
    this.seen.add(`${kind}|${id.join('/')}`);
  }
  /** A year's rate without counting it as read: whether a limit needed it is known later
   * (`note`). */
  peekEurRate = (year: number) =>
    this.byKey.get(`pit.eurRate|${year}`)?.value as EurRateFact | undefined;
  eurRate = (year: number) => this.get<EurRateFact>('pit.eurRate', year);
  norm = (year: number, sourceId: string) => this.get<NormFact>('pit.norm', year, sourceId);
  gross = (year: number, sourceId: string) => this.get<AmountFact>('pit.gross', year, sourceId);
  adjustments = (year: number) => this.get<AdjustmentsFact>('pit.adjustments', year)?.items;
  attribution = (year: number) => this.get<AttributionFact>('pit.attribution', year);
  income = (year: number) => this.get<IncomeFact>('pit.income', year);
  choices = (year: number) => this.get<ChoicesFact>('pit.choices', year);
  member = (year: number, partyId: string) => this.get<MemberFact>('pit.member', year, partyId);
  /** The losses of each source last stated for a year before this one: a holder's, or a member's. */
  losses(before: number, partyId: string | null) {
    this.seen.add(`${lossesBefore}|${before}/${partyId ?? ''}`);
    const latest = new Map<string, { sourceId: string; year: number; stated: LossesFact }>();
    for (const answer of this.answers) {
      if (answer.kind !== 'pit.losses' || answer.partyId !== partyId || answer.year >= before)
        continue;
      const sourceId = answer.sourceId!;
      if ((latest.get(sourceId)?.year ?? 0) < answer.year)
        latest.set(sourceId, { sourceId, year: answer.year, stated: answer.value as LossesFact });
    }
    return [...latest.values()];
  }
}

export const statedFacts = async (tx: Transaction, companyId: string) =>
  new Stated(await statedAnswers(tx, companyId));

/** Whether an answer says there is none of what was asked: the same as no answer to a return. */
export function statesNothing(kind: StatedKind, value: unknown) {
  if (kind === 'pit.adjustments') return !(value as AdjustmentsFact).items.length;
  if (kind === 'pit.choices') {
    const { casIncome, cassOption } = value as ChoicesFact;
    return casIncome === undefined && !cassOption;
  }
  if (kind !== 'pit.income') return false;
  const { declared, activities, status } = value as IncomeFact;
  return !declared.length && !activities && !status;
}

/** What a year's return reads of these answers, as one entry of its read set: those it looked for
 * when it was prepared (`Stated.read`). For a return that did not keep them: the year's own, of the
 * business and of this member, and the losses before it. No entry without any, so a return prepared
 * before anyone stated one stays current. */
export async function statedInputs(
  tx: Transaction,
  companyId: string,
  income: string,
  partyId: string | null,
  read: readonly string[] | undefined,
): Promise<ReadSetEntry[]> {
  const stated = await statedFacts(tx, companyId);
  const keys = new Set(
    read ?? [
      `${lossesBefore}|${income}/${partyId ?? ''}`,
      ...stated.answers
        .filter(
          (answer) =>
            answer.year === Number(income) &&
            answer.kind !== 'pit.losses' &&
            (answer.partyId === null || answer.partyId === partyId),
        )
        .map((answer) => `${answer.kind}|${answer.subject.id}`),
    ],
  );
  const held: JsonValue[] = stated.answers
    .filter(
      ({ kind, subject, value }) =>
        keys.has(`${kind}|${subject.id}`) && !statesNothing(kind, value),
    )
    .map(({ kind, subject, value }) => ({ kind, subject, value: value as JsonValue }));
  for (const key of [...keys].sort()) {
    const [kind, id = ''] = key.split('|');
    if (kind !== lossesBefore) continue;
    const [before, of] = id.split('/');
    for (const item of stated.losses(Number(before), of || null))
      held.push({ ...item, stated: item.stated as unknown as JsonValue });
  }
  return held.length ? [{ kind: 'profile', id: 'pit-stated', version: hashOf(held) }] : [];
}
