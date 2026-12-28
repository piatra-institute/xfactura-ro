import { z, type ZodType } from 'zod';
import type { DataClass, Issue, JsonValue } from '../kernel';
import { annualDisclosures, annualDocument, annualInformative } from '../ro/annual/questions';
import { provisionsReview, receivableCollectibility, untakenLeave } from '../ro/yearend/questions';
import { supplierItem } from '../ro/stock/questions';
import { etransportUit, goodsProof } from '../ro/trade/questions';
import { zGoods } from '../ro/retail/questions';
import { d300BalanceNames } from '../ro/declarations/d300';
import { vatCarried, vatFiledCarried, vatLeftOutPaid } from '../ro/declarations/questions';
import { d700Declares } from '../ro/return-names';
import { taxOpeningBalance, vatDecision } from '../ro/taxaccount/questions';
import { productionExcess } from '../ro/production/questions';
import {
  pitAsset,
  pitCar,
  pitHolder,
  pitOrigin,
  pitPayment,
  pitVehicle,
} from '../ro/pit/questions';
import { statedKinds } from '../ro/pit/stated';
import { isLocalDate } from '../time';

/*
 * Questions the engine asks people. An unknown fact the books depend on (whether a car is used
 * only for the business, which months a prepaid policy covers, the month's sick leave) is never
 * guessed: a treatment that needs one reports it as an issue carrying `details.question`, an
 * agent asks it (`questions.ask`), a person answers, and the agent revises the proposal citing
 * the answer as its basis. Each kind says what it asks, in Romanian for the person and in English
 * for agents, what a valid answer is, and how long an answer holds.
 */

/**
 * How long an answer holds, when the same question is asked again:
 * - `once`: for the same subject asked with the same parameters;
 * - `perPeriod`: for the same subject and period (`period` of the parameters);
 * - `untilChanged`: for the same subject whatever the parameters, until a later answer replaces it.
 */
export const answerLifetimes = ['once', 'perPeriod', 'untilChanged'] as const;
export type AnswerLifetime = (typeof answerLifetimes)[number];

/** What a question is about: a record kind and its id (`vehicle` `B123ABC`, `deferral` …). */
export const questionSubjectSchema = z
  .object({
    kind: z.string().regex(/^[a-z][A-Za-z]{0,39}$/),
    id: z.string().trim().min(1).max(200),
  })
  .strict();
export type QuestionSubject = z.infer<typeof questionSubjectSchema>;

export interface QuestionKind<Params = Record<string, unknown>, Answer = unknown> {
  id: string;
  /** One line of English for agents. */
  summary: string;
  holds: AnswerLifetime;
  /** The subject kinds it may be asked about. */
  subjects: readonly string[];
  /**
   * A subject id in its one spelling (a registration without spaces or dashes), so that every
   * path (a treatment's issue, `questions.ask`, the worklist) names one subject alike. Ids are
   * kept as given without it.
   */
  normalize?(id: string): string;
  params: ZodType<Params>;
  /**
   * Why a question with these parameters is no longer asked or answered, in Romanian, naming what
   * to ask instead; null when it is. Answers given to it before still read.
   */
  retired?(params: Params): string | null;
  /** A valid answer to it; a choice's depends on its options. */
  answer(params: Params): ZodType<Answer>;
  /** The question as the person reads it. */
  prompt(subject: QuestionSubject, params: Params): string;
  /** The files an answer cites (a vehicle log, medical certificates); they must be kept. */
  evidence(answer: Answer): string[];
  /** The days an answer gives of what has already happened: one still to come is refused. */
  happened?(answer: Answer): string[];
  /**
   * The data an answer holds beyond the books, which the answer's file and the files it cites
   * hold too: a month's benefits per employee (`payroll`, `personal`), its sick leave (`health`
   * as well). A caller who may not read them reads the question without its answer's value.
   */
  dataClasses?: readonly DataClass[];
  /** The same, for a kind whose answers differ by who the subject is about: read instead of
   * `dataClasses` where the subject is known (`answerClasses`). */
  classesOf?(subject: QuestionSubject): readonly DataClass[];
  /**
   * What an `untilChanged` answer is about beyond its subject: it holds only for a request about
   * the same, and another is a question of its own. Without it, for every request on the subject.
   */
  about?(params: Params): string;
  /** The period an answer holds for (`perPeriod`). */
  period?(params: Params): string;
  /**
   * The company facts an answer records, with the answer as their evidence: a kind with this
   * method is answered by an owner or a reviewer, and its facts are written in the same command.
   */
  facts?(params: Params, answer: Answer): RecordedFact[];
}

/** A dated company fact an answer records (`profile.record`'s input without the evidence). */
export interface RecordedFact {
  axis: string;
  value: string;
  effectiveFrom: string;
  supersedesId?: string;
}

const day = z.string().refine((value): boolean => isLocalDate(value), 'Dată invalidă.');
const month = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/);
const amount = z.string().regex(/^(0|[1-9]\d{0,15})(\.\d{1,2})?$/);
const text = (max: number) => z.string().trim().min(3).max(max);
const define = <Params, Answer>(kind: QuestionKind<Params, Answer>) => kind;

/**
 * The cases art. 298 does not limit whatever the vehicle's use: a vehicle over 3,500 kg or with
 * more than 9 seats, the driver's included (alin. (2)), and the uses of alin. (3) lit. b)–f),
 * where personal use counts as negligible (norme pct. 68 alin. (5)). Lit. a) (emergency,
 * security, courier) requires exclusive use, so it is answered as `business_only` with the log.
 */
export const vehicleExceptions = [
  /** Alin. (2): over 3,500 kg of maximum authorized mass, or more than 9 seats. */
  'over_3500kg_or_9_seats',
  /** Alin. (3) lit. b): used by a sales or purchasing agent (one vehicle per agent). */
  'sales_or_purchasing_agent',
  /** Lit. c): paid passenger transport, taxis included. */
  'paid_passenger_transport',
  /** Lit. d): essential to paid services, driving schools included. */
  'paid_services',
  /** Lit. e): rented out, or given in a finance or operating lease. */
  'rental_or_leasing',
  /** Lit. f): goods for resale. */
  'goods_for_resale',
] as const;

/** A registration in its one spelling: capitals, without spaces or dashes (`B-123-XFA` is
 * `B123XFA`). */
export const normalizePlate = (plate: string) => plate.toUpperCase().replace(/[\s-]+/g, '');

const vehicleUse = define({
  id: 'vehicle.use',
  summary:
    'Whether a road vehicle is used only for the business, which decides whether VAT on its purchase, lease, fuel and upkeep is deducted in full or 50% (Codul fiscal art. 298), and whether half of its costs is deductible for the income or profit tax (art. 68 alin. (7) lit. k), art. 25 alin. (3) lit. l)), for a company not registered for VAT too; exclusive use needs the vehicle log as evidence, and a vehicle over 3,500 kg or 9 seats or in an excepted use (sales agent, taxi, paid services, rental, resale) deducts in full with its proof.',
  holds: 'untilChanged',
  subjects: ['vehicle'],
  normalize: normalizePlate,
  params: z
    .object({
      /** The purchase that raised the question. */
      documentId: z.uuid().optional(),
      /** The date the use matters on. */
      date: day.optional(),
    })
    .strict(),
  answer: () =>
    z
      .object({
        use: z.enum(['business_only', 'mixed']),
        /** Since when the vehicle is used this way. */
        from: day,
        /** The vehicle log (foaia de parcurs) showing exclusive business use. */
        logEvidenceId: z.uuid().optional(),
        /** A vehicle art. 298 does not limit whatever its use. */
        exception: z.enum(vehicleExceptions).optional(),
        /** What shows the exception: the registration certificate, the agent's contract, the
         * rental or lease contract (norme pct. 68 alin. (7)). */
        exceptionEvidenceId: z.uuid().optional(),
      })
      .strict()
      .refine((value) => value.use !== 'business_only' || value.logEvidenceId !== undefined, {
        message:
          'Folosirea exclusiv în scopul activității economice se dovedește cu foaia de parcurs.',
        path: ['logEvidenceId'],
      })
      .refine(
        (value) => (value.exception === undefined) === (value.exceptionEvidenceId === undefined),
        {
          message:
            'O excepție de la art. 298 se dovedește cu un document (certificatul de înmatriculare, contractul), care se indică doar împreună cu ea.',
          path: ['exceptionEvidenceId'],
        },
      ),
  prompt: (subject, params) =>
    `Vehiculul ${subject.id} este folosit exclusiv în scopul activității economice${params.date ? ` la ${params.date}` : ''}? Dacă da, atașați foaia de parcurs (categoria vehiculului, scopul și locul deplasării, kilometrii parcurși, norma de consum); altfel TVA aferentă cumpărării, închirierii, leasingului și cheltuielilor cu vehiculul se deduce în proporție de 50% (Codul fiscal art. 298), iar jumătate din cheltuielile cu vehiculul nu se deduce la impozitul pe venit sau pe profit (art. 68 alin. (7) lit. k), art. 25 alin. (3) lit. l)). Limitarea nu se aplică vehiculelor de peste 3.500 kg sau cu mai mult de 9 scaune, nici celor folosite de agenți de vânzări sau de achiziții, pentru transport de persoane cu plată, pentru servicii cu plată, pentru închiriere sau leasing ori ca mărfuri: indicați excepția și documentul care o dovedește.`,
  evidence: (value) => [
    ...(value.logEvidenceId ? [value.logEvidenceId] : []),
    ...(value.exceptionEvidenceId ? [value.exceptionEvidenceId] : []),
  ],
});

/** A `vehicle.use` answer, as the kind reads it. */
export type VehicleUseAnswer = z.infer<ReturnType<typeof vehicleUse.answer>>;

const deferralSchedule = define({
  id: 'deferral.schedule',
  summary:
    'Which months a prepaid expense or a revenue billed in advance covers: its first month and how many months, to release it month by month.',
  holds: 'once',
  subjects: ['deferral', 'document', 'evidence'],
  params: z
    .object({
      account: z
        .string()
        .regex(/^\d{3,6}$/)
        .optional(),
      amount: amount.optional(),
      evidenceId: z.uuid().optional(),
      documentId: z.uuid().optional(),
      /** The day the amount was booked. */
      date: day.optional(),
    })
    .strict(),
  answer: () =>
    z
      .object({
        /** The first month covered. */
        from: month,
        months: z.number().int().min(1).max(120),
      })
      .strict(),
  prompt: (_subject, params) =>
    `Ce perioadă acoperă suma${params.amount ? ` de ${params.amount} lei` : ''}${params.account ? ` din contul ${params.account}` : ''}? Indicați prima lună și numărul de luni.`,
  evidence: () => [],
});

const absence = z
  .object({
    employeeId: z.uuid(),
    /** `schedule` is no absence: working days of the month on which the contract's schedule has no
     * work (three days a week), told as their number between two dates. */
    kind: z.enum(['medical', 'unpaid', 'other', 'schedule']),
    from: day,
    to: day,
    /** For `schedule`: how many working days between `from` and `to` the schedule leaves free, but
     * for those another absence of the answer covers. */
    days: z.number().int().min(1).max(23).optional(),
    /** The medical certificate's code of indemnity (cod indemnizație), for sick leave. */
    code: z
      .string()
      .regex(/^\d{2}$/)
      .optional(),
    /** The medical certificate (certificat de concediu medical). */
    certificateEvidenceId: z.uuid().optional(),
    /** For another absence: whether the contract was suspended on those days (child-raising leave,
     * Codul muncii art. 51 alin. (1); an unjustified absence only as the collective agreement, the
     * contract or the internal rules provide, alin. (2)). D112 asks for it. */
    suspended: z.boolean().optional(),
  })
  .strict()
  .refine((value) => value.from <= value.to, {
    message: 'Absența se încheie înainte să înceapă.',
    path: ['to'],
  })
  .refine((value) => value.kind !== 'medical' || value.certificateEvidenceId !== undefined, {
    message: 'Concediul medical se dovedește cu certificatul medical.',
    path: ['certificateEvidenceId'],
  })
  .refine((value) => value.kind === 'other' || value.suspended === undefined, {
    message:
      'Suspendarea contractului se precizează numai la altă absență: concediul medical și cel fără plată îl suspendă prin lege.',
    path: ['suspended'],
  })
  .refine((value) => (value.kind === 'schedule') === (value.days !== undefined), {
    message:
      'Numărul de zile se completează la zilele în afara programului de lucru, și numai la ele.',
    path: ['days'],
  });

const payrollAbsences = define({
  id: 'payroll.absences',
  summary:
    "A month's absences of the employees before its payroll is prepared: sick leave with each medical certificate as evidence, unpaid leave, any other absence with whether it suspended the contract, and how many working days the contract's schedule leaves free; none is an empty list.",
  holds: 'perPeriod',
  subjects: ['company', 'employee'],
  params: z.object({ month }).strict(),
  answer: (params) =>
    z
      .object({ absences: z.array(absence).max(500) })
      .strict()
      .superRefine(({ absences }, context) => {
        // The answer is about one month: a leave that began before it or goes on after it is
        // stated with its own dates, a medical certificate covers days of one month only.
        for (const [index, item] of absences.entries()) {
          const [first, last] = [item.from.slice(0, 7), item.to.slice(0, 7)];
          if (item.kind === 'schedule' && (first !== params.month || last !== params.month))
            context.addIssue({
              code: 'custom',
              message: `Zilele în afara programului de lucru se declară pentru fiecare lună: alegeți prima și ultima zi din luna ${params.month.split('-').reverse().join('.')}.`,
              path: ['absences', index, 'from'],
            });
          else if (item.kind === 'medical' && first !== last)
            context.addIssue({
              code: 'custom',
              message:
                'Un certificat de concediu medical acoperă zile dintr-o singură lună: treceți fiecare certificat separat, în luna lui.',
              path: ['absences', index, 'to'],
            });
          else if (first > params.month || last < params.month)
            context.addIssue({
              code: 'custom',
              message: `Absența nu are nicio zi în luna ${params.month.split('-').reverse().join('.')}.`,
              path: ['absences', index, 'from'],
            });
        }
      }),
  prompt: (subject, params) =>
    `Ce absențe au avut ${subject.kind === 'employee' ? 'salariatul' : 'salariații'} în luna ${params.month} (concedii medicale, cu certificatele, concedii fără plată și altele)? Dacă nu au fost, răspundeți cu o listă goală.`,
  evidence: (value) =>
    value.absences.flatMap((item) =>
      item.certificateEvidenceId ? [item.certificateEvidenceId] : [],
    ),
  // Who was on sick leave, with which code and certificate, is health data.
  dataClasses: ['health', 'payroll', 'personal'],
  period: (params) => params.month,
});

/** A benefit in kind an employee received in a month, with the document of its value. */
const benefitAnswer = z
  .object({
    employeeId: z.uuid(),
    kind: z.enum(['car', 'housing', 'gift', 'insurance', 'other']),
    description: text(300),
    /** The value as the document shows it (the vehicle's input value, the rent, the premium). */
    value: z.string().regex(/^(0|[1-9]\d*)(\.\d{1,2})?$/),
    evidenceId: z.uuid(),
  })
  .strict();

const payrollBenefits = define({
  id: 'payroll.benefits',
  summary:
    "A month's benefits in kind before its payroll is prepared (Codul fiscal art. 76 alin. (3)–(4^1)): a company car used privately, housing, gifts, insurance premiums, vouchers above the legal limit, each with the document its value comes from; none is an empty list.",
  holds: 'perPeriod',
  subjects: ['company', 'employee'],
  params: z.object({ month }).strict(),
  answer: () => z.object({ benefits: z.array(benefitAnswer).max(500) }).strict(),
  prompt: (subject, params) =>
    `Ce avantaje în natură a primit ${subject.kind === 'employee' ? 'salariatul' : 'fiecare salariat'} în luna ${params.month} (autoturismul firmei folosit în scop personal, locuință, cadouri, prime de asigurare, tichete peste limita legală)? Atașați documentul valorii fiecăruia; dacă nu au fost, răspundeți cu o listă goală.`,
  evidence: (value) => value.benefits.map((item) => item.evidenceId),
  dataClasses: ['payroll', 'personal'],
  period: (params) => params.month,
});

const evidenceMissing = define({
  id: 'evidence.missing',
  summary:
    'Asks a person for a missing supporting document (an invoice, a contract, a statement) as a kept file, or why there is none.',
  holds: 'once',
  subjects: ['document', 'movement', 'proposal', 'evidence', 'party', 'deferral', 'company'],
  params: z.object({ what: text(500) }).strict(),
  answer: () =>
    z.union([
      z.object({ evidenceId: z.uuid() }).strict(),
      z.object({ unavailable: z.literal(true), reason: text(1000) }).strict(),
    ]),
  prompt: (_subject, params) =>
    `Lipsește documentul justificativ: ${params.what}. Încărcați-l sau explicați de ce nu există.`,
  evidence: (value) => ('evidenceId' in value ? [value.evidenceId] : []),
});

const option = z
  .object({ value: z.string().trim().min(1).max(100), label: z.string().trim().min(1).max(200) })
  .strict();
const choice = define({
  id: 'choice',
  summary:
    'A question with fixed options, worded in Romanian by the agent, for a decision no other kind covers.',
  holds: 'once',
  subjects: ['document', 'movement', 'proposal', 'evidence', 'party', 'company', 'obligation'],
  params: z
    .object({
      question: text(500),
      options: z
        .array(option)
        .min(2)
        .max(20)
        .refine((items) => new Set(items.map((item) => item.value)).size === items.length, {
          message: 'Variantele trebuie să fie distincte.',
        }),
    })
    .strict(),
  answer: (params) =>
    z
      .object({
        value: z.string().refine((value) => params.options.some((item) => item.value === value), {
          message: 'Alegeți una dintre variante.',
        }),
      })
      .strict(),
  prompt: (_subject, params) =>
    `${params.question} (${params.options.map((item) => item.label).join(' / ')})`,
  evidence: () => [],
});

const profileFact = define({
  id: 'profile.fact',
  summary:
    "A dated company fact the books depend on (VAT status and period, income tax, employer, …); a reviewer's answer is recorded as the fact itself, with the answer as its evidence.",
  holds: 'untilChanged',
  subjects: ['profile'],
  params: z.object({ axis: z.string().min(1).max(60), from: day.optional() }).strict(),
  answer: () =>
    z
      .object({
        value: z.string().trim().min(1).max(100),
        effectiveFrom: day,
        /** The fact this one replaces, when it corrects one. */
        supersedesId: z.uuid().optional(),
      })
      .strict(),
  prompt: (subject, params) =>
    `Care este situația companiei pentru „${subject.id}"${params.from ? ` la ${params.from}` : ''}, și de la ce dată? Răspunsul se înregistrează ca fapt al companiei.`,
  evidence: () => [],
  facts: (params, answer) => [
    {
      axis: params.axis,
      value: answer.value,
      effectiveFrom: answer.effectiveFrom,
      ...(answer.supersedesId ? { supersedesId: answer.supersedesId } : {}),
    },
  ],
});

const year = z.number().int().min(2000).max(2100);
const fingerprint = z.string().regex(/^[a-f0-9]{64}$/);
const factValue = z.string().trim().min(1).max(100);

/**
 * A yearly determination the engine computed from the books and the answers (micro or profit
 * tax, the VAT period, the D112 period, the size category, the small-enterprise threshold, VAT on
 * collection), shown with its computation for a person to confirm or correct. Its parameters are
 * the engine's (`determinations.propose`), so the answer, kept as evidence, holds what was shown.
 */
const determinationConfirm = define({
  id: 'determination.confirm',
  summary:
    'A yearly determination the engine computed (micro or profit tax, VAT period, D112 period, size category, VAT thresholds), with its computation: a person confirms it or corrects it with the document that supports another value; the answer records the dated fact.',
  holds: 'once',
  subjects: ['profile'],
  params: z
    .object({
      axis: z.string().min(1).max(60),
      year,
      value: factValue,
      effectiveFrom: day,
      /** Changes within the year, each from its date (an exit from micro, from VAT on
       * collection, a threshold crossed). */
      changes: z
        .array(z.object({ value: factValue, effectiveFrom: day, reason: text(1000) }).strict())
        .max(8)
        .default([]),
      /** The computation, as the engine wrote it. */
      summary: z.string().trim().min(3).max(2000),
      lines: z.array(z.string().max(2000)).max(80),
      clauses: z.array(z.string().max(200)).max(40),
      /** What the person confirms: a hash of the determination and its inputs. */
      fingerprint,
    })
    .strict(),
  answer: () =>
    z.union([
      z.object({ confirm: z.literal(true) }).strict(),
      z
        .object({
          value: factValue,
          effectiveFrom: day,
          /** Why the computation does not hold (an option filed, a registration decision). */
          reason: text(1000),
          /** The document that supports the other value. */
          evidenceId: z.uuid(),
        })
        .strict(),
    ]),
  prompt: (_subject, params) =>
    `${params.summary} Confirmați ${params.axis} = „${params.value}” de la ${params.effectiveFrom}${params.changes.map((change) => `, „${change.value}” de la ${change.effectiveFrom} (${change.reason})`).join('')}, sau indicați altă valoare cu documentul care o susține.`,
  evidence: (answer) => ('evidenceId' in answer ? [answer.evidenceId] : []),
  facts: (params, answer) =>
    'confirm' in answer
      ? // One fact a day: a value changed on the day it starts (an exit from micro in the first
        // quarter, from 1 January) was never in force.
        [{ value: params.value, effectiveFrom: params.effectiveFrom }, ...params.changes]
          .filter(
            (item, index, all) =>
              !all.slice(index + 1).some((later) => later.effectiveFrom === item.effectiveFrom),
          )
          .map((item) => ({
            axis: params.axis,
            value: item.value,
            effectiveFrom: item.effectiveFrom,
          }))
      : [{ axis: params.axis, value: answer.value, effectiveFrom: answer.effectiveFrom }],
});

/** The figures of a year the books do not hold, as the filed returns and statements give them. */
export const yearFigureNames = [
  /** Turnover (70x net of 709, with 7411): the micro-enterprise limit (art. 54 alin. (1)). */
  'turnover',
  /** Net turnover (F20 rd. 01): the size criteria. */
  'netTurnover',
  /** Total revenues (class 7): the quarterly D112 (art. 147 alin. (7)). */
  'totalRevenue',
  /** Taxable, exempt with deduction and abroad with deduction: the VAT period (art. 322). */
  'vatTurnover',
  /** Supplies with the place in Romania: the small-enterprise threshold (art. 310). */
  'exemptionTurnover',
  /** Total assets at the year's end (balance sheet A–C). */
  'totalAssets',
  /** Average number of employees in the year. */
  'averageEmployees',
  /** Whether goods were acquired from other EU states (`yes` or `no`). */
  'euGoodsAcquisitions',
  /** Distance sales and TBE services to consumers in other EU states, without VAT: the
   * threshold of art. 278^1 (the D300's „Total an precedent”). */
  'distanceTurnover',
  /** Intra-Union acquisitions and supplies of goods, without VAT: the Intrastat thresholds
   * (INS) of the next year. */
  'intrastatArrivals',
  'intrastatDispatches',
  /** The day the year's cumulated VAT turnover passed the ceiling of VAT on collection: asked only
   * of a company in the system that passed it (art. 282 alin. (5)). */
  'cashVatCeilingDay',
] as const;
export type YearFigureName = (typeof yearFigureNames)[number];
const figureValue: Record<YearFigureName, z.ZodType<string>> = {
  turnover: amount,
  netTurnover: amount,
  totalRevenue: amount,
  vatTurnover: amount,
  exemptionTurnover: amount,
  totalAssets: amount,
  averageEmployees: z.string().regex(/^(0|[1-9]\d{0,5})(\.\d{1,2})?$/),
  euGoodsAcquisitions: z.enum(['yes', 'no']),
  distanceTurnover: amount,
  intrastatArrivals: amount,
  intrastatDispatches: amount,
  cashVatCeilingDay: day,
};

/** Each figure as the prompt names it, with what it takes in where a person could leave a part
 * out. */
export const yearFigureLabels: Record<YearFigureName, string> = {
  turnover: 'cifra de afaceri netă, cu subvențiile de exploatare din 7411',
  netTurnover: 'cifra de afaceri netă din F20 rd. 01, cu subvențiile de exploatare din 7411',
  totalRevenue: 'veniturile totale',
  vatTurnover: 'cifra de afaceri pentru perioada fiscală de TVA',
  exemptionTurnover: 'cifra de afaceri pentru plafonul de scutire de TVA',
  totalAssets: 'totalul activelor la sfârșitul anului',
  averageEmployees: 'numărul mediu de salariați',
  euGoodsAcquisitions: 'dacă s-au cumpărat bunuri din alte state membre UE',
  distanceTurnover:
    'vânzările la distanță și serviciile electronice către consumatori din alte state membre UE, fără TVA',
  intrastatArrivals: 'achizițiile de bunuri din alte state membre UE, fără TVA',
  intrastatDispatches: 'livrările de bunuri către alte state membre UE, fără TVA',
  cashVatCeilingDay: 'ziua în care cifra de afaceri cumulată a depășit plafonul TVA la încasare',
};

const yearFigures = define({
  id: 'year.figures',
  summary:
    'Figures of a year the engine does not keep the books of (turnover, revenues, VAT turnover, total assets, average employees, EU goods acquisitions), as the filed statements and returns give them, with those documents as evidence.',
  holds: 'once',
  subjects: ['year'],
  params: z
    .object({
      year,
      figures: z
        .array(z.enum(yearFigureNames))
        .min(1)
        .max(yearFigureNames.length)
        .refine((items) => new Set(items).size === items.length, {
          message: 'Fiecare cifră se cere o singură dată.',
        }),
    })
    .strict(),
  answer: (params) =>
    z
      .object({
        values: z
          .object(Object.fromEntries(params.figures.map((name) => [name, figureValue[name]])))
          .strict()
          .refine(
            (values) =>
              values.cashVatCeilingDay === undefined ||
              values.cashVatCeilingDay.startsWith(`${params.year}-`),
            { message: `Ziua depășirii plafonului trebuie să fie din ${params.year}.` },
          ),
        /** The filed statements, returns or registers the figures come from. */
        evidenceIds: z.array(z.uuid()).min(1).max(20),
      })
      .strict(),
  prompt: (_subject, params) =>
    `Registrele nu cuprind anul ${params.year}. Indicați din situațiile financiare și declarațiile depuse pentru ${params.year}: ${params.figures.map((name) => yearFigureLabels[name]).join('; ')}. Atașați documentele.`,
  evidence: (answer) => answer.evidenceIds,
});

const lei = amount;
/** The conditions of art. 47 only the owner knows, for a year; the books give the rest. */
export const microConditionsAnswer = z
  .object({
    /** Lit. d): the capital is held by the state or a local authority. */
    stateOwned: z.boolean(),
    /** Lit. e): in dissolution followed by liquidation. */
    dissolution: z.boolean(),
    /** Alin. (3): banking, insurance or capital markets, gambling, oil and gas, a guarantee fund
     * or a transparent entity. */
    excludedActivity: z.boolean(),
    /** Lit. h) and alin. (4): no shareholder holds more than 25%; or those who do hold no other
     * micro-enterprise; or they designated this one by 31 March; or they did not. */
    shareholders: z.enum(['no_holder_over_25', 'only_micro', 'designated', 'not_designated']),
    /** Lit. i): the annual statements due in the previous year were filed on time. */
    statementsOnTime: z.enum(['yes', 'no', 'not_required']),
    /** Art. 51 alin. (4) lit. b): an administration or mandate contract paid at least the
     * minimum wage. */
    mandate: z.boolean(),
    /** Art. 48 alin. (3): the day a company registered in the year was registered. */
    established: day.nullable(),
    /** Art. 52 alin. (2): the day the previous year's statements became late, if they did. */
    lateStatementsFrom: day.nullable(),
    /** Art. 52 alin. (4): the day the company started an activity art. 47 alin. (3) excludes
     * during the year, if it did. */
    excludedActivityFrom: day.nullable().optional(),
    /** Art. 52 alin. (7): the day a shareholder holding over 25% came to hold over 25% of other
     * micro-enterprises during the year and the shareholders chose this one to leave, if they
     * did. */
    shareholdersExitFrom: day.nullable().optional(),
    /** Art. 47 alin. (1^1): the linked enterprises, with their revenues. */
    linked: z
      .array(
        z
          .object({
            name: text(300),
            taxId: z.string().trim().min(2).max(20).optional(),
            /** The relation of art. 47 alin. (1^1): a) it holds, b) it is held, c) a common
             * holder, d) a shareholder's individual enterprise. */
            relation: z.enum(['a', 'b', 'c', 'd']),
            /** Turnover, or the yearly income norm of an individual enterprise on a norm. */
            basis: z.enum(['turnover', 'norma']),
            /** The previous year's turnover, or its norm. */
            previousYear: lei,
            /** The year's turnover through a quarter, or the year's norm. */
            currentYear: z
              .object({ throughQuarter: z.number().int().min(1).max(4), amount: lei })
              .strict()
              .optional(),
          })
          .strict(),
      )
      .max(50),
    /** The trade register's certificate, the shareholders' register, the designation. */
    evidenceIds: z.array(z.uuid()).min(1).max(20),
  })
  .strict();

export type MicroConditionsAnswer = z.infer<typeof microConditionsAnswer>;

const microConditions = define({
  id: 'micro.conditions',
  summary:
    "The micro-enterprise conditions only the owner knows for a year (state ownership, dissolution, excluded activities, shareholders' designation, statements filed on time, a mandate contract, linked enterprises and their revenues), with the trade register's certificate and the shareholders' register as evidence.",
  holds: 'perPeriod',
  subjects: ['year'],
  params: z.object({ year }).strict(),
  answer: () => microConditionsAnswer,
  prompt: (_subject, params) =>
    `Pentru impozitul pe veniturile microîntreprinderilor în ${params.year} (Codul fiscal art. 47–48 și 52): capitalul este deținut de stat sau de o unitate administrativ-teritorială? Societatea este în dizolvare? Desfășoară o activitate exclusă (bănci, asigurări, piața de capital, jocuri de noroc, petrol și gaze)? Asociații cu peste 25% dețin și alte microîntreprinderi și au stabilit-o pe aceasta? Situațiile financiare au fost depuse în termen? Are un contract de administrare sau mandat plătit cel puțin cu salariul minim? Ce întreprinderi legate are (peste 25%) și ce venituri au? A început în cursul anului o activitate exclusă, sau au stabilit asociații ieșirea ei din sistem pentru că dețin și alte microîntreprinderi (art. 52 alin. (4), (7)), și de la ce dată? Atașați certificatul constatator și registrul asociaților.`,
  evidence: (answer) => answer.evidenceIds,
  period: (params) => String(params.year),
});

/** An account of classes 6 or 7, analytic or synthetic, as the chart spells it. */
const accountCode = z.string().regex(/^[67]\d{1,3}(\.[A-Z0-9_-]{1,24})*$/);
/** The natures of `profit/accounts.ts`, repeated here so the questions stay free of the tax
 * module; a core test checks the two lists agree. */
export const profitNatures = [
  'protocol',
  'advertising',
  'social',
  'fine',
  'contract_penalty',
  'sponsorship',
  'vehicle',
  'deductible',
  'nondeductible',
  'dividend_ro',
  'nontaxable',
  'taxable',
] as const;
/** The clauses a person may give for a non-deductible expense or a non-taxable revenue: the
 * letters of art. 25 alin. (4) and art. 23 the bridge knows. */
export const profitClassificationClauses = [
  'art.25(4)(c)',
  'art.25(4)(d)',
  'art.25(4)(e)',
  'art.25(4)(f)',
  'art.25(4)(g)',
  'art.25(4)(h)',
  'art.25(4)(j)',
  'art.25(4)(k)',
  'art.23(c)',
  'art.23(d)',
  'art.23(g)',
  'art.23(o)',
  'art.23(s)',
] as const;

/**
 * What an expense or revenue account is for the profit tax, when its deductibility depends on
 * facts the books do not hold (protocol or advertising on 623, a fine or a contractual penalty
 * on 6581, a sponsorship or another donation on 6582, a vehicle's costs): the person who knows
 * says it once per account, and every computation reads the same answer until it changes.
 */
const profitAccount = define({
  id: 'profit.account',
  summary:
    "What an expense or revenue account is for the profit tax when the law treats it by facts the books do not hold (protocol or advertising, a fine or a contractual penalty, a sponsorship, a vehicle's costs, dividends from a Romanian company): the classification holds for every quarter until it changes; a sponsorship cites its contract and the beneficiary's entry in ANAF's register.",
  holds: 'untilChanged',
  subjects: ['account'],
  params: z.object({ account: accountCode }).strict(),
  answer: () =>
    z
      .object({
        nature: z.enum(profitNatures),
        /** The road vehicle whose costs the account holds (its registration). */
        vehicle: z.string().trim().min(4).max(16).optional(),
        /** For a non-deductible expense or a non-taxable revenue: the letter of the law. */
        clause: z.enum(profitClassificationClauses).optional(),
        /** Contracts, decisions, ANAF's register of beneficiaries. */
        evidenceIds: z.array(z.uuid()).max(20).default([]),
      })
      .strict()
      .refine((value) => (value.nature === 'vehicle') === (value.vehicle !== undefined), {
        message: 'Vehiculul se indică doar pentru cheltuielile cu vehicule, și acolo obligatoriu.',
        path: ['vehicle'],
      })
      .refine(
        (value) =>
          (value.nature === 'nondeductible' || value.nature === 'nontaxable') ===
          (value.clause !== undefined),
        {
          message:
            'O cheltuială nedeductibilă sau un venit neimpozabil se încadrează la o literă a legii (clause), și doar ele.',
          path: ['clause'],
        },
      )
      .refine((value) => value.nature !== 'sponsorship' || value.evidenceIds.length > 0, {
        message:
          'Sponsorizarea se scade din impozit doar cu contractul de sponsorizare și, pentru o entitate nonprofit, înscrierea ei în Registrul entităților pentru care se acordă deduceri fiscale.',
        path: ['evidenceIds'],
      }),
  prompt: (subject) =>
    `Ce reprezintă pentru impozitul pe profit cheltuielile sau veniturile din contul ${subject.id}? De exemplu: protocol sau reclamă (623), amenzi și penalități datorate autorităților sau penalități contractuale (6581), sponsorizare potrivit Legii nr. 32/1994 sau altă donație (6582), cheltuieli cu un vehicul (indicați numărul de înmatriculare), dividende de la o persoană juridică română (761). Răspunsul se aplică tuturor calculelor până îl schimbați.`,
  evidence: (value) => value.evidenceIds,
});
export type ProfitAccountAnswer = z.infer<ReturnType<typeof profitAccount.answer>>;

/** A tax loss as the returns filed before the engine's books declared it (D101 rd. 40^1). */
const lossVintage = z
  .object({
    year: year,
    /** The loss the year's return declared, in lei. */
    amount,
    /** What was still to recover at the start of the books, in lei. */
    remaining: amount,
  })
  .strict();

/**
 * The tax losses carried into the engine's first year from the returns filed before it (Codul
 * fiscal art. 31): each year's loss and what remained to recover, with the D101 returns as
 * evidence; or that there are none. A loss the engine's own annual computation declares is read
 * from the books, never asked.
 */
const profitLosses = define({
  id: 'profit.losses',
  summary:
    "The tax losses carried into the books' first year from the annual profit tax returns (D101) filed before it, each year's loss and what was left to recover, with those returns as evidence; or that there are none.",
  holds: 'untilChanged',
  subjects: ['company'],
  params: z.object({ asOf: day }).strict(),
  answer: () =>
    z
      .object({
        vintages: z
          .array(lossVintage)
          .max(10)
          .refine((items) => new Set(items.map((item) => item.year)).size === items.length, {
            message: 'Fiecare an se indică o singură dată.',
          }),
        /** The D101 returns of those years, or the statement that there were none. */
        evidenceIds: z.array(z.uuid()).min(1).max(20),
      })
      .strict(),
  prompt: (_subject, params) =>
    `Ce pierderi fiscale de recuperat avea compania la ${params.asOf}, din declarațiile 101 depuse pentru anii anteriori? Pentru fiecare an: pierderea declarată (rd. 40^1) și cât mai rămăsese de recuperat. Atașați declarațiile, sau precizați că nu există pierderi.`,
  evidence: (value) => value.evidenceIds,
});
export type ProfitLossesAnswer = z.infer<ReturnType<typeof profitLosses.answer>>;

/** What each D700 declares, as the question names it. */
const mentions: Readonly<Record<string, string>> = Object.fromEntries(
  Object.entries(d700Declares).map(([kind, declares]) => [kind, `de mențiuni D700 (${declares})`]),
);

/**
 * A return filed outside the engine: one it does not prepare (D700, the declaration of the fiscal
 * vector's changes; INS's Intrastat), or any other the calendar lists that the company filed
 * through ANAF's portal (a month whose format the engine does not write, a return filed before
 * its books moved here). The person records its registration number and the receipt, and the
 * calendar and the worklist show it filed.
 */
const filedReturn = {
  registrationNumber: z.string().trim().min(1).max(60),
  submittedOn: day,
  /** ANAF's receipt (recipisa) or the filed form. */
  evidenceId: z.uuid(),
};
/** What a VAT return filed outside carries to the next one: the balance it closed with, and
 * whether the books already hold every operation it declares. */
const filedVatReturn = z
  .object({
    ...filedReturn,
    /** The payable and the negative balance the return closed with, in lei: rd. 44 and 45 of the
     * 2026 form, rd. 45 and 46 of the 2025 one. */
    payable: z.number().int().min(0).max(999_999_999_999_999),
    negative: z.number().int().min(0).max(999_999_999_999_999),
    refundRequested: z.boolean(),
    /** True: an operation of the period booked from now on was left out of the return, and the
     * next one carries its VAT. False: the return's own operations are still being booked, and
     * each one says whether the return held it (`vat.filedContent`). */
    booksComplete: z.boolean(),
  })
  .strict()
  .refine((value) => value.payable === 0 || value.negative === 0, {
    message:
      'Decontul se încheie cu un singur sold: TVA de plată sau suma negativă, celălalt este zero.',
    path: ['negative'],
  })
  .refine((value) => !value.refundRequested || value.negative > 5000, {
    message: 'Rambursarea se poate cere doar pentru o sumă negativă mai mare de 5.000 lei.',
    path: ['refundRequested'],
  });
export type FiledVatReturn = z.infer<typeof filedVatReturn>;

const obligationFiled = define({
  id: 'obligation.filed',
  summary:
    "A return filed outside the engine (D700, Intrastat, or any return of the calendar the company filed through ANAF's portal): the registration number, the date and the receipt, which mark it filed on the calendar and take it off the worklist. For a D300 also the balance it closed with, VAT payable or a negative amount (rd. 44 and 45 of the 2026 form, rd. 45 and 46 of the 2025 one), whether the refund was asked and whether the books already hold all it declares: the next return starts from them.",
  holds: 'once',
  subjects: ['obligation'],
  params: z
    .object({
      // Any return of the calendar: ANAF's (D100, D112, D406, S1005, D710…), a D700 by what it
      // declares (`D700` alone is an answer from before they were told apart), the half-year
      // report (SF.halfyear) or INS's Intrastat declaration.
      kind: z
        .string()
        .refine(
          (kind) =>
            kind in d700Declares ||
            /^(D\d{3}|S\d{4}|SF\.halfyear|Intrastat\.(arrivals|dispatches))$/.test(kind),
          'Declarație necunoscută.',
        ),
      period: z.string().regex(/^\d{4}(-(0[1-9]|1[0-2]|Q[1-4]))?$/),
      /** The member of an IF whose D212 it is: the subject is then `D212/<year>/<partyId>`. */
      partyId: z.uuid().optional(),
    })
    .strict(),
  answer: (params) => (params.kind === 'D300' ? filedVatReturn : z.object(filedReturn).strict()),
  prompt: (_subject, params) => {
    const { payable, negative } = d300BalanceNames(params.period);
    return `Declarația ${mentions[params.kind] ?? params.kind}${params.partyId ? ' a membrului întreprinderii familiale' : ''} pentru ${params.period} se depune sau a fost depusă în afara aplicației (portalul ANAF, ori INS pentru Intrastat). Indicați numărul de înregistrare, data depunerii și atașați recipisa.${params.kind === 'D300' ? ` Scrieți și soldurile din decontul depus, ${payable} și ${negative}, dacă s-a cerut rambursarea și dacă toate operațiunile din el sunt deja înregistrate în xFactura: decontul următor pornește de aici.` : ''}`;
  },
  evidence: (value) => [value.evidenceId],
  happened: (value) => [value.submittedOn],
  retired: (params) =>
    params.kind === 'D700'
      ? `Un an poate cere mai multe declarații de mențiuni (D700), fiecare cu termenul ei. Numiți-o pe cea depusă: ${Object.entries(
          d700Declares,
        )
          .map(([kind, declares]) => `${kind} (${declares})`)
          .join(', ')}.`
      : null,
});
export type ObligationFiledAnswer = z.infer<ReturnType<typeof obligationFiled.answer>>;

/**
 * The period of a note that booked the micro-enterprise or the profit tax by hand, on an item of
 * its own: neither the note nor its item says which quarter's or year's tax it corrects, and a new
 * computation would book the same correction again.
 */
const taxCorrection = define({
  id: 'tax.correction',
  summary:
    "For the accountant: which quarter or year a person's own note on the micro-enterprise or the profit tax corrects (one of the periods computed, with the document behind it), or that it corrects none of them: the next computation and the D100 count it there. Until someone knows, the computation waits.",
  holds: 'untilChanged',
  subjects: ['entry'],
  params: z
    .object({
      tax: z.enum(['micro', 'profit']),
      /** The note as the journal shows it. */
      number: z.number().int().optional(),
      date: day.optional(),
      /** What it added to the tax, in lei; negative when it lowered it. */
      amount: z
        .string()
        .regex(/^-?(0|[1-9]\d{0,15})(\.\d{1,2})?$/)
        .optional(),
      /** The periods it may correct: those the books hold a computation of. */
      periods: z
        .array(z.string().regex(/^\d{4}(-Q[1-4])?$/))
        .min(1)
        .max(200)
        .optional(),
    })
    .strict(),
  // The micro tax is computed by quarter; the profit tax for quarters I to III and for the year.
  answer: (params) =>
    z.union([
      z
        .object({
          period: params.periods
            ? z.enum(params.periods)
            : z.string().regex(params.tax === 'micro' ? /^\d{4}-Q[1-4]$/ : /^\d{4}(-Q[1-3])?$/),
          evidenceId: z.uuid(),
        })
        .strict(),
      z.object({ none: z.literal(true), reason: z.string().trim().min(1).max(500) }).strict(),
      // Nobody knows yet: the computation and the D100 go on asking.
      z.object({ unknown: z.literal(true) }).strict(),
    ]),
  prompt: (_subject, params) =>
    `Pentru contabil: ce perioadă corectează nota contabilă${params.number ? ` nr. ${params.number}` : ''}${params.date ? ` din ${params.date}` : ''}, care a înregistrat ${params.amount ? `${params.amount} lei ` : ''}la ${params.tax === 'micro' ? 'impozitul pe veniturile microîntreprinderilor (698 = 4418)' : 'impozitul pe profit (691 = 4411)'}? Indicați ${params.periods ? `una dintre perioadele calculate (${params.periods.join(', ')})` : params.tax === 'micro' ? 'trimestrul (de exemplu 2026-Q1)' : 'trimestrul (de exemplu 2026-Q1) sau anul (2026)'} și documentul, ori explicați de ce nu corectează niciuna. Dacă nu știți, întrebați contabilul: până la răspuns, diferența nu se înregistrează.`,
  evidence: (value) => ('evidenceId' in value ? [value.evidenceId] : []),
});
export type TaxCorrectionAnswer = z.infer<ReturnType<typeof taxCorrection.answer>>;

/**
 * Which lines of an entry close classes 6 and 7 to 121, when the entry also books something else
 * and the lines read as the closing do not add up to what 121 moved.
 */
const closingLines = define({
  id: 'closing.lines',
  summary:
    "For the accountant: which lines of a person's own note close revenue and expenses to 121, when the same note books something else and the amounts do not agree. Until the note is split or someone answers, everything computed from the revenue and expenses waits.",
  holds: 'untilChanged',
  subjects: ['entry'],
  params: z
    .object({
      /** The note as the journal shows it. */
      number: z.number().int().optional(),
      date: day.optional(),
      /** Its lines on classes 6 and 7, by their number in the note. */
      lines: z
        .array(
          z
            .object({
              line: z.number().int().min(1),
              account: z.string().max(40),
              side: z.enum(['D', 'C']),
              /** In lei; negative in a red storno. */
              amount: z.string().regex(/^-?(0|[1-9]\d{0,15})(\.\d{1,2})?$/),
            })
            .strict(),
        )
        .min(1)
        .max(1000)
        .optional(),
    })
    .strict(),
  answer: (params) => {
    const offered = params.lines?.map((item) => item.line);
    const line = z
      .number()
      .int()
      .min(1)
      .refine((value) => !offered || offered.includes(value), 'Linia nu este în listă.');
    return z.union([
      z.object({ lines: z.array(line).min(1).max(1000) }).strict(),
      z.object({ none: z.literal(true), reason: z.string().trim().min(1).max(500) }).strict(),
      // Nobody knows yet: what reads the revenue and expenses goes on waiting.
      z.object({ unknown: z.literal(true) }).strict(),
    ]);
  },
  prompt: (_subject, params) =>
    `Pentru contabil: care linii din nota contabilă${params.number ? ` nr. ${params.number}` : ''}${params.date ? ` din ${params.date}` : ''} închid conturile de venituri și cheltuieli în 121?${params.lines ? ` Liniile din clasele 6 și 7: ${params.lines.map((item) => `${item.line}) ${item.side} ${item.account} ${item.amount} lei`).join('; ')}.` : ''} Indicați numerele liniilor de închidere, ori explicați de ce niciuna nu este închidere. Dacă o singură linie cuprinde și închiderea, și altă operațiune, stornați nota și înregistrați-le separat.`,
  evidence: () => [],
});
export type ClosingLinesAnswer = z.infer<ReturnType<typeof closingLines.answer>>;

/**
 * A VAT period's negative balance above 5,000 lei: refunded, on the D300's request (the
 * return is the refund request, Codul fiscal art. 303 alin. (7)), or carried forward to the next
 * period. The company's choice, a person's to make; the D300 is prepared with it.
 */
const vatRefund = define({
  id: 'vat.refund',
  summary:
    "Whether a VAT period's negative balance above 5,000 lei is claimed back on its D300 (a refund request, which ANAF settles, usually with a later inspection: Codul fiscal art. 303 alin. (7)) or carried forward to the next period.",
  holds: 'once',
  subjects: ['vatPeriod'],
  params: z
    .object({
      /** The negative balance the return shows (rd. 45 of the 2026 form), in lei. */
      balance: amount,
    })
    .strict(),
  answer: () => z.object({ choice: z.enum(['refund', 'carry_forward']) }).strict(),
  prompt: (subject, params) =>
    `Decontul de TVA pentru ${subject.id} are un sold negativ de ${params.balance} lei. Solicitați rambursarea lui prin decont (ANAF o soluționează, de regulă cu inspecție fiscală ulterioară) sau îl reportați în decontul perioadei următoare (Codul fiscal art. 303 alin. (7))?`,
  evidence: () => [],
});
export type VatRefundAnswer = z.infer<ReturnType<typeof vatRefund.answer>>;

/**
 * What a non-resident is paid for, and who receives it: a per-supplier determination, kept until a
 * later answer replaces it. A software licence is a royalty when the rights go beyond those needed
 * to use the program (Codul fiscal art. 7 pct. 36, norme art. 223 pct. 2); a service is taxed in
 * Romania only as management or consulting, performed in Romania or as a profession there (art.
 * 223 alin. (1) lit. i), k), l)). The contract is the evidence; the engine never infers it.
 */
const nonresidentPayee = define({
  id: 'nonresident.payee',
  summary:
    'What a non-resident supplier, lender or shareholder is paid for (dividends, interest, royalties as Codul fiscal art. 7 pct. 36 defines them, a software licence included when it grants more than the right to use the program, commissions, services taxable in Romania under art. 223 alin. (1) lit. i), k), l), or income not taxable in Romania) and whether the beneficiary is a company or an individual, with the contract as evidence: a per-supplier determination the withholding at payment reads.',
  holds: 'untilChanged',
  subjects: ['party'],
  params: z
    .object({
      /** The invoice or item that raised the question. */
      documentId: z.uuid().optional(),
    })
    .strict(),
  answer: () =>
    z
      .object({
        income: z.enum([
          'dividends',
          'interest',
          'royalties',
          'commissions',
          'services',
          'not_taxable',
        ]),
        beneficiary: z.enum(['company', 'individual']),
        /** The contract (licence, loan, service agreement) the determination reads. */
        contractEvidenceId: z.uuid(),
        /** Why: the contract's clause (the rights granted, where the service is performed). */
        reason: text(1000),
      })
      .strict(),
  prompt: (subject) =>
    `Ce plătește compania nerezidentului ${subject.id} și cine este beneficiarul (persoană juridică sau fizică)? Încadrați plata: dividende, dobânzi, redevențe (Codul fiscal art. 7 pct. 36: o licență de software este redevență când dă mai mult decât dreptul de a folosi programul, de exemplu dreptul de a-l reproduce, distribui sau modifica), comisioane, servicii impozabile în România (management sau consultanță, servicii prestate în România, profesii independente în România, art. 223 alin. (1) lit. i), k), l)) sau venit neimpozabil în România. Atașați contractul și indicați clauza.`,
  evidence: (value) => [value.contractEvidenceId],
});
export type NonresidentPayeeAnswer = z.infer<ReturnType<typeof nonresidentPayee.answer>>;

/**
 * A non-resident's certificate of tax residence, and the treaty rate it allows: presented at
 * payment, valid in the year presented and the first days of the next (Codul fiscal art. 230 alin.
 * (2)); the rate comes from the treaty's article, kept as evidence, never assumed.
 */
const nonresidentCertificate = define({
  id: 'nonresident.certificate',
  summary:
    "A non-resident's certificate of tax residence (original or legalized copy with an authorized translation, or the electronic original) presented at payment, the state and year it attests, and the rate the double tax treaty's article allows for the income, with the treaty's text as evidence (Codul fiscal art. 230 alin. (1)–(2)): without it the domestic rate applies.",
  holds: 'untilChanged',
  subjects: ['party'],
  params: z
    .object({
      income: z.enum(['dividends', 'interest', 'royalties', 'commissions', 'services']),
      /** The payment it is asked for. */
      date: day.optional(),
    })
    .strict(),
  answer: () =>
    z
      .object({
        certificateEvidenceId: z.uuid(),
        /** The state of residence it attests: ISO 3166-1 alpha-2. */
        state: z.string().regex(/^[A-Z]{2}$/),
        /** The year whose residence it attests. */
        year: z.number().int().min(2000).max(2100),
        /** When it was presented to the company. */
        presentedOn: day,
        /** The income the treaty's article and rate are for. */
        income: z.enum(['dividends', 'interest', 'royalties', 'commissions', 'services']),
        /** The treaty as published (Monitorul Oficial or the ratifying law). */
        treatyEvidenceId: z.uuid(),
        /** The treaty's article for the income, as it reads (`art. 12 alin. (2)`). */
        article: text(100),
        /** The rate the article allows, in percent. */
        rate: z.string().regex(/^(0|[1-9]\d?)(\.\d{1,2})?$/),
      })
      .strict(),
  prompt: (subject, params) =>
    `Nerezidentul ${subject.id} a prezentat certificatul de rezidență fiscală${params.date ? ` pentru plata din ${params.date}` : ''}? Atașați certificatul (original sau copie legalizată, cu traducere autorizată; cel electronic este original), indicați statul și anul atestat, data prezentării, apoi articolul convenției de evitare a dublei impuneri pentru ${params.income} și cota lui, cu textul convenției (Codul fiscal art. 230). Fără certificat se aplică cota din Codul fiscal.`,
  evidence: (value) => [value.certificateEvidenceId, value.treatyEvidenceId],
});
export type NonresidentCertificateAnswer = z.infer<
  ReturnType<typeof nonresidentCertificate.answer>
>;

/**
 * How a capital good is used for operations with the right of deduction, from a date (Codul
 * fiscal art. 305 alin. (4) lit. a) and c)): part of a building leased out exempt, a good moved to
 * an exempt or a non-business use, or back. The share decides each year's fifth (twentieth) of its
 * VAT the adjustment keeps (norme pct. 79 alin. (1), (15)), until a later answer replaces it.
 */
const capitalGoodUse = define({
  id: 'capitalGood.use',
  summary:
    'From when, and in what share (percent of its use), a capital good of the asset register is used for operations with the right of deduction (taxable, or exempt with deduction); the rest is exempt without deduction or outside the business. It decides the adjustment of its VAT for each year of its adjustment period (Codul fiscal art. 305).',
  holds: 'untilChanged',
  subjects: ['asset'],
  params: z
    .object({
      /** The date the use matters on (an event, a year's end). */
      date: day.optional(),
    })
    .strict(),
  answer: () =>
    z
      .object({
        /** The share of its use with the right of deduction, in percent with up to two
         * decimals: 100 all taxable, 0 all exempt or outside the business. */
        share: z.string().regex(/^(0|[1-9]\d?|100)(\.\d{1,2})?$/),
        from: day,
        /** What shows the use: a lease of the part used exempt, the option to tax notified, a
         * decision allocating the good. */
        evidenceId: z.uuid(),
      })
      .strict()
      .refine((value) => Number(value.share) <= 100, {
        message: 'Proporția este cel mult 100%.',
        path: ['share'],
      }),
  prompt: (subject, params) =>
    `În ce proporție este folosit bunul de capital ${subject.id}${params.date ? ` la ${params.date}` : ''} pentru operațiuni cu drept de deducere (taxabile, sau scutite cu drept de deducere), și de la ce dată? Restul este folosit pentru operațiuni scutite fără drept de deducere (de exemplu o închiriere scutită, art. 292 alin. (2) lit. e)) sau în afara activității economice. Atașați documentul care o arată (contractul de închiriere, notificarea opțiunii de taxare, decizia de alocare): ajustarea taxei deduse se calculează pe an, pentru o cincime sau o douăzecime din ea (Codul fiscal art. 305).`,
  evidence: (value) => [value.evidenceId],
});
export type CapitalGoodUseAnswer = z.infer<ReturnType<typeof capitalGoodUse.answer>>;

/**
 * Whether a farmer is in ANAF's register of farmers applying the special regime (Registrul
 * agricultorilor care aplică regimul special, Codul fiscal art. 315^1 alin. (5)), and from when:
 * the buyer deducts the flat-rate compensation only for a supply made while the farmer is in it
 * (norme pct. 87^1 alin. (15)). The register is public on ANAF's site; its extract is the proof.
 */
const farmerRegister = define({
  id: 'farmer.register',
  summary:
    "Whether, and from when, a supplier is in ANAF's register of farmers applying the special regime (art. 315^1 alin. (5)), shown by the register's extract: the buyer deducts the flat-rate compensation only for supplies made while the farmer is in it (norme pct. 87^1 alin. (15)).",
  holds: 'untilChanged',
  subjects: ['party'],
  params: z
    .object({
      /** The supply's date the answer matters on. */
      date: day.optional(),
      documentId: z.uuid().optional(),
    })
    .strict(),
  answer: () =>
    z
      .object({
        /** In the register, or not (struck off, never entered). */
        registered: z.boolean(),
        /** From when the farmer is in the register; for `registered: false`, the day the
         * extract was taken. */
        from: day,
        /** Until when, for a farmer struck off since (art. 315^1 alin. (14), (15)). */
        until: day.optional(),
        /** The register's extract, from ANAF's site, or the farmer's registration. */
        evidenceId: z.uuid(),
      })
      .strict()
      .refine((value) => value.until === undefined || value.until >= value.from, {
        message: 'Data radierii este după data înscrierii.',
        path: ['until'],
      }),
  prompt: (subject, params) =>
    `Este furnizorul ${subject.id} înscris în Registrul agricultorilor care aplică regimul special (art. 315^1 alin. (5) din Codul fiscal, publicat pe site-ul ANAF)${params.date ? ` la ${params.date}` : ''}, și de la ce dată? Atașați extrasul din registru: compensația în cotă forfetară se deduce numai dacă agricultorul era înscris la data livrării (norme pct. 87^1 alin. (15)).`,
  evidence: (value) => [value.evidenceId],
});
export type FarmerRegisterAnswer = z.infer<ReturnType<typeof farmerRegister.answer>>;

/**
 * When the goods or services of a sale's invoice were supplied, when the invoice does not say and
 * the books show earlier work for the customer (418): the VAT's tax point (Codul fiscal art. 281,
 * art. 282 alin. (1)), which `invoices.recognize` reads from the cited answer.
 */
const supplyDate = define({
  id: 'supply.date',
  summary:
    "When the goods or services of a sale's invoice were supplied, when the invoice does not say: the date its VAT is chargeable on (Codul fiscal art. 281, art. 282 alin. (1)).",
  holds: 'once',
  subjects: ['document'],
  params: z.object({ number: text(100).optional(), issueDate: day.optional() }).strict(),
  answer: () => z.object({ suppliedOn: day }).strict(),
  prompt: (_subject, params) =>
    `La ce dată au fost livrate bunurile sau prestate serviciile din factura${params.number ? ` ${params.number}` : ''}${params.issueDate ? ` din ${params.issueDate}` : ''}? Pentru lucrări și alte servicii cu decontări succesive, indicați data situației de lucrări sau a raportului ori, dacă așa prevede contractul, data acceptării; pentru chirii, utilități și alte livrări sau prestări continue, data de plată din contract sau, în lipsa ei, data facturii (Codul fiscal art. 281 alin. (7) și (8)).`,
  evidence: () => [],
});
export type SupplyDateAnswer = z.infer<ReturnType<typeof supplyDate.answer>>;

/** The first day of a day's quarter, moved by a number of quarters. */
const quarterFrom = (date: string, quarters = 0) =>
  new Date(
    Date.UTC(
      Number(date.slice(0, 4)),
      (Math.ceil(Number(date.slice(5, 7)) / 3) - 1 + quarters) * 3,
      1,
    ),
  )
    .toISOString()
    .slice(0, 10);

/**
 * The day the micro-enterprise regime was left, when the books do not give it (the linked
 * enterprises' revenue is known by quarter; an exit recorded without its computation): the D700's
 * 15 days count from it.
 */
const microExitDay = define({
  id: 'micro.exitDay',
  summary:
    'The day the company left the micro-enterprise regime (Codul fiscal art. 52), when the books do not give it: its D700 is due 15 days after it (art. 55 alin. (1); procedure code art. 88 alin. (1)).',
  holds: 'once',
  subjects: ['year'],
  params: z
    .object({
      year,
      /** The day the profit tax runs from: the start of the exit's quarter. */
      from: day,
    })
    .strict(),
  // In the quarter it runs from, or in the one before (an employee not replaced in 30 days).
  answer: (params) =>
    z
      .object({
        date: day.refine(
          (value) => value >= quarterFrom(params.from, -1) && value < quarterFrom(params.from, 1),
          'Data ieșirii este din trimestrul de la care se datorează impozitul pe profit sau din cel dinainte.',
        ),
        evidenceId: z.uuid(),
      })
      .strict(),
  prompt: (_subject, params) =>
    `La ce dată a ieșit firma din sistemul de impunere pe veniturile microîntreprinderilor, pentru impozitul pe profit datorat de la ${params.from}? De exemplu, ziua în care cifra de afaceri, cumulată cu a întreprinderilor legate, a depășit plafonul (Codul fiscal, art. 52). Declarația de mențiuni (D700) se depune în 15 zile de la această dată. Atașați documentul din care rezultă.`,
  evidence: (answer) => [answer.evidenceId],
});
/**
 * Whether the D300 filed outside the engine for a period held an operation, while the books do not
 * hold all that return declared: held, its VAT stays in the period; left out, the first return not
 * filed declares it. The operation is what a proposal is about, whichever entry books it.
 */
const vatFiledContent = define({
  id: 'vat.filedContent',
  summary:
    "Whether the VAT return a person filed outside the engine for a period declared an operation: held, its VAT stays in that period; left out, it goes on the regularisation rows of the first return not filed. Asked of each operation while the return's filing says the books do not hold all it declares.",
  holds: 'perPeriod',
  subjects: ['operation'],
  params: z
    .object({
      period: z.string().regex(/^\d{4}-(0[1-9]|1[0-2]|Q[1-4])$/),
      /** The operation as its entry describes it. */
      operation: text(300).optional(),
    })
    .strict(),
  answer: () => z.object({ held: z.boolean() }).strict(),
  prompt: (_subject, params) =>
    `Decontul de TVA pentru ${params.period}, depus în afara xFactura, cuprinde operațiunea${params.operation ? ` „${params.operation}”` : ''}? Verificați în jurnalele de vânzări și cumpărări din care s-a întocmit decontul. Dacă o cuprinde, TVA rămâne în ${params.period}; dacă a fost omisă, TVA intră în primul decont nedepus.`,
  evidence: () => [],
  period: (params) => params.period,
});
export type VatFiledContentAnswer = z.infer<ReturnType<typeof vatFiledContent.answer>>;

/** Every kind of question, by id. */
export const questionKinds = {
  'vehicle.use': vehicleUse,
  'deferral.schedule': deferralSchedule,
  'payroll.absences': payrollAbsences,
  'payroll.benefits': payrollBenefits,
  'evidence.missing': evidenceMissing,
  choice,
  'profile.fact': profileFact,
  'determination.confirm': determinationConfirm,
  'year.figures': yearFigures,
  'micro.conditions': microConditions,
  'micro.exitDay': microExitDay,
  'profit.account': profitAccount,
  'profit.losses': profitLosses,
  'obligation.filed': obligationFiled,
  'tax.correction': taxCorrection,
  'closing.lines': closingLines,
  'vat.refund': vatRefund,
  'vat.carried': vatCarried,
  'vat.filedCarried': vatFiledCarried,
  'vat.leftOutPaid': vatLeftOutPaid,
  'vat.decision': vatDecision,
  'supply.date': supplyDate,
  'vat.filedContent': vatFiledContent,
  'capitalGood.use': capitalGoodUse,
  'farmer.register': farmerRegister,
  'nonresident.payee': nonresidentPayee,
  'nonresident.certificate': nonresidentCertificate,
  'annual.informative': annualInformative,
  'annual.disclosures': annualDisclosures,
  'annual.document': annualDocument,
  'receivable.collectibility': receivableCollectibility,
  'leave.untaken': untakenLeave,
  'provisions.review': provisionsReview,
  'stock.item': supplierItem,
  'goods.proof': goodsProof,
  'etransport.uit': etransportUit,
  'retail.goods': zGoods,
  'production.excess': productionExcess,
  'pit.vehicle': pitVehicle,
  'pit.payment': pitPayment,
  'pit.asset': pitAsset,
  'pit.car': pitCar,
  'pit.origin': pitOrigin,
  'pit.holder': pitHolder,
  ...statedKinds,
  'tax.opening': taxOpeningBalance,
} as const;
export type QuestionKindId = keyof typeof questionKinds;
export const questionKindIds = Object.keys(questionKinds) as [QuestionKindId, ...QuestionKindId[]];

/** The data classes of an answer to a question of this kind about this subject. */
export const answerClasses = (kind: string, subject: QuestionSubject): readonly DataClass[] => {
  const known = questionKind(kind);
  return known?.classesOf?.(subject) ?? known?.dataClasses ?? [];
};

/** A kind erased to what the engine handles generically. */
export function questionKind(id: string): QuestionKind | undefined {
  return (questionKinds as Record<string, QuestionKind<unknown, unknown>>)[id] as
    QuestionKind | undefined;
}

/** A subject as the kind spells it (`normalize`); unchanged for a kind without one, or an
 * unknown kind. */
export function normalizeSubject(kindId: string, subject: QuestionSubject): QuestionSubject {
  const normalize = questionKind(kindId)?.normalize;
  return normalize ? { kind: subject.kind, id: normalize(subject.id) } : subject;
}

/** What a treatment needs asked: a kind, its subject and parameters. */
export interface QuestionRequest {
  kind: QuestionKindId;
  subject: QuestionSubject;
  params: { [key: string]: JsonValue };
}

export const questionRequestSchema = z
  .object({
    kind: z.enum(questionKindIds),
    subject: questionSubjectSchema,
    params: z.record(z.string(), z.unknown()).default({}),
  })
  .strict();

/**
 * An issue reporting a fact the treatment cannot know: the engine lists it as a question to ask
 * (`question.needed` in the worklist), and the proposal is revised once a person answered.
 */
export function questionIssue(
  code: string,
  message: string,
  question: QuestionRequest,
  severity: Issue['severity'] = 'block',
  path?: string,
): Issue {
  return {
    code,
    severity,
    message,
    ...(path === undefined ? {} : { path }),
    details: {
      question: {
        kind: question.kind,
        subject: normalizeSubject(question.kind, question.subject),
        params: question.params,
      },
    },
  };
}

/** The question an issue carries, if it follows the convention and names a known kind; its
 * subject as the kind spells it. */
export function questionOf(issue: Pick<Issue, 'details'>): QuestionRequest | null {
  const details = issue.details;
  if (typeof details !== 'object' || details === null || Array.isArray(details)) return null;
  const parsed = questionRequestSchema.safeParse(details.question);
  if (!parsed.success) return null;
  const request = parsed.data as QuestionRequest;
  return { ...request, subject: normalizeSubject(request.kind, request.subject) };
}
