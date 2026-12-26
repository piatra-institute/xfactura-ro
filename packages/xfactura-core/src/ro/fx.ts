import { z } from 'zod';
import type { FxRate, Issue, Loaded } from '../kernel';
import type { ParameterDefinition, ParameterVersion, RuleContext } from '../rules';
import { addDays, parseLocalDate as date, type LocalDate } from '../time';
import { workingDaysBetween } from './calendar';
import { booksSystemOf } from './entity';

const rateDate = z.enum(['on_or_before', 'before']);

/** Whose rate an adjustment of an operation in a currency (a credit note, Codul fiscal art. 287)
 * takes: its base operation's, the invoice it corrects (`base_operation`), or the rate of the
 * event's own date (`event`). */
export const adjustmentRates = ['base_operation', 'event'] as const;
export type AdjustmentRate = (typeof adjustmentRates)[number];

export const fxDefinitions: ParameterDefinition[] = [
  {
    key: 'ro.fx.rate_date.accounting',
    axis: 'accounting_transaction_date',
    continuity: 'attest_allowed',
    scope: ['books'],
    value: rateDate,
    description:
      'Cursul BNR pentru înregistrarea contabilă a unei operațiuni în valută, după sistemul contabil (`double`, `single`): cel publicat la data operațiunii sau ultimul anterior (`on_or_before`), ori strict cel anterior datei (`before`).',
  },
  {
    key: 'ro.fx.rate_date.closing',
    axis: 'accounting_transaction_date',
    continuity: 'attest_allowed',
    scope: [],
    value: rateDate,
    description:
      'Cursul BNR la care se evaluează la sfârșitul lunii creanțele, datoriile și disponibilitățile în valută: cel din ultima zi bancară a lunii (`on_or_before`).',
  },
  {
    key: 'ro.fx.rate_date.lease',
    axis: 'accounting_transaction_date',
    continuity: 'attest_allowed',
    scope: [],
    value: rateDate,
    description:
      'Cursul BNR la care se înregistrează datoria de leasing financiar în valută: cel de la data acordării finanțării, iar într-o zi nebancară cel din ultima zi bancară anterioară (`on_or_before`).',
  },
  {
    key: 'ro.fx.rate_date.vat',
    axis: 'vat_chargeability_date',
    continuity: 'attest_allowed',
    scope: [],
    value: rateDate,
    description:
      'Cursul BNR pentru baza de impozitare TVA a unei operațiuni în valută, valabil la data exigibilității: ultimul publicat înaintea acestei date (`before`) sau cel publicat chiar în acea zi, dacă există (`on_or_before`).',
  },
  {
    key: 'ro.fx.adjustment.vat',
    axis: 'vat_chargeability_date',
    continuity: 'attest_allowed',
    scope: [],
    value: z.enum(adjustmentRates),
    description:
      'Cursul la care se ajustează baza de impozitare și TVA a unei operațiuni în valută, la evenimentele de la art. 287 (o notă de credit): cursul operațiunii de bază, cu care i s-a determinat baza de impozitare (`base_operation`), sau cursul de la data evenimentului (`event`).',
  },
  {
    key: 'ro.fx.adjustment.books',
    axis: 'accounting_transaction_date',
    continuity: 'attest_allowed',
    scope: [],
    value: z.enum(adjustmentRates),
    description:
      'Cursul la care se înregistrează în contabilitate venitul sau cheltuiala pe care o reduce o notă de credit în valută: cursul de la data notei, a operațiunii (`event`), sau cursul facturii inițiale (`base_operation`). Creanța sau datoria se reduce la valoarea ei contabilă, iar diferența este diferență de curs.',
  },
];

// OMFP nr. 1.802/2014 defines the rate of the day an operation takes place as the one of the last
// banking day before it, the rate known when the operation is made (pct. 304 alin. (1); pct. 325
// alin. (2) lit. a) repeats it for the month's last day), and keeps the month's own last rate for
// the measurement of the balances (pct. 304 alin. (3), 325 alin. (1) and (2) lit. b)). Single-entry
// books take the rate of the last banking day before the operation too (OMFP nr. 170/2015 cap. III
// pct. 18), for receipts, payments and documents alike.
export const fxVersions: ParameterVersion[] = [
  // Withdrawn: it read pct. 319 without the definition pct. 304 alin. (1) gives. Entries posted
  // under it name it, so its id is never given another value.
  {
    id: 'ro.fx.rate_date.accounting/2024-01-01',
    key: 'ro.fx.rate_date.accounting',
    scope: { books: 'double' },
    value: 'on_or_before',
    from: date('2024-01-01'),
    to: null,
    reviewedThrough: date('2026-12-31'),
    knowledgeDate: null,
    status: 'extracted',
    clauses: ['OMFP1802/2014:pct.319'],
    withdrawn: true,
  },
  {
    id: 'ro.fx.rate_date.accounting/double/2024-01-01',
    key: 'ro.fx.rate_date.accounting',
    scope: { books: 'double' },
    value: 'before',
    from: date('2024-01-01'),
    to: null,
    reviewedThrough: date('2027-06-30'),
    knowledgeDate: null,
    status: 'extracted',
    clauses: ['OMFP1802/2014:pct.304(1)', 'OMFP1802/2014:pct.319', 'OMFP1802/2014:pct.325(2)(a)'],
  },
  {
    id: 'ro.fx.rate_date.closing/2024-01-01',
    key: 'ro.fx.rate_date.closing',
    scope: {},
    value: 'on_or_before',
    from: date('2024-01-01'),
    to: null,
    reviewedThrough: date('2027-06-30'),
    knowledgeDate: null,
    status: 'extracted',
    clauses: ['OMFP1802/2014:pct.304(3)', 'OMFP1802/2014:pct.325'],
  },
  {
    id: 'ro.fx.rate_date.lease/2024-01-01',
    key: 'ro.fx.rate_date.lease',
    scope: {},
    value: 'on_or_before',
    from: date('2024-01-01'),
    to: null,
    reviewedThrough: date('2027-06-30'),
    knowledgeDate: null,
    status: 'extracted',
    clauses: ['OMFP1802/2014:pct.321'],
  },
  {
    id: 'ro.fx.rate_date.accounting/single/2024-01-01',
    key: 'ro.fx.rate_date.accounting',
    scope: { books: 'single' },
    value: 'before',
    from: date('2024-01-01'),
    to: null,
    reviewedThrough: date('2027-06-30'),
    knowledgeDate: null,
    status: 'extracted',
    clauses: ['OMFP170/2015:cap.III.pct.18'],
  },
  // Withdrawn: it read art. 290 alin. (2) without the norms' definition below. Entries posted under
  // it name it, so its id is never given another value.
  {
    id: 'ro.fx.rate_date.vat/2024-01-01',
    key: 'ro.fx.rate_date.vat',
    scope: {},
    value: 'on_or_before',
    from: date('2024-01-01'),
    to: null,
    reviewedThrough: date('2026-12-31'),
    knowledgeDate: null,
    status: 'extracted',
    clauses: ['ANAF/Cod-fiscal-consolidat:art.290(2)'],
    withdrawn: true,
  },
  // A BNR rate bears the day it is published (nbrfxrates.xml: PublishingDate and the Cube's date),
  // each banking day at about 13:00. For VAT the norms define the last rate communicated as the one
  // of the day before, valid for the operations of the next (pct. 35 alin. (1)): so never the rate
  // published on the day the tax becomes chargeable. After a weekend or a holiday it is the last
  // banking day's.
  {
    id: 'ro.fx.rate_date.vat/before/2024-01-01',
    key: 'ro.fx.rate_date.vat',
    scope: {},
    value: 'before',
    from: date('2024-01-01'),
    to: null,
    reviewedThrough: date('2027-06-30'),
    knowledgeDate: null,
    status: 'extracted',
    clauses: [
      'ANAF/Cod-fiscal-consolidat:art.290(2)',
      'ANAF/Cod-fiscal-consolidat:norme.art.290.pct.35(1)',
    ],
  },
  // A credit note's VAT base and VAT keep the rate its invoice's base was converted at: the Code
  // says so (art. 282 alin. (9)), and the norms name that rate (pct. 25 alin. (2)); the event's
  // rate only when the base operation cannot be determined, which a credit note naming its
  // invoice never is. Read on 5 November 2026 in ANAF's consolidated text and the portal's form
  // of 25.10.2026.
  {
    id: 'ro.fx.adjustment.vat/2016-01-01',
    key: 'ro.fx.adjustment.vat',
    scope: {},
    value: 'base_operation',
    from: date('2016-01-01'),
    to: null,
    reviewedThrough: date('2027-06-30'),
    knowledgeDate: null,
    status: 'extracted',
    clauses: ['ANAF/Cod-fiscal-consolidat:art.282(9)'],
  },
  // The books: a transaction in a currency is recorded at the rate of the day it takes place
  // (OMFP nr. 1.802/2014 pct. 319), and the credit note is the document of an event of its own
  // date (pct. 314 alin. (2)–(3)); the receivable or payable it reduces leaves at its carrying
  // amount, the difference an exchange difference (pct. 322). That the reduction of revenue or
  // expense is that transaction, not a correction at the invoice's rate, is the expert's to
  // confirm (src/ro/reviews/specs/credit.ts).
  {
    id: 'ro.fx.adjustment.books/2016-01-01',
    key: 'ro.fx.adjustment.books',
    scope: {},
    value: 'event',
    from: date('2016-01-01'),
    to: null,
    reviewedThrough: date('2027-06-30'),
    knowledgeDate: null,
    status: 'extracted',
    clauses: ['OMFP1802/2014:pct.319', 'OMFP1802/2014:pct.322'],
  },
];

const isBankingDay = (day: LocalDate) => workingDaysBetween(day, day).length === 1;

/** The banking day whose rate is due: the last one up to `at`, or before it. BNR publishes on
 * every working day, none on weekends and public holidays. */
function rateDay(at: LocalDate, mode: 'on_or_before' | 'before'): LocalDate {
  let day = mode === 'before' ? addDays(at, -1) : at;
  while (!isBankingDay(day)) day = addDays(day, -1);
  return day;
}

const roDay = (day: LocalDate) => day.split('-').reverse().join('.');

/** What a rate is selected for: recording an operation, measuring the balances at a month's end,
 * recording a finance lease's debt, or a VAT base. */
export type RatePurpose = 'accounting' | 'closing' | 'lease' | 'vat';

/** The last rate known before a date, however old: only for measuring a limit an amount is clearly
 * under. An amount booked in a currency takes the rate `selectRate` gives. */
export const lastKnownRate = (loaded: Loaded, currency: string, at: LocalDate) =>
  (loaded.fxRates.get(currency) ?? []).find((rate) => rate.date < at);

/**
 * The reference rate the rules select for a currency at a date, or the issue preventing it. The
 * accounting rate depends on the books system, read from the profile: a treatment converting at
 * the accounting rate reads the profile.
 */
export function selectRate(
  loaded: Loaded,
  rules: RuleContext,
  currency: string,
  at: LocalDate,
  purpose: RatePurpose,
): FxRate | Issue {
  type Mode = z.infer<typeof rateDate>;
  const mode =
    purpose === 'vat'
      ? rules.param<Mode>('ro.fx.rate_date.vat', 'vat_chargeability_date', at)
      : purpose === 'accounting'
        ? rules.param<Mode>('ro.fx.rate_date.accounting', 'accounting_transaction_date', at, {
            books: booksSystemOf(loaded.profile, at),
          })
        : purpose === 'closing'
          ? rules.param<Mode>('ro.fx.rate_date.closing', 'accounting_transaction_date', at)
          : rules.param<Mode>('ro.fx.rate_date.lease', 'accounting_transaction_date', at);
  const rate = (loaded.fxRates.get(currency) ?? []).find((candidate) =>
    mode === 'on_or_before' ? candidate.date <= at : candidate.date < at,
  );
  // An older rate is never used in place of the one due: the day between was not imported.
  const due = rateDay(at, mode);
  if (!rate || rate.date < due) {
    const which =
      mode === 'before'
        ? `din ultima zi bancară dinaintea datei de ${roDay(at)} (${roDay(due)}, ${currency})`
        : due === at
          ? `din ${roDay(at)} (${currency})`
          : `din ultima zi bancară de până la ${roDay(at)} (${roDay(due)}, ${currency})`;
    return {
      code: 'FX_RATE',
      severity: 'block',
      message: `Lipsește cursul BNR ${which}. Importați cursurile BNR: fișierul lor anual aduce dintr-odată toate zilele lipsă din acel an.`,
    };
  }
  return rate;
}
