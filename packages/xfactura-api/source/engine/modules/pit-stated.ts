import { and, eq, inArray } from 'drizzle-orm';
import { z } from 'zod';
import { requireCondition } from 'xfactura-core/errors';
import { individualForms, entityFormOf } from 'xfactura-core/ro/entity';
import {
  sourceSubject,
  statedAbout,
  statedKindIds,
  statedKinds,
  type AdjustmentsFact,
  type AttributionFact,
  type HolderAnswer,
  type LossesFact,
  type NormFact,
  type StatedKind,
} from 'xfactura-core/ro/pit';
import { answerClasses, questionKind, type QuestionSubject } from 'xfactura-core/questions/kinds';
import type { LocalDate } from 'xfactura-core/time';
import type { Transaction } from '../db/database';
import { incomeSources, parties, partyCnps } from '../db/schema';
import type { Actor, Commands } from '../kernel/commands';
import { entryTextKeys, maskCnps, maskCnpText } from '../kernel/personal';
import { holderOf } from '../kernel/pit-marks';
import { statedAnswers } from '../kernel/pit-stated';
import { loadState } from '../kernel/state';
import { agreements, agreementsIn, quotaText } from './enterprise';
import {
  carryConflictText,
  filedReturns,
  lateNormText,
  lossConflict,
  lossConflictText,
} from './pit';

/*
 * What people state about a year of a PFA, II or IF (core `ro/pit/stated.ts`), as the engine takes
 * and shows it: the checks on such a question and its answer, and the reads `pfa.facts` and
 * `pfa.holder`.
 */

const isStated = (kind: string): kind is StatedKind => Object.hasOwn(statedKinds, kind);

async function formIn(tx: Transaction, companyId: string, year: number) {
  const { loaded } = await loadState(tx, companyId, { profile: true });
  return entityFormOf(loaded.profile, `${year}-12-31` as LocalDate);
}

/** The people of an enterprise in a year, in the order of the last agreement in force. */
export async function membersIn(tx: Transaction, companyId: string, year: number) {
  const found = agreementsIn(
    await agreements(tx, companyId),
    `${year}-01-01`,
    `${year}-12-31`,
  ).flatMap((agreement) => agreement.members);
  return [...new Set(found.map((member) => member.partyId))];
}

/** Refuses a question, and its answer (`value`), that does not fit the company: a source or a
 * member it does not have, a holder's fact of an enterprise, a loss the return filed here
 * contradicts, or a D212 of an enterprise that does not say whose it is. */
export async function checkStated(
  tx: Transaction,
  companyId: string,
  asked: { kind: string; subject: QuestionSubject; params: unknown },
  value?: unknown,
) {
  if (asked.kind === 'obligation.filed') {
    const params = asked.params as { kind: string; period: string; partyId?: string };
    if (params.kind !== 'D212') return;
    const year = Number(params.period.slice(0, 4));
    const members =
      (await formIn(tx, companyId, year)) === 'if' ? await membersIn(tx, companyId, year) : [];
    // Without its members recorded, nobody can be named.
    if (!members.length && !params.partyId) return;
    requireCondition(
      params.partyId && members.includes(params.partyId),
      'D212_FILED_MEMBER',
      members.length && value !== undefined && !params.partyId
        ? 'Întrebarea nu spune despre declarația cărui membru este vorba, iar fiecare membru al întreprinderii familiale o depune pe a sa. Retrageți întrebarea, dacă nu a primit încă răspuns, și înregistrați depunerea pentru fiecare membru.'
        : members.length
          ? 'Fiecare membru al întreprinderii familiale depune propria declarație unică: indicați membrul a cărui declarație a fost depusă.'
          : 'Declarația unică se depune aici pentru titular: nu indicați un membru.',
      422,
      { members },
    );
    requireCondition(
      asked.subject.id === `D212/${params.period}/${params.partyId}`,
      'QUESTION_SUBJECT',
      'Întrebarea despre declarația unică a unui membru are ca obiect declarația, anul și membrul.',
      422,
      { subject: { kind: 'obligation', id: `D212/${params.period}/${params.partyId}` } },
    );
    return;
  }
  if (asked.kind === 'pit.holder') {
    const { partyId } = (value ?? {}) as Partial<HolderAnswer>;
    if (!partyId) return;
    const [party] = await tx
      .select({ kind: parties.kind })
      .from(parties)
      .where(and(eq(parties.companyId, companyId), eq(parties.id, partyId)));
    requireCondition(
      party?.kind === 'ro_individual',
      'PIT_HOLDER_PARTY',
      'Titularul este un partener persoană fizică din evidența companiei.',
    );
    return;
  }
  if (!isStated(asked.kind)) return;
  const about = statedAbout(asked.kind, asked.subject);
  requireCondition(
    about,
    'QUESTION_SUBJECT',
    'Obiectul întrebării este anul, urmat de sursa de venit sau de membru, după tipul întrebării.',
    422,
    { subjects: [...questionKind(asked.kind)!.subjects] },
  );
  const form = await formIn(tx, companyId, about.year);
  // Losses and incomes from before the business had this form are stated all the same.
  const forms = individualForms.includes(form) || value === undefined;
  requireCondition(
    forms || ['pit.losses', 'pit.gross', 'pit.eurRate'].includes(asked.kind),
    'PIT_STATED_FORM',
    'Aceste date se înregistrează pentru o PFA, II sau IF.',
  );
  const sources = new Set(
    (
      await tx
        .selectDistinct({ id: incomeSources.sourceId })
        .from(incomeSources)
        .where(eq(incomeSources.companyId, companyId))
    ).map((row) => row.id),
  );
  const named = [
    ...(about.sourceId ? [about.sourceId] : []),
    ...(asked.kind === 'pit.adjustments' && value
      ? (value as AdjustmentsFact).items.map((item) => item.sourceId)
      : []),
    ...(asked.kind === 'pit.attribution' && value
      ? [
          ...(value as AttributionFact).accounts.map((item) => item.sourceId),
          ...(value as AttributionFact).shared.flatMap((item) =>
            item.key.kind === 'fixed' ? item.key.shares.map((share) => share.sourceId) : [],
          ),
        ]
      : []),
  ];
  requireCondition(
    named.every((id) => sources.has(id)),
    'INCOME_SOURCE',
    'Sursa de venit indicată nu este înregistrată.',
    404,
  );
  const everyone = (await agreements(tx, companyId)).flatMap((agreement) =>
    agreement.members.map((member) => member.partyId),
  );
  if (['pit.income', 'pit.choices'].includes(asked.kind))
    requireCondition(
      form !== 'if',
      'PIT_IF_PERSONAL_INCOME',
      'Alte venituri și alegerile pentru CAS și CASS sunt ale fiecărui membru, nu ale întreprinderii familiale: opțiunile se înregistrează la situația membrului.',
    );
  if (asked.kind === 'pit.member' || about.partyId)
    requireCondition(
      about.partyId && everyone.includes(about.partyId),
      'PIT_IF_MEMBER',
      'Persoana indicată nu este membru al întreprinderii familiale.',
    );
  if (asked.kind === 'pit.norm' && value) {
    const { setOn } = value as NormFact;
    requireCondition(
      !setOn || setOn <= `${about.year}-12-31`,
      'PIT_NORM_SET_DATE',
      setOn ? lateNormText(about.year, setOn) : '',
    );
  }
  if (asked.kind !== 'pit.losses') return;
  requireCondition(
    about.partyId || !everyone.length,
    'PIT_IF_MEMBER',
    'Pierderile unei întreprinderi familiale sunt ale membrilor: indicați membrul.',
  );
  if (value === undefined) return;
  const { losses } = value as LossesFact;
  requireCondition(
    losses.every((item) => item.year <= about.year),
    'PIT_LOSS_YEAR',
    `La sfârșitul anului ${about.year} se recuperează numai pierderi din acel an sau din anii dinainte.`,
  );
  const filed = (await filedReturns(tx, companyId, about.partyId)).get(about.year);
  const stated = { sourceId: about.sourceId!, partyId: about.partyId, year: about.year, losses };
  const kept = lossConflict(filed, stated);
  requireCondition(
    kept === null,
    'PIT_LOSS_CONTRADICTED',
    kept === null ? '' : lossConflictText(about.year, kept),
    409,
    { subject: sourceSubject(about.year, about.sourceId!, about.partyId) },
  );
  const changed = await carryConflictText(tx, companyId, stated);
  requireCondition(changed === null, 'PIT_LOSS_CONTRADICTED', changed ?? '', 409, {
    subject: sourceSubject(about.year, about.sourceId!, about.partyId),
  });
}

/** The members of an enterprise who each file a D212 for a year, with their names; null when the
 * business is no enterprise that year or its members are not recorded. */
export async function filingMembers(tx: Transaction, companyId: string, year: number) {
  if ((await formIn(tx, companyId, year)) !== 'if') return null;
  const ids = await membersIn(tx, companyId, year);
  if (!ids.length) return null;
  const names = new Map(
    (
      await tx
        .select({ id: parties.id, name: parties.name })
        .from(parties)
        .where(and(eq(parties.companyId, companyId), inArray(parties.id, ids)))
    ).map((row) => [row.id, row.name]),
  );
  return ids.map((partyId) => ({ partyId, name: names.get(partyId) ?? '' }));
}

export const factsInput = z.object({ year: z.number().int().min(2000).max(2100) }).strict();
export const factsView = z.object({
  year: z.number(),
  form: z.string(),
  /** Every fact stated about the year in force, by kind and subject. */
  items: z.array(
    z.object({
      kind: z.enum(statedKindIds as [StatedKind, ...StatedKind[]]),
      subject: z.object({ kind: z.string(), id: z.string() }),
      sourceId: z.string().nullable(),
      partyId: z.string().nullable(),
      /** The question it answers: answering it again (`questions.answer`) replaces the fact. */
      questionId: z.string(),
      /** As answered; null and `redacted` for a caller who may not read its data classes. */
      value: z.unknown(),
      redacted: z.literal(true).optional(),
      evidenceId: z.string(),
      answeredBy: z.string(),
      at: z.string(),
      /** How many answers the question was given; all are kept. */
      versions: z.number(),
    }),
  ),
  next: z.string().nullable(),
});
export const holderView = z.object({
  form: z.string(),
  /** The holder of a PFA or II as stated (`pit.holder`); null until then, and for an IF. */
  holder: z
    .object({
      /** The partner record that names them, or null when the answer did not. */
      partyId: z.string().nullable(),
      lastName: z.string(),
      firstName: z.string(),
      /** Whether that record holds their CNP, sealed; the number is never read here. */
      cnpRecorded: z.boolean(),
    })
    .nullable(),
  /** An IF's members under the last agreement in force; empty otherwise. */
  members: z.array(
    z.object({
      partyId: z.string(),
      name: z.string(),
      quota: z.string(),
      representative: z.boolean(),
      cnpRecorded: z.boolean(),
    }),
  ),
});

export class PitFacts {
  constructor(
    private readonly commands: Commands,
    private readonly clock: () => number,
  ) {}

  /** What was stated about a year and is in force. */
  facts(actor: Actor, input: z.infer<typeof factsInput>) {
    return this.commands.read(actor, 'pfa.facts', async (tx, access) => {
      const disclosable = await this.commands.disclosable(tx, actor, access.role);
      const personal = disclosable(['personal']);
      return {
        year: input.year,
        form: await formIn(tx, actor.companyId, input.year),
        items: (await statedAnswers(tx, actor.companyId))
          .filter((answer) => answer.year === input.year)
          .map(({ year: _, value, ...answer }) => ({
            ...answer,
            // What a person typed may print a CNP: a description, a file's text.
            ...(disclosable(answerClasses(answer.kind, answer.subject))
              ? { value: personal ? value : maskCnps(value, [], entryTextKeys) }
              : { value: null, redacted: true as const }),
          })),
        next: null,
      };
    });
  }

  /** Who the holder is, or the members: by partner, and whether each one's CNP is sealed. */
  holder(actor: Actor) {
    return this.commands.read(actor, 'pfa.holder', async (tx, access) => {
      const personal = (await this.commands.disclosable(tx, actor, access.role))(['personal']);
      const shown = (text: string) => (personal ? text : maskCnpText(text, true));
      const today = new Date(this.clock()).toISOString().slice(0, 10) as LocalDate;
      const { loaded } = await loadState(tx, actor.companyId, { profile: true });
      const form = entityFormOf(loaded.profile, today);
      const sealed = new Set(
        (
          await tx
            .select({ partyId: partyCnps.partyId })
            .from(partyCnps)
            .where(eq(partyCnps.companyId, actor.companyId))
        ).map((row) => row.partyId),
      );
      const holder = form === 'if' ? null : await holderOf(tx, actor.companyId);
      const inForce =
        form === 'if'
          ? agreementsIn(await agreements(tx, actor.companyId), today, today).at(-1)
          : undefined;
      const names = new Map(
        (
          await tx
            .select({ id: parties.id, name: parties.name })
            .from(parties)
            .where(eq(parties.companyId, actor.companyId))
        ).map((row) => [row.id, row.name]),
      );
      return {
        form,
        holder: holder && {
          partyId: holder.partyId ?? null,
          lastName: shown(holder.lastName),
          firstName: shown(holder.firstName),
          cnpRecorded: holder.partyId !== undefined && sealed.has(holder.partyId),
        },
        members: (inForce?.members ?? []).map((member) => ({
          partyId: member.partyId,
          name: shown(names.get(member.partyId) ?? ''),
          quota: quotaText(member.quotaBp),
          representative: member.representative,
          cnpRecorded: sealed.has(member.partyId),
        })),
      };
    });
  }
}
