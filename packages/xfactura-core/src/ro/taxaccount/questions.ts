import { z } from 'zod';
import type { QuestionKind } from '../../questions/kinds';
import type { Loaded } from '../../kernel/treatment';
import { LEDGER_CURRENCY, parseMoney } from '../../money';
import { isLocalDate } from '../../time';
import { leiText } from './obligations';

/*
 * What the tax account asks people when the books are taken over: which obligations and periods
 * an opening balance towards the state is made of. The answer comes from the returns, decisions
 * and payments of the program the company leaves; it is never derived from the balance.
 */

/*
 * Whether what a decision established is outstanding (Codul de procedură fiscală, art. 157): rd. 39
 * of the VAT return leaves out what alin. (2) does not count as such on the day of the filing, and
 * takes it in the period it becomes outstanding again (OPANAF nr. 174/2026, anexa nr. 2). The books
 * keep it open either way, and only a person knows of a suspension or a guarantee.
 */

const day = z.string().refine((value): boolean => isLocalDate(value), 'Dată invalidă.');
const amount = z.string().regex(/^(0|[1-9]\d{0,15})(\.\d{1,2})?$/);

export const taxOpeningAnswer = z
  .object({
    parts: z
      .array(
        z
          .object({
            /** The obligation as its return or decision names it. */
            obligation: z.string().trim().min(3).max(200),
            period: z
              .string()
              .regex(/^\d{4}(-(0[1-9]|1[0-2]|Q[1-4]))?$/)
              .optional(),
            amount,
            /** Whether the part is owed to the state or to be recovered from it. */
            side: z.enum(['owed', 'recoverable']),
            dueDate: day.optional(),
          })
          .strict(),
      )
      .min(1)
      .max(500),
    /** The returns, decisions and payment orders that show them. */
    evidenceIds: z.array(z.uuid()).min(1).max(50),
  })
  .strict();
export type TaxOpeningAnswer = z.infer<typeof taxOpeningAnswer>;

export const taxOpeningBalance: QuestionKind<
  { account: string; amount: string; side: 'owed' | 'recoverable' },
  TaxOpeningAnswer
> = {
  id: 'tax.opening',
  summary:
    'Which obligations and periods an opening balance owed to or recoverable from the state is made of, with the returns, decisions and payments that show it; an obligation owed and a sum overpaid are separate parts, never their difference.',
  holds: 'once',
  subjects: ['openItem'],
  params: z
    .object({
      account: z.string().min(3).max(100),
      amount,
      side: z.enum(['owed', 'recoverable']),
    })
    .strict(),
  answer: () => taxOpeningAnswer,
  prompt: (_subject, params) =>
    `Din ce obligații și perioade este format soldul de ${leiText(parseMoney(params.amount, LEDGER_CURRENCY))} din contul ${params.account}, ${params.side === 'owed' ? 'datorat statului' : 'de recuperat de la stat'}, preluat la deschidere? Indicați fiecare obligație cu perioada, suma și scadența ei și atașați declarațiile, deciziile sau plățile care o arată. O datorie și o sumă plătită în plus se trec separat.`,
  evidence: (value) => value.evidenceIds,
};

/** Why a tax established by a decision is not outstanding, by the letters of art. 157 alin. (2) of
 * the procedure code: `facility` lit. a) and a^1), `suspended` lit. b), `guaranteed` lit. b^1),
 * `reorganization` lit. c), `restructuring` lit. c^1) (from 8 August 2026), `collateral` lit. e);
 * `other`: lit. d), d^1) or another law, which the reason names. */
export const decisionGrounds = [
  'suspended',
  'guaranteed',
  'facility',
  'reorganization',
  'restructuring',
  'collateral',
  'other',
] as const;
export type DecisionGround = (typeof decisionGrounds)[number];

/** Each as it reads after the decision's name. */
export const decisionGroundText: Record<DecisionGround, string> = {
  suspended: 'executarea ei este suspendată de instanță',
  guaranteed: 'este contestată, iar suma este garantată',
  facility: 'suma este cuprinsă într-o înlesnire la plată în derulare',
  reorganization: 'termenele de plată din planul de reorganizare judiciară nu s-au împlinit',
  restructuring: 'termenele de plată din acordul sau planul de restructurare nu s-au împlinit',
  collateral: 'suma corespunde unui bun sechestrat, valorificat cu plata în rate',
  other: 'suma nu este restantă potrivit legii indicate în motiv',
};
const restructuringFrom = '2026-08-08';

export const vatDecisionAnswer = z.union([
  z.object({ outstanding: z.literal(true) }).strict(),
  z
    .object({
      outstanding: z.literal(false),
      ground: z.enum(decisionGrounds),
      /** The day the state began. */
      from: day,
      /** The day the sum became outstanding again; without it, the state holds. */
      until: day.optional(),
      /** The court's ruling, the letter of guarantee, the decision approving the facility. */
      evidenceId: z.uuid(),
      reason: z.string().trim().min(10).max(500),
    })
    .strict()
    .refine((value) => value.until === undefined || value.until > value.from, {
      path: ['until'],
      message: 'Suma redevine restantă după ziua în care a încetat să fie.',
    })
    .refine((value) => value.ground !== 'restructuring' || value.from >= restructuringFrom, {
      path: ['from'],
      message: 'Acest temei se aplică din 08.08.2026 (Legea nr. 170/2026).',
    }),
]);
export type VatDecisionAnswer = z.infer<typeof vatDecisionAnswer>;

export const vatDecision: QuestionKind<
  { number?: string | undefined; date?: string | undefined },
  VatDecisionAnswer
> = {
  id: 'vat.decision',
  summary:
    'Whether the VAT and accessories a decision established are outstanding (L207/2015 art. 157): not while its enforcement is suspended by a court, it is contested with a guarantee, or a facility, a plan or another law covers the sum. Rd. 39 of the D300 leaves the sum out, and takes it back in the first return due from `until` on (OPANAF 174/2026, annex 2); the books keep it open. Cited in the basis of a payment to the state, it keeps the money off the decision.',
  holds: 'untilChanged',
  subjects: ['document'],
  params: z
    .object({ number: z.string().min(1).max(100).optional(), date: day.optional() })
    .strict(),
  answer: () => vatDecisionAnswer,
  prompt: (_subject, params) =>
    `Suma stabilită prin decizia ANAF${params.number ? ` nr. ${params.number}` : ''}${params.date ? ` din ${params.date.split('-').reverse().join('.')}` : ''} este restantă? Nu este dacă executarea deciziei este suspendată de instanță, dacă decizia este contestată și suma este garantată, dacă suma intră într-o înlesnire la plată sau într-un plan cu termene de plată viitoare ori dacă altă lege prevede așa (Codul de procedură fiscală, art. 157 alin. (2)). În acest caz, indicați temeiul, data de la care se aplică și motivul și atașați documentul. Decontul de TVA nu cuprinde suma la rândul 39 cât timp nu este restantă. Când redevine restantă, răspundeți din nou și scrieți data.`,
  evidence: (value) => (value.outstanding ? [] : [value.evidenceId]),
};

/** The subjects of the decisions that the answers a proposal cites say are not outstanding on a
 * day. */
export function decisionsNotOutstanding(loaded: Loaded, date: string): ReadonlySet<string> {
  const subjects = new Set<string>();
  for (const record of loaded.answers.values()) {
    if (record.kind !== vatDecision.id) continue;
    const parsed = vatDecisionAnswer.safeParse(record.value);
    if (!parsed.success || parsed.data.outstanding) continue;
    const { from, until } = parsed.data;
    if (from <= date && (until === undefined || date < until))
      subjects.add(`document:${record.subject.id}`);
  }
  return subjects;
}
