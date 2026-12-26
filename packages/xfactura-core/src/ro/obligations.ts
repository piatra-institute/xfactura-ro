import { z } from 'zod';
import type { ParameterDefinition, ParameterVersion, RuleContext } from '../rules';
import { addDays, parseLocalDate as date, type LocalDate } from '../time';
import { d700Kinds } from './return-names';
import { workingDaysBetween } from './calendar';

/** The returns the engine prepares, by the deadline that applies to them. */
export const obligationKinds = [
  'D300',
  'D301',
  'D390',
  'D394',
  'D112',
  'D112.quarterly',
  'D100.micro',
  'D100.dividends',
  'D100.withholding',
  'D205',
  'D207',
  'D406',
  'D406.assets',
  'S1005',
  'S1003',
  'S1046',
  'D212',
  'D204',
  'D100.profit',
  'D101',
  'D700.micro_entry',
  'D700.micro_exit',
  'D700.micro_exit_january',
  'D700.vat_quarterly',
  'D700.vat_quarterly_turnover',
  'D700.vat_monthly',
  'D700.vat_monthly_turnover',
  'D398',
  // INS's Intrastat declaration (core ro/trade), filed with INS outside the engine.
  'Intrastat',
] as const;
export type ObligationKind = (typeof obligationKinds)[number];

/** Returns the company files outside the engine, through ANAF's portal (D700) or with INS (the
 * Intrastat declarations, by flow): the engine computes when they are due, and a person records
 * the filing (`obligation.filed`). */
export const externalReturns: readonly string[] = [
  ...d700Kinds,
  'Intrastat.arrivals',
  'Intrastat.dispatches',
];

const deadlineKinds = [
  /** A day of the month after the period's last month, or that month's last day when it is
   * shorter (D394's 30th is the 28th or 29th in February). */
  z
    .object({
      kind: z.literal('next_month_day'),
      day: z.number().int().min(1).max(31),
      /** Kept even on a non-working day (INS's Intrastat: „întotdeauna data de 15”). */
      fixed: z.literal(true).optional(),
      /** Another day of the next year for a period ending in December (OUG nr. 153/2020: the micro
       * tax of quarter IV by 25 June). */
      afterDecember: z
        .object({ month: z.number().int().min(1).max(12), day: z.number().int().min(1).max(31) })
        .strict()
        .optional(),
    })
    .strict(),
  /** The last calendar day of the month after the period; `fixed` when the text keeps it even
   * on a non-working day (the special VAT returns, art. 314 alin. (7^1), 315 alin. (6^1)). */
  z.object({ kind: z.literal('next_month_last_day'), fixed: z.literal(true).optional() }).strict(),
  /** The last day of February of the year after the period's. */
  z.object({ kind: z.literal('february_last_day') }).strict(),
  /** A number of days after the period's last day; the period may be a single day, the day an
   * event happened (D700 on leaving the micro regime). */
  z.object({ kind: z.literal('days_after'), days: z.number().int().min(1).max(366) }).strict(),
  /** A number of working days after the period's last day (D700 on the move to monthly VAT). */
  z
    .object({ kind: z.literal('working_days_after'), days: z.number().int().min(1).max(30) })
    .strict(),
  /** A day of the year after the period's (D212's 25 May), of a later year (`years`), or of the
   * period's own year (`years: 0`, for a period that is the day of an event). */
  z
    .object({
      kind: z.literal('next_year_date'),
      month: z.number().int().min(1).max(12),
      day: z.number().int().min(1).max(31),
      years: z.number().int().min(0).max(3).optional(),
    })
    .strict(),
] as const;
const singleDeadline = z.discriminatedUnion('kind', [...deadlineKinds]);
export const deadlineSchema = z.discriminatedUnion('kind', [
  ...deadlineKinds,
  /** Official texts that disagree on the deadline, each reading with the clauses that give it:
   * never settled by the engine. The earliest is the date to file by, shown with the conflict
   * until an expert contabil answers. */
  z
    .object({
      kind: z.literal('conflict'),
      readings: z
        .array(
          z
            .object({
              deadline: singleDeadline,
              clauses: z.array(z.string().min(1)).min(1),
              text: z.string().min(1),
            })
            .strict(),
        )
        .min(2),
    })
    .strict(),
]);
export type Deadline = z.infer<typeof deadlineSchema>;
type SingleDeadline = z.infer<typeof singleDeadline>;

export const deadlineShiftSchema = z
  .object({
    /** A deadline falling on a non-working day moves to the next working day. */
    nonWorking: z.literal('next_working_day'),
    /** A return or payment to ANAF due on 25 December is due on 21 December, or on the last
     * working day before it when 21 December is not one. */
    december25: z.literal('december_21_or_previous_working_day'),
  })
  .strict();
export type DeadlineShift = z.infer<typeof deadlineShiftSchema>;

export const obligationDefinitions: ParameterDefinition[] = [
  ...obligationKinds.map((kind): ParameterDefinition => ({
    key: `ro.deadline.${kind}`,
    axis: 'reporting_period_start',
    continuity: 'block',
    scope: [],
    value: deadlineSchema,
    description: `Termenul de depunere al declarației ${kind.replace('.', ' ')} față de perioada de raportare.`,
  })),
  {
    key: 'ro.deadline.shift',
    axis: 'reporting_period_start',
    continuity: 'block',
    scope: [],
    value: deadlineShiftSchema,
    description:
      'Mutarea termenelor care cad într-o zi nelucrătoare și a celor de la 25 decembrie.',
  },
];

const version = (
  key: string,
  value: ParameterVersion['value'],
  clauses: string[],
  from: string,
  to: string | null = null,
): ParameterVersion => ({
  id: `${key}/${from}`,
  key,
  scope: {},
  value,
  from: date(from),
  to: to === null ? null : date(to),
  reviewedThrough: date(to === null ? '2027-06-30' : '2026-12-31'),
  knowledgeDate: null,
  status: 'extracted',
  clauses,
});
const day25 = { kind: 'next_month_day', day: 25 };

/** The texts of a VAT period changed by last year's turnover, by the year it starts in: the form of
 * OPANAF nr. 2.420/2025 is in use from its publication, 29 October 2025. */
const turnoverPeriods: { from: string; to: string | null; code: string; form: string[] }[] = [
  {
    from: '2025-01-01',
    to: '2025-12-31',
    code: 'LJR/Cod-fiscal-2025:art.322(2)-(8)',
    form: [],
  },
  {
    from: '2026-01-01',
    to: null,
    code: 'ANAF/Cod-fiscal-consolidat:art.322(2)-(6)',
    form: ['ANAF/formulare-010-020-070-700:D700.rd.1.16-1.17'],
  },
];

/** The deadlines as the texts read on 26.12.2026 give them. */
export const obligationVersions: ParameterVersion[] = [
  version('ro.deadline.D300', day25, ['ANAF/Cod-fiscal-consolidat:art.323(1)'], '2016-01-01'),
  // The special return of a person not registered under art. 316: the 25th of the month after
  // the one in which the VAT becomes chargeable, only for the months it does.
  version(
    'ro.deadline.D301',
    day25,
    ['ANAF/Cod-fiscal-consolidat:art.324(1)-(2)', 'OPANAF592/2016:anexa2.pct.II'],
    '2026-01-01',
  ),
  version('ro.deadline.D390', day25, ['OPANAF591/2016:anexa4.pct.1.1'], '2016-01-01', '2020-01-31'),
  // The Code leaves the deadline to the order (art. 325 alin. (2)): OPANAF nr. 705/2020, from the
  // operations of February 2020 (art. 9).
  version(
    'ro.deadline.D390',
    day25,
    ['ANAF/Cod-fiscal-consolidat:art.325(2)', 'OPANAF705/2020:anexa4.pct.1.1'],
    '2020-02-01',
  ),
  // INS's Intrastat declaration: „întotdeauna data de 15 a lunii următoare celei de referință”
  // (www.intrastat.ro), read as not moved off a non-working day.
  version(
    'ro.deadline.Intrastat',
    { kind: 'next_month_day', day: 15, fixed: true },
    ['INS/Intrastat:termen', 'INS/Intrastat:norme.obligati'],
    '2025-01-01',
  ),
  // The 30th (art. 8 and the instructions, anexa nr. 2 pct. 2, both as rewritten in 2016 and
  // unchanged in the consolidation of 17.09.2025); the management procedure's 25th (anexa nr. 3
  // pct. 1) is the text of 2015, left unamended.
  version(
    'ro.deadline.D394',
    { kind: 'next_month_day', day: 30 },
    ['OPANAF2328/2016:art.I', 'OPANAF3769/2015-A:art.8', 'ANAF/AJFP-Ialomita-394-2026:termen'],
    '2016-07-01',
  ),
  version('ro.deadline.D112', day25, ['ANAF/Cod-fiscal-consolidat:art.147(1)'], '2016-01-01'),
  // A quarterly filer's D112 for each month of the quarter: the 25th of the month after the
  // quarter, counted from the quarter's last month (the calendar passes the quarter as period).
  version(
    'ro.deadline.D112.quarterly',
    day25,
    ['ANAF/Cod-fiscal-consolidat:art.147(4)-(10)'],
    '2026-01-01',
  ),
  // For the years 2021 to 2025, quarter IV by 25 June of the next year (OUG nr. 153/2020), for
  // every micro-enterprise, whether or not it earned the ordinance's reduction.
  version(
    'ro.deadline.D100.micro',
    day25,
    ['ANAF/Cod-fiscal-consolidat:art.56(1)-(2)'],
    '2016-01-01',
    '2020-12-31',
  ),
  version(
    'ro.deadline.D100.micro',
    { ...day25, afterDecember: { month: 6, day: 25 } },
    ['ANAF/Cod-fiscal-consolidat:art.56(1)-(2)', 'OUG153/2020:art.I(13)(b),art.VI'],
    '2021-01-01',
    '2025-12-31',
  ),
  version(
    'ro.deadline.D100.micro',
    day25,
    ['ANAF/Cod-fiscal-consolidat:art.56(1)-(2)'],
    '2026-01-01',
  ),
  version(
    'ro.deadline.D100.dividends',
    day25,
    ['ANAF/Cod-fiscal-consolidat:art.43(2)', 'ANAF/Cod-fiscal-consolidat:art.97(7)'],
    '2016-01-01',
  ),
  // The other taxes withheld at source (O1): rent paid to individuals (art. 84^1 alin. (6)),
  // interest (art. 97 alin. (2)), non-residents' income (art. 224 alin. (5)), each by the 25th of
  // the month after it was withheld. Read in the text in force in 2026. For the tax on interest of
  // civil-contract loans, paid when the interest is paid (art. 97 alin. (2)), the D100
  // instructions ask the return by that day too (`OPANAF1857/2023:art.I.pct.2(b)`), where ANAF's
  // D100 structure keeps the 25th: a question for the expert.
  version(
    'ro.deadline.D100.withholding',
    day25,
    [
      'ANAF/Cod-fiscal-consolidat:art.84^1(3)-(6)',
      'ANAF/Cod-fiscal-consolidat:art.97(2)',
      'ANAF/Cod-fiscal-consolidat:art.224(5)',
    ],
    '2026-01-01',
  ),
  version(
    'ro.deadline.D205',
    { kind: 'february_last_day' },
    ['ANAF/Cod-fiscal-consolidat:art.132(2)'],
    '2016-01-01',
  ),
  // The non-residents' beneficiaries: by the last day of February (art. 231 alin. (1)).
  version(
    'ro.deadline.D207',
    { kind: 'february_last_day' },
    ['ANAF/Cod-fiscal-consolidat:art.231(1)'],
    '2026-01-01',
  ),
  version(
    'ro.deadline.D406',
    { kind: 'next_month_last_day' },
    ['OPANAF1783/2021:anexa4.pct.1-4'],
    '2022-01-01',
  ),
  // The annual statements of a company (L31/1990), micro (S1005) or small (S1003), and the annual
  // assets file (D406 Active), due with them (OPANAF nr. 1.783/2021 anexa nr. 4 pct. 1 and 7): 31
  // May of the next year (Legea nr. 82/1991 art. 36 alin. (1) lit. a) as OUG nr. 138/2024
  // rewrote it, and the order of 2025). The 150 days of alin. (1^2) are for a financial year that
  // is not the calendar one, whose statements the closure does not list.
  ...(['S1005', 'S1003', 'D406.assets'] as const).flatMap((kind) => {
    const value = { kind: 'next_year_date', month: 5, day: 31 };
    const clauses = [
      ...(kind === 'D406.assets'
        ? ['OPANAF1783/2021:anexa4.pct.1,7-8', 'ANAF/D406_Clarificare_2022:precizari']
        : []),
      'OUG138/2024:art.X.pct.3-4',
    ];
    const key = `ro.deadline.${kind}`;
    return [
      version(
        key,
        value,
        [...clauses, 'OMF2036/2025:anexa1.pct.3.1(1)(a)'],
        '2025-01-01',
        '2025-12-31',
      ),
      version(key, value, clauses, '2026-01-01'),
    ];
  }),
  // The inactivity declaration: 60 days from the year's end, in the law and, for 2025, in the
  // order.
  version(
    'ro.deadline.S1046',
    { kind: 'days_after', days: 60 },
    ['L82/1991:art.36(2)', 'OMF2036/2025:anexa1.pct.3.3'],
    '2025-01-01',
    '2025-12-31',
  ),
  version(
    'ro.deadline.S1046',
    { kind: 'days_after', days: 60 },
    ['L82/1991:art.36(2)'],
    '2026-01-01',
  ),
  // Income of 2025 (OPANAF nr. 2.736/2025) and, as the Code reads now, of 2026.
  version(
    'ro.deadline.D212',
    { kind: 'next_year_date', month: 5, day: 25 },
    ['ANAF/Cod-fiscal-consolidat:art.122(3)', 'OPANAF2736/2025:instr.I.1'],
    '2025-01-01',
  ),
  // From the income of 2025, the last day of February in the Code and in the form's instructions
  // (OPANAF nr. 470/2021 pct. 3, as OPANAF nr. 138/2026 rewrote it). The methodological norms'
  // 15 March (title IV pct. 41 alin. (4)) is the text of an older Code, which a norm cannot
  // prevail over.
  version(
    'ro.deadline.D204',
    { kind: 'february_last_day' },
    [
      'ANAF/Cod-fiscal-consolidat:art.125(4)',
      'OPANAF470/2021:anexa2.pct.3.1',
      'OPANAF138/2026:art.I.pct.1,art.II',
    ],
    '2025-01-01',
  ),
  // A quarterly VAT payer's D700, with last year's turnover and the statement that it made no
  // intra-community acquisitions of goods: 25 January inclusive (art. 322 alin. (6)). Counted from
  // the previous year: 2024's by 25 January 2025, as the Code's form of 2025 reads.
  version(
    'ro.deadline.D700.vat_quarterly',
    { kind: 'next_year_date', month: 1, day: 25 },
    ['LJR/Cod-fiscal-2025:art.322(2)-(8)'],
    '2024-01-01',
    '2024-12-31',
  ),
  version(
    'ro.deadline.D700.vat_quarterly',
    { kind: 'next_year_date', month: 1, day: 25 },
    ['ANAF/Cod-fiscal-consolidat:art.322(2)-(6)'],
    '2025-01-01',
  ),
  // The move to monthly VAT after an intra-community acquisition of goods: 5 working days from the
  // end of the month its VAT became chargeable in (art. 322 alin. (8)).
  version(
    'ro.deadline.D700.vat_monthly',
    { kind: 'working_days_after', days: 5 },
    ['LJR/Cod-fiscal-2025:art.322(2)-(8)'],
    '2025-01-01',
    '2025-12-31',
  ),
  version(
    'ro.deadline.D700.vat_monthly',
    { kind: 'working_days_after', days: 5 },
    ['ANAF/Cod-fiscal-consolidat:art.322(2)-(6)'],
    '2026-01-01',
  ),
  // The VAT period changed by last year's turnover (art. 322 alin. (2)), rows 1.16 and 1.17 of the
  // form: within the procedure code's 15 days, counted from 1 January, the day the new period
  // starts (the texts name no other day: the expert's to confirm). Counted from that day.
  ...turnoverPeriods.map(({ from, to, code, form }) =>
    version(
      'ro.deadline.D700.vat_monthly_turnover',
      { kind: 'days_after', days: 15 },
      ['L207/2015:art.88(1)', code, ...form],
      from,
      to,
    ),
  ),
  // To the quarter, two texts: the form's 15 days, or alin. (6)'s 25 January for whoever files
  // quarterly returns. Both readings; the earlier to file by.
  ...turnoverPeriods.map(({ from, to, code, form }) =>
    version(
      'ro.deadline.D700.vat_quarterly_turnover',
      {
        kind: 'conflict',
        readings: [
          {
            deadline: { kind: 'days_after', days: 15 },
            clauses: ['L207/2015:art.88(1)', ...form],
            text: 'Codul de procedură fiscală, art. 88 alin. (1): schimbarea perioadei fiscale se declară în 15 zile, socotite de la 1 ianuarie, când începe noua perioadă; la acest termen trimit și instrucțiunile formularului 700 (rândul 1.17).',
          },
          {
            deadline: { kind: 'next_year_date', month: 1, day: 25, years: 0 },
            clauses: [code],
            text: 'Codul fiscal, art. 322 alin. (6): cine depune deconturi trimestriale depune declarația de mențiuni, cu cifra de afaceri din anul precedent, până la 25 ianuarie inclusiv.',
          },
        ],
      },
      ['L207/2015:art.88(1)', code, ...form],
      from,
      to,
    ),
  ),
  // The Union scheme's special VAT return (D398): the last calendar day of the month after the
  // quarter, even a non-working one (art. 315 alin. (6^1)).
  version(
    'ro.deadline.D398',
    { kind: 'next_month_last_day', fixed: true },
    ['ANAF/Cod-fiscal-consolidat:art.315(6)-(6^1)'],
    '2026-01-01',
  ),
  version(
    'ro.deadline.shift',
    { nonWorking: 'next_working_day', december25: 'december_21_or_previous_working_day' },
    ['L207/2015:art.75', 'L134/2010-A:art.181(2)', 'L207/2015:art.155(2)'],
    '2016-01-01',
  ),
];

const pad = (value: number) => String(value).padStart(2, '0');
const lastDayOf = (year: number, month: number) =>
  new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10) as LocalDate;
const isWorkingDay = (day: LocalDate) => workingDaysBetween(day, day).length === 1;

export type DueDate = {
  /** The deadline the texts give. */
  nominal: LocalDate;
  /** The last day to file, after moving a deadline off a non-working day or 25 December. */
  due: LocalDate;
  /** The parameter versions read: the deadline's and the shift's; their clauses cite the texts. */
  versions: string[];
  /** Texts that disagree: each reading's date with its clauses. `nominal` and `due` are then the
   * earliest reading's, for the expert contabil to confirm or correct. */
  conflict?: { nominal: LocalDate; due: LocalDate; clauses: string[]; text: string }[];
};

/** A single deadline's day for a period. */
function nominalOf(deadline: SingleDeadline, period: { start: LocalDate; end: LocalDate }) {
  const year = Number(period.end.slice(0, 4));
  const month = Number(period.end.slice(5, 7));
  const special =
    month === 12 && deadline.kind === 'next_month_day' ? deadline.afterDecember : undefined;
  if (special) return `${year + 1}-${pad(special.month)}-${pad(special.day)}` as LocalDate;
  const next = month === 12 ? { year: year + 1, month: 1 } : { year, month: month + 1 };
  return deadline.kind === 'next_month_day'
    ? ([
        lastDayOf(next.year, next.month),
        `${next.year}-${pad(next.month)}-${pad(deadline.day)}`,
      ].sort()[0]! as LocalDate)
    : deadline.kind === 'next_month_last_day'
      ? lastDayOf(next.year, next.month)
      : deadline.kind === 'february_last_day'
        ? lastDayOf(year + 1, 2)
        : deadline.kind === 'next_year_date'
          ? ([
              lastDayOf(year + (deadline.years ?? 1), deadline.month),
              `${year + (deadline.years ?? 1)}-${pad(deadline.month)}-${pad(deadline.day)}`,
            ].sort()[0]! as LocalDate)
          : deadline.kind === 'working_days_after'
            ? workingDayAfter(period.end, deadline.days)
            : addDays(period.end, deadline.days);
}

/** The nth working day after a day. */
function workingDayAfter(from: LocalDate, days: number) {
  let day = from;
  for (let left = days; left > 0;) {
    day = addDays(day, 1);
    if (isWorkingDay(day)) left--;
  }
  return day;
}

/** A deadline moved off a non-working day, or from 25 December to the 21st. */
function shifted(nominal: LocalDate, shift: DeadlineShift) {
  let due = nominal;
  if (nominal.endsWith('-12-25') && shift.december25 === 'december_21_or_previous_working_day') {
    due = `${nominal.slice(0, 4)}-12-21` as LocalDate;
    while (!isWorkingDay(due)) due = addDays(due, -1);
  } else while (!isWorkingDay(due)) due = addDays(due, 1);
  return due;
}

/**
 * The last day to file a return for a period (its first and last day: a month, a quarter, a
 * year, for dividends the month of payment, or the single day of an event). Throws RuleGapError where the deadline is not
 * sourced. The move off non-working days applies to every deadline, ANAF's "ultima zi
 * calendaristică" included, as the procedure code's general rule (art. 75) reads (the expert
 * reviews that reading), except a `fixed` one, whose own text keeps the day (D398). Where the texts disagree (`conflict`), every reading is returned and the
 * earliest is the one to file by: the engine does not settle it.
 */
export function obligationDue(
  kind: ObligationKind,
  period: { start: LocalDate; end: LocalDate },
  rules: RuleContext,
): DueDate {
  const deadline = rules.param<Deadline>(
    `ro.deadline.${kind}`,
    'reporting_period_start',
    period.start,
  );
  const shift = rules.param<DeadlineShift>(
    'ro.deadline.shift',
    'reporting_period_start',
    period.start,
  );
  const versions = [...rules.used.keys()].filter(
    (id) => id.startsWith(`ro.deadline.${kind}/`) || id.startsWith('ro.deadline.shift/'),
  );
  if (deadline.kind !== 'conflict') {
    const nominal = nominalOf(deadline, period);
    const fixed =
      (deadline.kind === 'next_month_last_day' || deadline.kind === 'next_month_day') &&
      deadline.fixed;
    return { nominal, due: fixed ? nominal : shifted(nominal, shift), versions };
  }
  const readings = deadline.readings
    .map((reading) => {
      const nominal = nominalOf(reading.deadline, period);
      return {
        nominal,
        due: shifted(nominal, shift),
        clauses: reading.clauses,
        text: reading.text,
      };
    })
    .sort((a, b) => a.due.localeCompare(b.due));
  return { nominal: readings[0]!.nominal, due: readings[0]!.due, versions, conflict: readings };
}
