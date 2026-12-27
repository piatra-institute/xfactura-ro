import { z } from 'zod';
import type { QuestionKind } from '../../questions/kinds';
import { isLocalDate } from '../../time';
import { periodName } from '../vat-periods';

/*
 * The question of a VAT return whose carried balances meet a payment facility or insolvency
 * (OPANAF nr. 174/2026, anexa nr. 2, instructions of rd. 38 and rd. 41). The order leaves out of
 * rd. 38 the debt a facility covers and the one the tax authority entered in the creditors' table
 * with, and out of rd. 41 the negative balance of the period before the one insolvency was opened
 * in. How much of a balance that is, the books do not say. In a procedure that prevents insolvency
 * the negative balance is left out in the period the restructuring agreement was confirmed or the
 * plan homologated in (Codul de procedură fiscală, art. 167 alin. (13)), a day only a person knows.
 */

const day = z.string().refine((value): boolean => isLocalDate(value), 'Dată invalidă.');
const wholeLei = z.string().regex(/^(0|[1-9]\d{0,14})$/);
const define = <Params, Answer>(kind: QuestionKind<Params, Answer>) => kind;

/** The states of `tax.facilities` that bear on a VAT return's carried balances. */
export const carriedFacilities = [
  'rescheduling',
  'deferral',
  'insolvency',
  'restructuring',
] as const;
export type CarriedFacility = (typeof carriedFacilities)[number];

/** Insolvency and the procedures that prevent it (Legea nr. 85/2014): the debt left out is the one
 * the tax authority entered in the creditors' table with, not the one a facility was approved for. */
export const isProceedings = (facility: CarriedFacility) =>
  facility === 'insolvency' || facility === 'restructuring';

const roDay = (value: string) => value.split('-').reverse().join('.');
/** How the state began, which stays true once it ended. */
const began: Record<CarriedFacility, (day: string) => string> = {
  rescheduling: (day) => `Companiei i s-a aprobat eșalonarea la plată la ${day}.`,
  deferral: (day) => `Companiei i s-a aprobat amânarea la plată la ${day}.`,
  insolvency: (day) => `Compania a intrat în insolvență la ${day}.`,
  restructuring: (day) => `Compania a intrat în procedură de prevenire a insolvenței la ${day}.`,
};
export const facilityBegan = (facility: CarriedFacility, since: string) =>
  began[facility](roDay(since));

/** From when each of the two leaves the negative balance out of rd. 41: the first period of the
 * order's form (OPANAF nr. 174/2026, art. 6), and art. 167 alin. (13) of the procedure code (Legea
 * nr. 170/2026, art. IV). */
export const negativeLeftOutFrom = {
  insolvency: '2026-01-01',
  restructuring: '2026-08-08',
} as const;

/** Whether the question asks for the day of the confirmation, which decides rd. 41 by itself. */
export const asksConfirmation = (params: {
  facility: CarriedFacility;
  negative?: string | undefined;
}) => params.facility === 'restructuring' && params.negative !== undefined;

/** What the law asks of the balances a return would carry, for the person who states them. */
export function carriedInstruction(params: {
  facility: CarriedFacility;
  since: string;
  unpaid?: string | undefined;
  negative?: string | undefined;
}): string {
  const confirmation = asksConfirmation(params);
  return [
    facilityBegan(params.facility, params.since),
    ...(params.unpaid
      ? [
          `La rd. 38 ar trece ${params.unpaid} lei, TVA neachitată din decontul precedent. ${
            isProceedings(params.facility)
              ? 'În primul decont depus după ce organul fiscal s-a înscris la masa credală nu se preia taxa cu care s-a înscris.'
              : 'În primul decont depus după aprobarea înlesnirii nu se preia taxa pentru care a fost aprobată.'
          }`,
        ]
      : []),
    ...(params.negative
      ? [
          `La rd. 41 ar trece ${params.negative} lei, soldul sumei negative din decontul precedent. ${
            confirmation
              ? 'Soldul nu se preia în decontul perioadei în care s-a confirmat acordul de restructurare sau s-a omologat planul de restructurare: rambursarea lui se cere prin corectarea decontului precedent (Codul de procedură fiscală, art. 167 alin. (13)).'
              : 'Soldul din perioada dinaintea deschiderii insolvenței nu se preia în decontul perioadei în care s-a deschis procedura: rambursarea lui se cere prin corectarea decontului precedent.'
          }`,
        ]
      : []),
    ...(params.unpaid || !confirmation ? ['(OPANAF nr. 174/2026, anexa nr. 2.)'] : []),
  ].join(' ');
}

export const vatCarried = define({
  id: 'vat.carried',
  summary:
    "What a D300 carries of the previous return's balances when the company has a payment facility or is in insolvency or a procedure that prevents it (`tax.facilities`): rd. 38 without the debt the facility covers or the tax authority entered in the creditors' table with, rd. 41 without the negative balance of the period before the one insolvency was opened in (OPANAF 174/2026, annex 2), each in whole lei, with the reason and, in those proceedings, the day the authority was entered in the table. In a restructuring rd. 41 asks for the day the agreement was confirmed or the plan homologated instead of a figure (L207/2015 art. 167 (13)), left out while it was not.",
  holds: 'once',
  subjects: ['vatPeriod'],
  params: z
    .object({
      facility: z.enum(carriedFacilities),
      /** The day the state began, as the company fact gives it. */
      since: day,
      /** What the return would carry on rd. 38 and rd. 41, in whole lei; absent when nothing. */
      unpaid: wholeLei.optional(),
      negative: wholeLei.optional(),
    })
    .strict()
    .refine((params) => params.unpaid !== undefined || params.negative !== undefined),
  answer: (params) => {
    const upTo = (most: string) =>
      wholeLei.refine((value) => BigInt(value) <= BigInt(most), {
        message: `Cel mult ${most} lei, cât ar prelua decontul.`,
      });
    return z
      .object({
        ...(params.unpaid === undefined ? {} : { unpaid: upTo(params.unpaid) }),
        ...(params.negative === undefined || asksConfirmation(params)
          ? {}
          : { negative: upTo(params.negative) }),
        // The day the agreement was confirmed or the plan homologated; without it, not yet.
        ...(asksConfirmation(params)
          ? {
              confirmedOn: day
                .refine((value) => value >= params.since, {
                  message: `Confirmarea sau omologarea nu poate fi înainte de ${roDay(params.since)}, când a început procedura.`,
                })
                .optional(),
            }
          : {}),
        // The day the tax authority was entered in the creditors' table; without it, not yet.
        ...(params.unpaid !== undefined && isProceedings(params.facility)
          ? {
              enteredOn: day
                .refine((value) => value >= params.since, {
                  message: `Înscrierea la masa credală nu poate fi înainte de ${roDay(params.since)}, când a început procedura.`,
                })
                .optional(),
            }
          : {}),
        reason: z.string().trim().min(10).max(500),
      })
      .strict()
      .refine(
        (value) =>
          params.unpaid === undefined ||
          !isProceedings(params.facility) ||
          value.enteredOn !== undefined ||
          value.unpaid === params.unpaid,
        {
          path: ['enteredOn'],
          message:
            'Scrieți data la care organul fiscal s-a înscris la masa credală. Cât timp nu s-a înscris, TVA neachitată se preia integral.',
        },
      ) as z.ZodType<VatCarriedAnswer>;
  },
  prompt: (subject, params) =>
    `Decontul de TVA pentru ${subject.id}: ${carriedInstruction(params)} ${
      params.unpaid !== undefined || !asksConfirmation(params)
        ? 'Scrieți ce sumă se preia, în lei întregi (0 dacă nu se preia nimic), și motivul.'
        : 'Scrieți motivul.'
    }${
      asksConfirmation(params)
        ? ' Dacă acordul s-a confirmat sau planul s-a omologat, scrieți și data; altfel, lăsați-o necompletată.'
        : ''
    }${
      params.unpaid !== undefined && isProceedings(params.facility)
        ? ' Dacă organul fiscal s-a înscris la masa credală, scrieți și data.'
        : ''
    }`,
  evidence: () => [],
  happened: (answer) => [answer.enteredOn, answer.confirmedOn].filter((day) => day !== undefined),
});
/** What a person says a return carries, in whole lei, for each balance the question names. */
export interface VatCarriedAnswer {
  unpaid?: string | undefined;
  negative?: string | undefined;
  enteredOn?: string | undefined;
  confirmedOn?: string | undefined;
  reason: string;
}

/** Whole lei with the preposition Romanian asks for: 5 lei, 840 de lei. */
export const leiInWords = (lei: string | number) => {
  const last = Number(lei) % 100;
  return `${lei} ${Number(lei) >= 20 && (last === 0 || last >= 20) ? 'de ' : ''}lei`;
};

/** The sums a return left out of rd. 38 and rd. 41, as a sentence names them. */
export const leftOutSumsText = (sums: { unpaid?: string; negative?: string }) =>
  [
    ...(sums.unpaid ? [`cei ${leiInWords(sums.unpaid)} de TVA neachitată`] : []),
    ...(sums.negative ? [`cei ${leiInWords(sums.negative)} din suma negativă`] : []),
  ].join(' și ');

export const vatFiledCarried = define({
  id: 'vat.filedCarried',
  summary:
    "Whether a D300 filed outside the engine carried the sums of the previous return's balances that the one prepared here left out under a payment facility or insolvency (rd. 38, rd. 41), asked when the VAT in the books agrees with neither.",
  holds: 'once',
  subjects: ['vatPeriod'],
  params: z
    .object({
      /** The sums left out of rd. 38 and rd. 41, in whole lei. */
      unpaid: wholeLei.optional(),
      negative: wholeLei.optional(),
      /** What the filed return closed with, in whole lei: to pay, or to recover. */
      filed: z.object({ payable: wholeLei, negative: wholeLei }).strict(),
    })
    .strict(),
  answer: () => z.object({ carried: z.boolean() }).strict(),
  prompt: (subject, params) =>
    `Decontul depus pentru ${periodName(subject.id)} a preluat ${leftOutSumsText(params)} din decontul precedent? În decontul pregătit în xFactura, suma nu a fost preluată, iar soldul decontului depus (${
      params.filed.negative === '0'
        ? `TVA de plată ${params.filed.payable} lei`
        : `sumă negativă ${params.filed.negative} lei`
    }) nu se potrivește cu registrele nici cu ea, nici fără ea. Verificați rd. 38 și rd. 41 din decontul depus.`,
  evidence: () => [],
});

const money = z.string().regex(/^\d{1,15}\.\d{2}$/);
const inBani = (value: string) => BigInt(value.replace('.', ''));
export const vatLeftOutPaid = define({
  id: 'vat.leftOutPaid',
  summary:
    'How much of a payment of older VAT extinguished the part of the debt a D300 left out of rd. 38 under a payment facility or insolvency, and how much the part it carried: the order differs by facility (L207/2015 art. 165 (4)-(6^1)), and the books hold one debt.',
  holds: 'once',
  subjects: ['vatPeriod'],
  params: z
    .object({
      /** The payment: its entry, the debt it closed, its number, date and sum. */
      entryId: z.uuid(),
      openItem: z.uuid(),
      number: z.number().int(),
      date: day,
      paid: money,
      /** What was still owed when it was paid: left out of rd. 38, and carried on it. */
      leftOut: money,
      carried: money,
    })
    .strict(),
  answer: (params) =>
    z
      .object({
        ofLeftOut: money.refine(
          (value) => {
            const [bani, paid] = [inBani(value), inBani(params.paid)];
            return (
              bani <= paid &&
              bani <= inBani(params.leftOut) &&
              paid - bani <= inBani(params.carried)
            );
          },
          {
            message: `Cel mult ${params.leftOut} lei din suma nepreluată și cel mult ${params.carried} lei din cea preluată, în total ${params.paid} lei.`,
          },
        ),
      })
      .strict(),
  prompt: (subject, params) =>
    `Plata de ${params.paid} lei din ${roDay(params.date)} (nota nr. ${params.number}) a stins TVA datorată dinainte de ${periodName(subject.id)}. Din această datorie, decontul pentru ${periodName(subject.id)} a preluat o parte la rd. 38 (au rămas ${params.carried} lei) și a lăsat în afară restul (au rămas ${params.leftOut} lei). Câți lei din plată au stins partea nepreluată? Ordinea depinde de înlesnire (Codul de procedură fiscală, art. 165 alin. (4)–(6^1)): verificați fișa pe plătitor.`,
  evidence: () => [],
});
