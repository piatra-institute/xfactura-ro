import { z } from 'zod';
import type { QuestionKind, QuestionSubject } from '../../questions/kinds';
import { normCriteria } from '../declarations/d212';

/*
 * What a person states about a year of a PFA, II or IF that no register of the engine holds: the
 * euro rate, the norm of each source, its gross income and losses from outside the books, the
 * adjustments, the attribution of the accounts to the sources, the holder's other income, and the
 * CAS and CASS choices (each member's own, in an IF). Each is a question kind whose subject is the
 * year (with the source, or the member), so every answer is kept with who gave it, when and on
 * what document, and a later one replaces it without erasing it. The fiscal register, the D212 and
 * the D204 read the answers in force; an input given with the call comes first.
 */

const day = z.iso.date();
export const statedAmount = z.string().regex(/^(0|[1-9]\d{0,15})(\.\d{1,2})?$/);
const positiveAmount = statedAmount.refine((amount) => Number(amount) > 0, {
  message: 'Suma trebuie să fie mai mare decât zero.',
});
const percent = z.string().regex(/^(0|[1-9]\d?)(\.\d{1,2})?$/);
const sharePercent = z.string().regex(/^(100|[1-9]?\d)(\.\d{1,2})?$/);
const accountMatch = z.string().regex(/^[1-9]\d{0,3}(\.[A-Z0-9_-]{1,24})*$/);
const evidenceId = z.uuid();

/** BNR's average EUR rate of a year, from its publication. */
export const eurRateFact = z
  .object({ rate: z.string().regex(/^\d{1,3}\.\d{1,4}$/), evidenceId })
  .strict();

/** The norm the DGRFP published for a source, with the highest increasing and reducing
 * coefficients that apply (norme pct. 8 alin. (6)–(7)). */
export const normFact = z
  .object({
    norm: statedAmount,
    increasePercent: percent.optional(),
    /** The criterion the coefficient comes from (norme pct. 8 alin. (7)), as the D212 web form
     * codes them (`normCriterionNames`). */
    increaseCriterion: z.enum(normCriteria).optional(),
    reductionPercent: percent.optional(),
    reductionCriterion: z.enum(normCriteria).optional(),
    /** The day the DGRFP set the norm (its decision), for the years whose floor counts the
     * minimum wage in force then (art. 69 alin. (3) before the income of 2026). */
    setOn: day.optional(),
    /** The minimum wage in force that day, with its act: read only when the register of legal
     * parameters does not hold that month. */
    minimumWage: z.object({ amount: positiveAmount, evidenceId }).strict().optional(),
    evidenceId,
  })
  .strict();

export const amountFact = z.object({ amount: statedAmount, evidenceId }).strict();

/** A non-cash item the books do not hold: income in kind, business assets taken into the owner's
 * patrimony at market value, debts forgiven (art. 68 alin. (2); norme pct. 7 alin. (2)), and the
 * undepreciated value of assets sold, within their price (pct. 7 alin. (5) lit. o)). */
export const adjustmentFact = z
  .object({
    sourceId: z.uuid(),
    kind: z.enum(['in_kind', 'withdrawn_assets', 'forgiven_debts', 'undepreciated_sold']),
    amount: statedAmount,
    description: z.string().trim().min(3).max(300),
    evidenceId,
  })
  .strict();

/** The source of each account and, for the expenses that serve several, the key (OMFP nr.
 * 3.254/2017 art. 3 alin. (3)–(4), art. 4 alin. (1), art. 5 alin. (1)). */
export const attributionFact = z
  .object({
    accounts: z
      .array(z.object({ match: accountMatch, sourceId: z.uuid() }).strict())
      .max(200)
      .default([]),
    shared: z
      .array(
        z
          .object({
            match: accountMatch,
            key: z.discriminatedUnion('kind', [
              z.object({ kind: z.literal('gross') }).strict(),
              z
                .object({
                  kind: z.literal('fixed'),
                  shares: z
                    .array(z.object({ sourceId: z.uuid(), percent: sharePercent }).strict())
                    .min(2)
                    .max(20),
                })
                .strict(),
            ]),
            evidenceId,
          })
          .strict(),
      )
      .max(50)
      .default([]),
    evidenceId,
  })
  .strict();

/** Income declared from outside the books, as declared. */
export const declaredFact = z
  .object({
    kind: z.enum(['rent', 'investment', 'dividends', 'intellectual_property']),
    /** The income the CASS counts (art. 170 alin. (4); OPANAF nr. 2.736/2025 instr. pct. 51:
     * rent's net income, dividends and interest paid less the tax withheld). */
    amount: statedAmount,
    /** The CASS a payer withheld on it (D212 sec. 3.2.2 rd. 6), "0" when none. */
    cassWithheld: statedAmount,
    /** Its income tax is final, withheld at source: the declaration has no subsection of its own
     * for that tax. */
    taxSettled: z.boolean(),
    description: z.string().trim().min(3).max(300),
    evidenceId,
  })
  .strict();
export const otherStatusFact = z.object({ salaries: z.boolean(), pension: z.boolean() }).strict();

/** Chapter II of the D212: the option to pay CASS (art. 180) after a loss (B) or a zero net
 * income (C) in the income year. */
export const cassOptionFact = z.object({ situation: z.enum(['B', 'C']) }).strict();

/** A family enterprise's member's own situation for CAS and CASS. */
export const memberStatusFact = z
  .object({
    /** The member's situation for CAS over the whole year (art. 148, 150): one that changed within
     * it recalculates the threshold and the base (art. 151 alin. (3)), which is not computed. */
    casStatus: z.enum(['liable', 'pensioner', 'own_system']),
    /** The member opted to pay CAS below the threshold (art. 148 alin. (4)). */
    casOption: z.boolean().default(false),
    /** The member's exception from the CASS minimum (art. 174 alin. (7)–(8)). */
    cassException: z.enum(['none', 'salary', 'other_income', 'pension', 'previous_year']),
    /** The income the member chooses as the CAS base (art. 148 alin. (2)). */
    casIncome: statedAmount.optional(),
  })
  .strict();

const lossesAnswer = z
  .object({
    /** What was still to recover at the end of the year, by the year each loss is of, as the last
     * return filed declares it; empty when there was none. */
    losses: z
      .array(
        z.object({ year: z.number().int().min(2000).max(2100), amount: statedAmount }).strict(),
      )
      .max(10)
      .refine((items) => new Set(items.map((item) => item.year)).size === items.length, {
        message: 'Fiecare an se indică o singură dată.',
      }),
    evidenceId,
  })
  .strict();
const adjustmentsAnswer = z.object({ items: z.array(adjustmentFact).max(50) }).strict();
const incomeAnswer = z
  .object({
    declared: z.array(declaredFact).max(20),
    /** Net incomes and norms of other independent activities, outside these books (art. 148 alin.
     * (3), art. 170 alin. (1)). */
    activities: amountFact.optional(),
    /** Whether the holder had salaries or a pension in the year, whatever the amount; read with
     * intellectual property. */
    status: otherStatusFact.optional(),
  })
  .strict();
const choicesAnswer = z
  .object({
    /** The income chosen as the CAS base (art. 148 alin. (2)); the least the law allows without
     * it. */
    casIncome: statedAmount.optional(),
    cassOption: cassOptionFact.optional(),
    evidenceId: evidenceId.optional(),
  })
  .strict();
const memberAnswer = memberStatusFact
  .extend({ cassOption: cassOptionFact.optional(), evidenceId: evidenceId.optional() })
  .strict();

export type EurRateFact = z.infer<typeof eurRateFact>;
export type NormFact = z.infer<typeof normFact>;
export type AmountFact = z.infer<typeof amountFact>;
export type AttributionFact = z.infer<typeof attributionFact>;
export type LossesFact = z.infer<typeof lossesAnswer>;
export type AdjustmentsFact = z.infer<typeof adjustmentsAnswer>;
export type IncomeFact = z.infer<typeof incomeAnswer>;
export type ChoicesFact = z.infer<typeof choicesAnswer>;
export type MemberFact = z.infer<typeof memberAnswer>;

/** The subjects these questions are about: a year; a source in it; a member in it. */
export const yearSubject = (year: number): QuestionSubject => ({ kind: 'year', id: String(year) });
export const sourceSubject = (
  year: number,
  sourceId: string,
  partyId?: string | null,
): QuestionSubject => ({
  kind: 'sourceYear',
  id: [year, sourceId, ...(partyId ? [partyId] : [])].join('/'),
});
export const memberSubject = (year: number, partyId: string): QuestionSubject => ({
  kind: 'memberYear',
  id: `${year}/${partyId}`,
});

/** A subject's year, its source and its member; null when it is not spelled as above. */
export function statedAbout(kind: string, subject: QuestionSubject) {
  const [year = '', first, second, ...more] = subject.id.split('/');
  if (!/^20\d{2}$/.test(year) || more.length) return null;
  const known = [first, second].every((id) => id === undefined || z.uuid().safeParse(id).success);
  if (!known) return null;
  const about = {
    year: Number(year),
    sourceId: null as string | null,
    partyId: null as string | null,
  };
  if (subject.kind === 'year') return first === undefined ? about : null;
  if (subject.kind === 'memberYear') return first && !second ? { ...about, partyId: first } : null;
  if (subject.kind !== 'sourceYear' || !first || (second && kind !== 'pit.losses')) return null;
  return { ...about, sourceId: first, partyId: second ?? null };
}

/** Who or what the question names, for its reader: the source's or the member's name. */
const named = z.object({ name: z.string().trim().min(1).max(200).optional() }).strict();
type Named = z.infer<typeof named>;
const none = z.object({}).strict();
const yearOf = (subject: QuestionSubject) => subject.id.slice(0, 4);
const of = (params: Named, noun: string) => (params.name ? ` ${noun} ${params.name}` : '');

const pitEurRate: QuestionKind<Record<string, never>, EurRateFact> = {
  id: 'pit.eurRate',
  summary:
    "BNR's average EUR rate of a year, from its publication: the euro limits of art. 68 alin. (5) (norme pct. 7 alin. (6)) and the 25,000 euro threshold of a norm (art. 69 alin. (9)), which the next year's register reads too. Subject `year` `<year>`.",
  holds: 'untilChanged',
  subjects: ['year'],
  params: none,
  answer: () => eurRateFact,
  prompt: (subject) =>
    `Care este cursul mediu anual al euro în ${yearOf(subject)}, publicat de BNR? Scrieți-l cu patru zecimale și atașați documentul. Cu el se transformă în lei limitele în euro ale cheltuielilor deductibile și pragul de 25.000 de euro al normei de venit (Codul fiscal art. 68 alin. (5), art. 69 alin. (9)).`,
  evidence: (value) => [value.evidenceId],
};
const pitNorm: QuestionKind<Named, NormFact> = {
  id: 'pit.norm',
  summary:
    "The norm the DGRFP published for a source's activity and place in a year, the highest increasing and reducing coefficients with their criterion (norme pct. 8 alin. (6)–(7), codes 01–13), the day of the decision for the income of 2025 and before, and the minimum wage in force that day when the engine does not hold it. Subject `sourceYear` `<year>/<sourceId>`.",
  holds: 'untilChanged',
  subjects: ['sourceYear'],
  params: named,
  answer: () => normFact,
  prompt: (subject, params) =>
    `Care este norma de venit pe ${yearOf(subject)}${of(params, 'pentru activitatea')}, publicată de direcția regională a finanțelor publice pentru activitatea și localitatea respectivă? Atașați decizia și indicați data ei. Dacă se aplică coeficienți de corecție, indicați-l pe cel mai mare de majorare și pe cel mai mare de reducere, fiecare cu criteriul lui (Codul fiscal art. 69; norme pct. 8).`,
  evidence: (value) => [
    value.evidenceId,
    ...(value.minimumWage ? [value.minimumWage.evidenceId] : []),
  ],
};
const pitGross: QuestionKind<Named, AmountFact> = {
  id: 'pit.gross',
  summary:
    "A source's gross income of a year these books do not hold, from that year's fiscal register or the return filed: above 25,000 euro the source leaves its norm from the next year (art. 69 alin. (9)). Subject `sourceYear` `<year>/<sourceId>`.",
  holds: 'untilChanged',
  subjects: ['sourceYear'],
  params: named,
  answer: () => amountFact,
  prompt: (subject, params) =>
    `Ce venit brut a avut în ${yearOf(subject)}${of(params, 'activitatea')}? Îl găsiți în Registrul de evidență fiscală al acelui an sau în declarația depusă; atașați documentul. Dacă a depășit 25.000 de euro, din anul următor venitul net se stabilește în sistem real (Codul fiscal art. 69 alin. (9)).`,
  evidence: (value) => [value.evidenceId],
};
const pitLosses: QuestionKind<Named, LossesFact> = {
  id: 'pit.losses',
  summary:
    'The losses of a source still to recover at the end of a year, as the last return filed declares them (none: an empty list): those from before the books, or of a year in them the person takes as declared. The years up to that one are then not computed from the books. Never asked for a year whose D212 was filed here, and refused when it contradicts it. Subject `sourceYear` `<year>/<sourceId>`, and `<year>/<sourceId>/<partyId>` for each member of an IF, whose losses are their own.',
  holds: 'untilChanged',
  subjects: ['sourceYear'],
  params: named,
  answer: () => lossesAnswer,
  prompt: (subject, params) =>
    `Ce pierderi mai erau de recuperat la sfârșitul anului ${yearOf(subject)}${of(params, 'pentru')}, potrivit ultimei declarații unice depuse? Pentru fiecare an din care provine o pierdere, scrieți suma rămasă și atașați declarația; dacă nu era nicio pierdere, lăsați lista goală (Codul fiscal art. 118).`,
  evidence: (value) => [value.evidenceId],
  // A member's losses are their own, not the enterprise's.
  classesOf: (subject) => (statedAbout('pit.losses', subject)?.partyId ? ['tax', 'personal'] : []),
};
const pitAdjustments: QuestionKind<Record<string, never>, AdjustmentsFact> = {
  id: 'pit.adjustments',
  summary:
    "A year's non-cash items the books do not hold (art. 68 alin. (2); norme pct. 7 alin. (2), alin. (5) lit. o)): income in kind, business assets taken over by the holder, debts forgiven, the undepreciated value of assets sold; all of the year's, none is an empty list. Subject `year` `<year>`.",
  holds: 'untilChanged',
  subjects: ['year'],
  params: none,
  answer: () => adjustmentsAnswer,
  prompt: (subject) =>
    `Ce sume din ${yearOf(subject)} nu au trecut prin încasări și plăți: venituri în natură, bunuri trecute în patrimoniul personal, datorii iertate, valoarea neamortizată a bunurilor vândute? Dacă nu sunt, lăsați lista goală (Codul fiscal art. 68).`,
  evidence: (value) => value.items.map((item) => item.evidenceId),
};
const pitAttribution: QuestionKind<Record<string, never>, AttributionFact> = {
  id: 'pit.attribution',
  summary:
    'With several income sources in a year, the source of each account and the key of the expenses that serve several (by gross income or by fixed shares): the register is kept per source (OMFP nr. 3.254/2017 art. 3 alin. (3)–(4), art. 4–5). Subject `year` `<year>`.',
  holds: 'untilChanged',
  subjects: ['year'],
  params: none,
  answer: () => attributionFact,
  prompt: (subject) =>
    `În ${yearOf(subject)} există mai multe surse de venit: de care sursă ține fiecare cont de venituri și de cheltuieli și cum se împart cheltuielile comune, după venitul brut sau în cote fixe? Atașați nota de repartizare (OMFP nr. 3.254/2017 art. 3–5).`,
  evidence: (value) => [value.evidenceId, ...value.shared.map((item) => item.evidenceId)],
};
const pitIncome: QuestionKind<Record<string, never>, IncomeFact> = {
  id: 'pit.income',
  summary:
    "The income of a PFA's or II's holder from outside the books in a year, as declared: rent, investments, dividends and intellectual property (art. 170 alin. (2)–(3)), other independent activities (art. 148 alin. (3)), and whether they had salaries or a pension, read with intellectual property (art. 150 alin. (2), art. 154 alin. (1) lit. h^1)). None is an empty list. Not for an IF, whose members have their own. Subject `year` `<year>`.",
  holds: 'untilChanged',
  subjects: ['year'],
  params: none,
  answer: () => incomeAnswer,
  prompt: (subject) =>
    `Ce alte venituri a avut titularul în ${yearOf(subject)}, în afara acestor registre? Pentru chirii, indicați venitul net; pentru dividende și dobânzi, suma plătită, după scăderea impozitului reținut; pentru alte investiții, câștigul net; pentru drepturi de proprietate intelectuală, venitul net, după cheltuielile forfetare; pentru alte activități independente, venitul net sau norma de venit (Codul fiscal art. 148 și art. 170 alin. (4)). La fiecare, adăugați CASS reținută și documentul și spuneți dacă impozitul reținut la sursă este final. Dacă a avut drepturi de proprietate intelectuală, spuneți și dacă a avut salarii sau pensie. Dacă nu a avut alte venituri, lăsați lista goală.`,
  evidence: (value) => [
    ...value.declared.map((item) => item.evidenceId),
    ...(value.activities ? [value.activities.evidenceId] : []),
  ],
  dataClasses: ['tax', 'personal'],
};
const pitChoices: QuestionKind<Record<string, never>, ChoicesFact> = {
  id: 'pit.choices',
  summary:
    "What the holder of a PFA or II chooses for a year's CAS and CASS: the income CAS is paid on when above the least the law allows (art. 148 alin. (2)), and the option for CASS after a loss (B) or a zero net income (C) (art. 180). An empty answer chooses neither. Subject `year` `<year>`.",
  holds: 'untilChanged',
  subjects: ['year'],
  params: none,
  answer: () => choicesAnswer,
  prompt: (subject) =>
    `La ce venit alege titularul să plătească CAS pentru ${yearOf(subject)}, dacă vrea o bază mai mare decât minimul legal? Dacă optează pentru plata CASS, în ce situație se află: a avut pierdere fiscală în ${yearOf(subject)} (situația B) sau venit net zero (situația C)? Dacă nu alege nimic, răspundeți fără să completați (Codul fiscal art. 148 alin. (2) și art. 180).`,
  evidence: (value) => (value.evidenceId ? [value.evidenceId] : []),
  dataClasses: ['tax', 'personal'],
};
const pitMember: QuestionKind<Named, MemberFact> = {
  id: 'pit.member',
  summary:
    "A family enterprise's member's own situation for a year's CAS and CASS, which the enterprise's profile does not hold: insured, pensioner or in a system of their own (art. 150), the exception from the CASS minimum (art. 174 alin. (7)–(8)), the option for CAS below the threshold, the income chosen for CAS, the CASS option (art. 180). Subject `memberYear` `<year>/<partyId>`.",
  holds: 'untilChanged',
  subjects: ['memberYear'],
  params: named,
  answer: () => memberAnswer,
  prompt: (subject, params) =>
    `Care a fost în ${yearOf(subject)} situația membrului${params.name ? ` ${params.name}` : ''} față de CAS și CASS: asigurat în sistemul public, pensionar sau asigurat într-un sistem propriu? Are o excepție de la CASS minimă, de exemplu venituri din salarii? Indicați și opțiunile, dacă există: plata CAS sub plafon, venitul ales pentru CAS, plata CASS după un an cu pierdere sau cu venit zero (Codul fiscal art. 148, art. 150, art. 174 și art. 180).`,
  evidence: (value) => (value.evidenceId ? [value.evidenceId] : []),
  dataClasses: ['tax', 'personal'],
};

/** The kinds by id. */
export const statedKinds = {
  'pit.eurRate': pitEurRate,
  'pit.norm': pitNorm,
  'pit.gross': pitGross,
  'pit.losses': pitLosses,
  'pit.adjustments': pitAdjustments,
  'pit.attribution': pitAttribution,
  'pit.income': pitIncome,
  'pit.choices': pitChoices,
  'pit.member': pitMember,
} as const;
export type StatedKind = keyof typeof statedKinds;
export const statedKindIds = Object.keys(statedKinds) as StatedKind[];
