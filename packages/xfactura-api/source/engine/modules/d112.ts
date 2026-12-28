import { and, asc, eq, gte, inArray, like, lte, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Party } from 'xfactura-core/einvoice';
import { hashOf } from 'xfactura-core/hash';
import type { JsonValue, ReadSetEntry } from 'xfactura-core/kernel';
import {
  checkD112,
  d112Namespace,
  d112Structure,
  writeD112,
  type D112,
  type D112HealthFund,
  type D112Insured,
  type D112PrescriptionPlace,
  type D112SickCertificate,
  type D112SickPercent,
} from 'xfactura-core/ro/declarations/d112';
import { counties } from 'xfactura-core/ro/geo';
import {
  d112Filing,
  monthSuspension,
  quarterMonths,
  type MinimumExemption,
  type MonthSuspension,
} from 'xfactura-core/ro/payroll';
import { roCount, roDate } from 'xfactura-core/ro/texts';
import { RuleGapError, type RuleContext } from 'xfactura-core/rules';
import { addDays, monthStart, type LocalDate, type Month } from 'xfactura-core/time';
import type { Transaction } from '../db/database';
import { PartyIdentities } from '../db/identity';
import {
  approvals,
  artifactEvents,
  artifacts,
  companies,
  employees,
  employmentTerms,
  entries,
  payrollLines,
  payrollRunEvents,
  payrollRuns,
  proposals,
  proposalVersions,
  questionAnswers,
  questions,
} from '../db/schema';
import { statedAbsences } from '../kernel/payroll-stated';
import { healthClasses } from '../kernel/personal';
import { loadState } from '../kernel/state';
import type { PayrollWorkItem } from '../kernel/work';
import { idLabel, periodLabel } from '../kernel/work-names';
import { sellerDetails } from './d300';
import { returnFormats, type ReturnFormats } from 'xfactura-core/ro/declarations/formats';
import { verifiedFormat, type DeclarationKind, type DeclarationProblem } from './declarations';
import {
  filedD112s,
  instructionsFrom,
  openSick,
  orderCited,
  postedRun,
  postedRuns,
  Sealer,
  type StoredBenefit,
  type StoredSick,
} from './payroll';

export const d112Options = z
  .object({
    declarant: z
      .object({
        lastName: z.string().trim().min(1).max(75),
        firstName: z.string().trim().min(1).max(75),
        role: z.string().trim().min(1).max(50),
      })
      .strict(),
    caen: z.string().regex(/^\d{4}$/),
    phone: z.string().trim().min(1).max(15).optional(),
    email: z.string().trim().min(1).max(200).optional(),
    /** A rectifying declaration (d_rec 1, OPANAF nr. 605/2026 anexa nr. 6 cap. II pct. 2): the
     * month's D112 was filed, through the engine or outside it. Required for a month corrected
     * after posting, and refused false when the engine recorded the filing. */
    rectifying: z.boolean().optional(),
  })
  .strict();

type Step = { code: string; amount: string };
type PayLineInput = {
  baseSalary: string;
  dailyHours: number;
  mainJob: boolean;
  workingDays: number;
  activeDays: number;
  items: { kind: string; amount: string }[];
  dependents: number;
  unionDues: string;
  minimumExemption: MinimumExemption | null;
  mandate?: boolean;
  sick?: StoredSick[];
  benefits?: StoredBenefit[];
};

/** How D112 declares the days of a contract's month: `suspended`, those of absences declared so,
 * and `employerDays`, the sick days the employer pays for declared as worked. */
type DeclaredDays = MonthSuspension & {
  employerDays: number;
  /** The month's instructions are not among the sources: the days whose hours could not be
   * confirmed, the employer's sick days, and those of leave or of nobody's telling. */
  unconfirmed?: { sick: boolean; leave: boolean };
};

/** The answers a person had before them when they acknowledged, on the approval of the run's
 * recognition, that its days are those of the contracts (`RUN_DAYS`). */
async function acknowledgedDays(
  tx: Transaction,
  companyId: string,
  month: string,
  runId: string,
): Promise<ReadonlySet<string>> {
  const rows = await tx
    .select({
      input: proposalVersions.input,
      readSet: proposalVersions.readSet,
      acknowledged: approvals.acknowledgements,
    })
    .from(entries)
    .innerJoin(
      proposals,
      and(eq(proposals.companyId, entries.companyId), eq(proposals.id, entries.proposalId)),
    )
    .innerJoin(
      proposalVersions,
      and(
        eq(proposalVersions.companyId, entries.companyId),
        eq(proposalVersions.proposalId, entries.proposalId),
        eq(proposalVersions.version, entries.version),
      ),
    )
    .innerJoin(
      approvals,
      and(eq(approvals.companyId, entries.companyId), eq(approvals.id, entries.approvalId)),
    )
    .where(and(eq(entries.companyId, companyId), like(proposals.subjectKey, `payroll:${month}:%`)));
  return new Set(
    rows
      .filter(
        (row) =>
          (JSON.parse(row.input) as { runId: string }).runId === runId &&
          (JSON.parse(row.acknowledged) as string[]).includes('RUN_DAYS'),
      )
      .flatMap((row) => JSON.parse(row.readSet) as ReadSetEntry[])
      .flatMap((item) => (item.kind === 'answer' ? [item.version] : [])),
  );
}

/** The month's days as D112 declares them for each contract of a run (`monthSuspension`), with the
 * answers they are read from where they change what it declares. */
async function suspensionsOf(
  tx: Transaction,
  sealer: Sealer,
  companyId: string,
  month: string,
  runId: string,
  absences: ReturnType<typeof statedAbsences>,
) {
  const rows = await tx
    .select({ line: payrollLines, terms: employmentTerms })
    .from(payrollLines)
    .innerJoin(
      employmentTerms,
      and(
        eq(employmentTerms.companyId, payrollLines.companyId),
        eq(employmentTerms.contractId, payrollLines.contractId),
        eq(employmentTerms.seq, payrollLines.termsSeq),
      ),
    )
    .where(and(eq(payrollLines.companyId, companyId), eq(payrollLines.runId, runId)))
    .orderBy(asc(payrollLines.contractId));
  const absencesOf = await absences(month);
  const acknowledged = await acknowledgedDays(tx, companyId, month, runId);
  const away = new Map<string, DeclaredDays>();
  const answers = new Map<string, ReadSetEntry>();
  for (const { line, terms } of rows) {
    if (terms.kind === 'mandate') continue;
    const pay = JSON.parse(line.input) as PayLineInput;
    const sick = openSick(sealer, companyId, pay.sick) ?? [];
    const sickDays = sick.reduce((days, stored) => days + stored.days, 0);
    const read = (ahead: boolean) => {
      const { stated, own, answers: from } = absencesOf(line.employeeId, ahead);
      const suspension = monthSuspension({
        month: month as Month,
        contract: {
          startDate: terms.startDate as LocalDate,
          endDate: terms.endDate as LocalDate | null,
        },
        workingDays: pay.workingDays,
        activeDays: pay.activeDays,
        sickDays,
        unscheduled: own?.unscheduled ?? 0,
        stated,
      });
      // Days left beside the absences answered, which a person confirmed as the contract's: its
      // schedule leaves them free.
      if (own && acknowledged.has(own.answerId)) {
        // The leave was counted before these days were known to be free: it may span some.
        if (suspension.unexplained && suspension.suspended) suspension.unsure = true;
        suspension.unscheduled += suspension.unexplained;
        suspension.unexplained = 0;
      }
      return { suspension, from };
    };
    // The next month's answer tells that a leave begun in this one covers a whole month; it is an
    // input only of the return it changes.
    const until = read(false);
    const ahead = read(true);
    const { suspension, from } =
      hashOf(ahead.suspension) === hashOf(until.suspension) ? until : ahead;
    const paidDays = sick.reduce((days, stored) => days + stored.employerDays, 0);
    if (month >= instructionsFrom)
      away.set(line.contractId, { ...suspension, employerDays: paidDays });
    else {
      // The days worked and those of the certificates, all suspended, as the return reads without
      // the month's instructions; but ANAF's validator takes no insured person without hours, nor
      // pay without hours worked.
      const exempt = pay.items
        .filter((item) => item.kind === 'sick_fund_exempt')
        .reduce((sum, item) => sum + BigInt(item.amount), 0n);
      const insured = pay.minimumExemption !== 'pensioner';
      const hourless = insured && !pay.activeDays && !sickDays;
      const paidIdle = insured && !pay.activeDays && line.cash > exempt;
      const { suspended, undecided, unexplained } = suspension;
      const leave = suspended + undecided + unexplained > 0;
      away.set(line.contractId, {
        ...suspension,
        ...(hourless || suspension.contradicted
          ? {}
          : { suspended: 0, undecided: 0, unexplained: 0 }),
        employerDays: paidIdle ? paidDays : 0,
        ...(paidDays || leave ? { unconfirmed: { sick: paidDays > 0, leave } } : {}),
      });
    }
    if (Object.values(suspension).some(Boolean) || from !== until.from)
      for (const answer of from) answers.set(answer.id, answer);
  }
  return {
    away,
    answers: [...answers.values()].sort((a, b) => (a.id < b.id ? -1 : 1)),
  };
}

/** What the absences and the sick leave make a D112 declare, contract by contract: the days
 * suspended, those the employer pays for, declared as worked, and the dates the person left the
 * insured and came back. Contracts with none of them are left out. */
const declaredAway = ({ away }: Pick<Awaited<ReturnType<typeof suspensionsOf>>, 'away'>) =>
  [...away].flatMap(([contractId, { suspended, employerDays: paid, from, until }]) =>
    suspended || paid || from || until
      ? [{ contractId, suspended, paid, from: from ?? null, until: until ?? null }]
      : [],
  );

/** Those facts as the return's summary keeps them: keyed, for they tell of someone's absence to
 * whoever reads the summary. */
const awayHash = (
  identities: PartyIdentities,
  companyId: string,
  month: string,
  away: ReturnType<typeof declaredAway>,
) => identities.ofWithheld(companyId, `D112:${month}`, hashOf(away));

async function inputsOf(tx: Transaction, sealer: Sealer, companyId: string, month: string) {
  const runId = await postedRun(tx, companyId, month);
  const { loaded, readSet } = await loadState(tx, companyId, {
    payrollRuns: runId ? [runId] : [],
  });
  const seller = await sellerDetails(tx, companyId);
  const { away, answers } = runId
    ? await suspensionsOf(
        tx,
        sealer,
        companyId,
        month,
        runId,
        statedAbsences(tx, companyId, sealer),
      )
    : { away: new Map<string, DeclaredDays>(), answers: [] };
  const inputs: ReadSetEntry[] = [
    ...readSet,
    // The sick days the employer pays for are declared as worked: a return prepared when they
    // were declared suspended is prepared again.
    ...([...away.values()].some((item) => item.employerDays)
      ? [{ kind: 'payrollRun' as const, id: `${runId!}:employerSickDays`, version: 'worked' }]
      : []),
    ...answers,
    ...(seller ? [{ kind: 'party' as const, id: seller.partyId, version: seller.hash }] : []),
  ];
  return {
    run: runId ? loaded.payrollRuns.get(runId) : undefined,
    runId,
    seller,
    away,
    inputs,
  };
}

/** Whether the last of these was recorded after the D112 a person recorded as filed outside: an
 * answer about the month's absences, or one of those its days are read from. */
async function statedSince(
  tx: Transaction,
  companyId: string,
  month: string,
  answers: readonly ReadSetEntry[],
  recordedAt: string,
) {
  const [last] = await tx
    .select({ at: sql<string | null>`max(${questionAnswers.createdAt})` })
    .from(questionAnswers)
    .innerJoin(
      questions,
      and(
        eq(questions.companyId, questionAnswers.companyId),
        eq(questions.id, questionAnswers.questionId),
      ),
    )
    .where(
      and(
        eq(questionAnswers.companyId, companyId),
        eq(questions.kind, 'payroll.absences'),
        or(
          sql`json_extract(${questions.params}, '$.month') = ${month}`,
          inArray(
            questionAnswers.id,
            answers.map((answer) => answer.version),
          ),
        ),
      ),
    );
  return !!last?.at && last.at > recordedAt;
}

/**
 * The worklist's filed D112s that declare the month's run in force but would now declare its days
 * otherwise (`payroll.due`, `D112:<month>`): a leave stated later turned out to cover a whole
 * month, so the month it began in gives the date the person left the insured; or the return was
 * filed when the sick days the employer pays for were declared suspended. It waits until a D112
 * that declares them is filed, one prepared only declaring nothing to ANAF. After one recorded as
 * filed outside, whose content nobody told, it waits only for what was stated since. A month whose
 * run was corrected since is `Payroll.work`'s; one before July 2026 is not compared, the
 * instructions for its hours not being among the sources. That somebody was away is health data:
 * the item is only for who may read it.
 */
export async function d112Work(
  tx: Transaction,
  companyId: string,
  secret: string,
): Promise<PayrollWorkItem[]> {
  const sealer = new Sealer(secret);
  const identities = new PartyIdentities(secret);
  const absences = statedAbsences(tx, companyId, sealer);
  const items: PayrollWorkItem[] = [];
  for (const [month, filed] of await filedD112s(tx, companyId)) {
    if (month < instructionsFrom) continue;
    const run = (await postedRuns(tx, companyId, month)).at(-1);
    if (!run || !filed.declares(run)) continue;
    const { runId } = run;
    const now = await suspensionsOf(tx, sealer, companyId, month, runId, absences);
    const away = declaredAway(now);
    // A return prepared before its summary kept them declared none of these days as now.
    if (
      filed.outsideAt
        ? !(await statedSince(tx, companyId, month, now.answers, filed.outsideAt))
        : filed.away === null
          ? !away.length
          : filed.away === awayHash(identities, companyId, month, away)
    )
      continue;
    // Answers the run contradicts say nothing of the return: the month is corrected first.
    if ([...now.away.values()].some((item) => item.contradicted)) continue;
    items.push({
      subject: { kind: 'declaration', id: `D112:${month}` },
      severity: 'warn',
      period: month,
      message: filed.outsideAt
        ? `Absențele lunii ${month} au fost declarate din nou după ce ați înregistrat D112 depusă în afara xFactura, al cărei conținut nu este cunoscut aici. Verificați dacă orele lucrate și suspendate și datele intrării și ieșirii din categoria de asigurat sunt cele din registre; dacă nu sunt, depuneți D112 rectificativă pentru lună${orderCited(month, 'anexa nr. 6 cap. II pct. 2')}. Dacă sunt, înregistrați din nou depunerea.`
        : `D112 depusă pentru ${month} diferă de cea care ar rezulta acum din registre: orele lucrate și suspendate sau data intrării ori a ieșirii din categoria de asigurat ale unui salariat. Verificați-o și depuneți D112 rectificativă pentru lună${orderCited(month, 'anexa nr. 6 cap. II pct. 2')}.`,
      details: { month, runId },
      labels: { month: periodLabel('Lună'), runId: idLabel('Stat de plată', 'payrollRun') },
      next: [
        {
          operation: 'declarations.prepare',
          by: 'agent',
          inputHint: { kind: 'D112', period: month, options: { rectifying: true } },
        },
      ],
      visibleTo: healthClasses,
    });
  }
  return items;
}

/**
 * When the month's D112 is due, by the year's own `payroll.period` fact (art. 147 alin. (1),
 * (4)–(5)) and the quarter's sick leave and contracts ended (alin. (11)); null when the year's
 * period is not recorded. The XML is the same either way: a quarterly filer files one return per
 * month (alin. (5); OPANAF nr. 605/2026 anexa nr. 6 cap. I).
 */
export async function d112FilingOf(tx: Transaction, companyId: string, month: string) {
  const year = month.slice(0, 4);
  const { loaded } = await loadState(tx, companyId, { profile: true });
  let period: 'monthly' | 'quarterly' | null = null;
  for (const fact of loaded.profile)
    if (
      fact.axis === 'payroll.period' &&
      fact.effectiveFrom >= `${year}-01-01` &&
      fact.effectiveFrom <= `${month}-31`
    )
      period = fact.value as 'monthly' | 'quarterly';
  if (!period) return null;
  const months = quarterMonths(month);
  const sick = await tx
    .selectDistinct({ month: payrollRuns.month })
    .from(payrollLines)
    .innerJoin(
      payrollRuns,
      and(
        eq(payrollRuns.companyId, payrollLines.companyId),
        eq(payrollRuns.id, payrollLines.runId),
      ),
    )
    .where(
      and(
        eq(payrollLines.companyId, companyId),
        gte(payrollRuns.month, months[0]!),
        lte(payrollRuns.month, months[2]!),
        sql`${payrollLines.input} LIKE '%"sick":%'`,
        sql`not exists (select 1 from ${payrollRunEvents} e where e.company_id = ${payrollRuns.companyId}
          and e.run_id = ${payrollRuns.id} and e.state = 'superseded')`,
      ),
    );
  const ends = (
    await tx
      .select({ end: employmentTerms.endDate })
      .from(employmentTerms)
      .where(eq(employmentTerms.companyId, companyId))
  ).flatMap((row) =>
    row.end && months.includes(row.end.slice(0, 7)) ? [row.end.slice(0, 7)] : [],
  );
  const filing = d112Filing(month, period, [...sick.map((row) => row.month), ...ends]);
  return { period, ...filing };
}

/** The month's minimum wage and its relief from the rule register, whole lei, for the structure's
 * check; the rule gap's message when either is not sourced. */
function structureParameters(rules: RuleContext, month: string) {
  const at = monthStart(month as Month);
  try {
    const wage = rules.param<string>('ro.payroll.minimum_wage', 'payroll_month_start', at);
    const relief = rules.param<{ amount: string }>(
      'ro.payroll.minimum_wage_relief',
      'payroll_month_start',
      at,
    );
    return { parameters: { minimumWage: Number(wage), relief: Number(relief.amount) } };
  } catch (error) {
    if (!(error instanceof RuleGapError)) throw error;
    return { gap: error.message };
  }
}

/**
 * The monthly declaration of social contributions, wage tax and the insured (D112) from the
 * month's posted payroll run: each employee's contract, days, bases, contributions, deductions
 * and tax as the run computed them, their CNP opened from its seal for the declaration only. The
 * medical certificates the run paid are declared as they were paid, their diagnosis code opened
 * from its seal the same way; sick pay entered by hand, without certificates, is refused. The
 * month's minimum wage and relief are the register's (4050 and 300 lei in January–June 2026,
 * 4325 and 200 lei from July), which must be those of ANAF's structure for the month.
 */
export function d112Declaration(
  secret: string,
  rulesOf: (tx: Transaction, companyId: string) => Promise<RuleContext>,
  formats: ReturnFormats = returnFormats,
): DeclarationKind {
  const sealer = new Sealer(secret);
  const identities = new PartyIdentities(secret);
  return {
    kind: 'D112',
    description:
      'Declarația privind obligațiile de plată a contribuțiilor sociale, impozitului pe venit și evidența nominală a persoanelor asigurate (D112)',
    tax: null,
    period: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/),
    // The namespace and the structure: the months of 2026 share the namespace, not the layout.
    format: (month) =>
      verifiedFormat(formats, 'D112', month, () => {
        const period = { year: Number(month.slice(0, 4)), month: Number(month.slice(5, 7)) };
        return `D112 ${d112Namespace(period)} (${d112Structure(period)})`;
      }),
    options: d112Options,
    inputs: async (tx, companyId, month) => (await inputsOf(tx, sealer, companyId, month)).inputs,
    async prepare(tx, companyId, month, raw) {
      const options = d112Options.parse(raw);
      const problems: DeclarationProblem[] = [];
      const notices: DeclarationProblem[] = [];
      const {
        run,
        runId,
        seller,
        away: declared,
        inputs,
      } = await inputsOf(tx, sealer, companyId, month);
      if (!run || !runId)
        problems.push({
          code: 'D112_RUN',
          message: `Statul de plată pentru ${month} nu este înregistrat în contabilitate.`,
        });
      if (!seller)
        problems.push({
          code: 'SELLER_DETAILS',
          message: 'Înregistrați datele de identificare ale companiei.',
        });
      const structure = structureParameters(await rulesOf(tx, companyId), month);
      if ('gap' in structure) problems.push({ code: 'RULE_GAP', message: structure.gap! });
      if (problems.length || !run || !seller || !structure.parameters)
        return { xml: '', inputs, problems, summary: null };

      /** Whole lei; `health` when what it names is a certificate or a work accident. */
      const whole = (bani: bigint, what: string, health = false) => {
        if (bani % 100n !== 0n)
          problems.push({
            code: 'D112_BANI',
            message: `${what} are subdiviziuni de leu; D112 se completează în lei întregi.`,
            ...(health ? { health: true as const } : {}),
          });
        return Number(bani / 100n);
      };
      /** A certificate as the run paid it: the episode's first day for a continuation, the
       * base and the amounts in whole lei, the diagnosis opened from its seal. */
      const certificateOf = (
        stored: StoredSick,
        place: D112PrescriptionPlace,
        diagnosis: string,
        what: string,
      ): D112SickCertificate => ({
        series: stored.series,
        number: stored.number,
        ...(stored.continues
          ? {
              continues: {
                ...stored.continues,
                initialFrom:
                  stored.episode.from ?? addDays(stored.to as LocalDate, 1 - stored.episode.days),
              },
            }
          : {}),
        ...(stored.recalculated
          ? {
              recalculated: {
                employer: whole(
                  BigInt(stored.recalculated.employer),
                  `${what}: diferența recalculată a angajatorului`,
                  true,
                ),
                fund: whole(
                  BigInt(stored.recalculated.fund),
                  `${what}: diferența recalculată din FNUASS`,
                  true,
                ),
              },
            }
          : {}),
        ...(stored.nationalProgramme ? { nationalProgramme: true } : {}),
        issued: stored.issued,
        from: stored.from,
        to: stored.to,
        code: stored.code,
        place,
        diagnosis: sealer.open(companyId, diagnosis),
        unpaidDays: stored.unpaidDays,
        employerDays: stored.employerDays,
        fundDays: stored.fundDays,
        base: {
          income: whole(BigInt(stored.episode.base.income), `${what}: baza de calcul`, true),
          days: stored.episode.base.days,
        },
        percent: stored.code === '01' ? (stored.percent as D112SickPercent) : null,
        ...(stored.careCnpSealed ? { careCnp: sealer.open(companyId, stored.careCnpSealed) } : {}),
        ...(stored.urgencyCode ? { urgencyCode: stored.urgencyCode } : {}),
        ...(stored.infectiousCode ? { infectiousCode: stored.infectiousCode } : {}),
        employer: whole(BigInt(stored.employer), `${what}: indemnizația angajatorului`, true),
        fund: whole(BigInt(stored.fund), `${what}: indemnizația din FNUASS`, true),
      });
      const rows = await tx
        .select({ line: payrollLines, terms: employmentTerms, employee: employees })
        .from(payrollLines)
        .innerJoin(
          employmentTerms,
          and(
            eq(employmentTerms.companyId, payrollLines.companyId),
            eq(employmentTerms.contractId, payrollLines.contractId),
            eq(employmentTerms.seq, payrollLines.termsSeq),
          ),
        )
        .innerJoin(
          employees,
          and(
            eq(employees.companyId, payrollLines.companyId),
            eq(employees.id, payrollLines.employeeId),
          ),
        )
        .where(and(eq(payrollLines.companyId, companyId), eq(payrollLines.runId, runId!)));
      const monthEnd = `${month}-31`;
      /** The insured without any hours, told by name here, so not again by the structure's check. */
      const hourless = new Set<number>();
      const insured: D112Insured[] = rows.map(({ line, terms, employee }, index) => {
        const kept = JSON.parse(line.input) as PayLineInput;
        // The certificates are kept sealed; D112 declares them.
        const pay = { ...kept, sick: openSick(sealer, companyId, kept.sick) };
        const result = JSON.parse(line.result) as {
          steps: Step[];
          deduction: { basic: string; young: string; children: string };
        };
        const step = (code: string) =>
          BigInt(result.steps.find((item) => item.code === code)?.amount ?? '0');
        const name = `${employee.lastName ?? '?'} ${employee.firstName ?? '?'}`;
        if (!employee.lastName || !employee.firstName || !employee.healthFund)
          problems.push({
            code: 'D112_EMPLOYEE',
            message: `Salariatul ${name}: completați numele, prenumele și casa de asigurări de sănătate.`,
          });
        const items = (kind: string) =>
          pay.items
            .filter((item) => item.kind === kind)
            .reduce((sum, item) => sum + BigInt(item.amount), 0n);
        // A work accident the pension house confirmed is declared in B3 and C3, not in section D
        // (the D112 structure's note on D_9).
        const accidentRecords = (pay.sick ?? []).filter((stored) => stored.accidentConfirmed);
        const certificateRecords = (pay.sick ?? []).filter((stored) => !stored.accidentConfirmed);
        const sickLeave = certificateRecords.flatMap((stored) => {
          const what = `Salariatul ${name}, certificatul ${stored.series} ${stored.number}`;
          if (!stored.place || !stored.diagnosisSealed) {
            problems.push({
              code: 'D112_SICK_CERTIFICATE',
              message: `${what}: completați în statul de plată locul de prescriere și codul de diagnostic, pe care D112 le cere.`,
              health: true,
            });
            return [];
          }
          // D112 knows a hospitalization, which keeps the first day paid, by where it was
          // prescribed (D_10 = 2).
          if (stored.hospitalized && stored.place !== 'hospital')
            problems.push({
              code: 'D112_SICK_CERTIFICATE',
              message: `${what} acoperă o spitalizare: locul de prescriere este spitalul.`,
              health: true,
            });
          return [certificateOf(stored, stored.place, stored.diagnosisSealed, what)];
        });
        // Sick pay is declared per certificate: amounts entered by hand have none.
        const paid = (key: 'employer' | 'fund', records = certificateRecords) =>
          records.reduce((sum, stored) => sum + BigInt(stored[key]), 0n);
        const exemptSick = items('sick_fund_exempt');
        if (
          items('sick_employer') + items('sick_employer_nocass') !== paid('employer') ||
          items('sick_fund') + items('sick_fund_nocass') + exemptSick !== paid('fund') ||
          items('accident_employer') !== paid('employer', accidentRecords) ||
          items('accident_fund') !== paid('fund', accidentRecords)
        )
          problems.push({
            code: 'D112_SICK_ITEMS',
            message: `Salariatul ${name} are indemnizații de concediu medical fără certificatele din care statul de plată le-a calculat: D112 declară concediul medical doar pe certificate.`,
            health: true,
          });
        // The contract is suspended on every working day of the certificates and of unpaid leave.
        // The sick days the employer pays for are „ore efectiv lucrate” all the same, and no
        // suspended ones (OPANAF nr. 605/2026 anexa nr. 6, section A and B.1 rd. 5–6); the first
        // day, which nobody pays for, stays suspended. The days worked (rd. 7) have no such rule.
        // Before July 2026, `suspensionsOf` says which of these days are so declared.
        const away = declared.get(line.contractId);
        const employerDays = away?.employerDays ?? 0;
        const suspended =
          (pay.sick ?? []).reduce((days, stored) => days + stored.days, 0) -
          employerDays +
          (away?.suspended ?? 0);
        // A month without any pay: neither OUG nr. 158/2005 art. 1 alin. (1) lit. A nor D112's box
        // 8 („au realizat venituri”) counts the person as insured for sick leave in it.
        const unpaidMonth =
          Boolean(away?.suspended) && !pay.activeDays && !line.cash && !line.vouchers;
        /** Tells of an absence: a problem that stops the return, or a notice that does not. */
        const absence = (code: string, message: string, details?: JsonValue) => ({
          code,
          message: `Salariatul ${name}: ${message}`,
          health: true as const,
          ...(details ? { details } : {}),
        });
        const question = {
          question: {
            kind: 'payroll.absences',
            subject: { kind: 'employee', id: line.employeeId },
            params: { month },
          },
        };
        const days = (count: number) => roCount(count, 'zi', 'zile');
        if (away?.contradicted)
          problems.push(
            absence(
              'D112_ABSENCE_RUN',
              away.unscheduled && !away.suspended
                ? 'zilele lucrate, concediul medical și zilele în afara programului de lucru nu lasă nicio zi pentru suspendarea declarată a contractului. Zilele în afara programului se numără fără cele cuprinse în certificatele medicale, iar suspendarea se declară pentru zile din program. Corectați răspunsul despre absențele lunii sau pregătiți o corecție a statului de plată.'
                : `absențele declarate suspendă contractul ${roCount(away.contradicted, 'zi lucrătoare', 'zile lucrătoare')}, iar statul de plată are ${roCount(away.suspended, 'zi nelucrată', 'zile nelucrate')}. Pregătiți o corecție a statului de plată sau corectați răspunsul despre absențele lunii.`,
              question,
            ),
          );
        // Days not worked that nobody stated: what they were decides the hours.
        if (away?.unexplained)
          problems.push(
            absence(
              'D112_ABSENCE',
              `${roCount(away.unexplained, 'zi nelucrată nu este declarată', 'zile nelucrate nu sunt declarate')} între absențele lunii, iar D112 cere orele în care contractul a fost suspendat. Declarați ce au fost: concediu medical, concediu fără plată, altă absență, la care precizați dacă a suspendat contractul (concediul pentru creșterea copilului îl suspendă; absențele nemotivate, numai dacă o prevede contractul colectiv, contractul individual de muncă sau regulamentul intern), sau, dacă programul de lucru din contract nu le cuprinde, zile în afara programului de lucru.`,
              question,
            ),
          );
        if (away?.undecided)
          problems.push(
            absence(
              'D112_SUSPENSION',
              `pentru ${days(away.undecided)} de altă absență, precizați în răspunsul despre absențele lunii dacă absența a suspendat contractul. Concediul pentru creșterea copilului îl suspendă (Codul muncii art. 51 alin. (1)); absențele nemotivate, numai dacă o prevede contractul colectiv, contractul individual de muncă sau regulamentul intern (alin. (2)).`,
              question,
            ),
          );
        // Whether the days of an absence that left the contract active count towards the minimum
        // contribution (art. 146 alin. (5^6)) matters only where the pay is under it.
        const limit = structure.parameters.minimumWage - structure.parameters.relief;
        const earned = step('cas.base') - step('sick.employer') - step('sick.fund');
        if (
          away?.absent &&
          !pay.minimumExemption &&
          earned * BigInt(pay.workingDays) <
            BigInt(limit) * 100n * BigInt(pay.activeDays + away.absent)
        )
          notices.push(
            absence(
              'D112_ABSENCE_MINIMUM',
              `venitul lunii este sub limita minimă a contribuțiilor socotită și pentru ${days(away.absent)} de absență care nu ${away.absent === 1 ? 'a' : 'au'} suspendat contractul. Declarația aplică limita numai la zilele lucrate; nu este lămurit dacă se numără și aceste zile (Codul fiscal art. 146 alin. (5^6)). Confirmați cu expertul contabil.`,
            ),
          );
        if (away?.unsure && month >= instructionsFrom)
          notices.push(
            absence(
              'D112_SUSPENDED_DAYS',
              `declarația trece ${days(away.suspended)} de suspendare a contractului, dar luna are și alte zile nelucrate (în afara programului de lucru, de concediu medical, de altă absență sau în care societatea este închisă). Verificați numărul după programul salariatului. Dacă programul nu cuprinde toate zilele lucrătoare, declarați în răspunsul despre absențele lunii câte zile sunt în afara lui, fără cele din concediul medical.`,
            ),
          );
        if (away?.partial)
          notices.push(
            absence(
              'D112_LEAVE_MONTH',
              `suspendarea fără plată din ${roDate(away.partial.from)}–${roDate(away.partial.to)} durează cel puțin o lună, dar nu cuprinde nicio lună calendaristică întreagă. ANAF cere data ieșirii din categoria de asigurat pentru „concediu fără plată cel puțin o lună întreagă”, fără să precizeze cum se socotește luna, iar declarația nu trece această dată. Confirmați cu expertul contabil.`,
            ),
          );
        if (away?.besideSick)
          notices.push(
            absence(
              'D112_LEAVE_SICK',
              `concediul medical este lipit de suspendarea fără plată. Declarația trece ca dată a ieșirii din categoria de asigurat ultima zi lucrătoare dinaintea suspendării, iar ca dată a intrării prima zi lucrătoare de după ea, chiar dacă sunt zile de concediu medical${month >= instructionsFrom ? '; OPANAF nr. 605/2026 cere ultima zi de activitate și ziua reluării activității' : ''}. Confirmați cu expertul contabil.`,
            ),
          );
        if (unpaidMonth)
          notices.push(
            absence(
              'D112_UNINSURED',
              `nu a avut venituri în lună și este declarat ca neasigurat pentru concedii și indemnizații (rubrica asigCI, valoarea 2). Încadrarea este o interpretare neconfirmată a OUG nr. 158/2005 art. 1${month >= instructionsFrom ? ' și a OPANAF nr. 605/2026' : ''}: confirmați-o cu expertul contabil.`,
            ),
          );
        const unconfirmedHours = [
          ...(away?.unconfirmed?.sick
            ? [
                employerDays
                  ? 'Zilele de concediu medical plătite de angajator sunt trecute ca lucrate, pentru că validatorul ANAF nu primește venit fără ore lucrate.'
                  : 'Toate zilele lucrătoare din certificatele medicale sunt trecute ca suspendate.',
              ]
            : []),
          ...(away?.unconfirmed?.leave
            ? [
                away.suspended
                  ? 'Zilele absenței care a suspendat contractul sunt trecute ca suspendate, pentru că validatorul ANAF nu primește un asigurat fără ore.'
                  : 'Zilele nelucrate din alte cauze decât concediul medical nu sunt trecute nici ca lucrate, nici ca suspendate.',
              ]
            : []),
        ]
          .map((sentence) => ` ${sentence}`)
          .join('');
        if (away?.unconfirmed)
          notices.push(
            absence(
              'D112_HOURS_SPLIT',
              `împărțirea între orele lucrate și cele suspendate nu a putut fi confirmată pentru ${month}: instrucțiunile de completare a D112 pentru lunile dinainte de iulie 2026 nu sunt printre sursele aplicației.${unconfirmedHours} Confirmați orele cu expertul contabil.`,
            ),
          );
        const pensioner = pay.minimumExemption === 'pensioner';
        const relief = step('relief');
        const borne = line.casEmployer + line.cassEmployer;
        // An administrator under a mandate (Nomenclator 5 type 6): insured for medical leave, CAM
        // being owed on the remuneration (art. 220^4 alin. (1) lit. d)), not for unemployment;
        // no working time (a reading awaiting review, `ro.payroll.mandate.deduction`).
        const mandate = pay.mandate === true;
        // A mandate the run taxed outside the main job, whatever its terms declare.
        const mainJob =
          pay.mainJob && !result.steps.some((item) => item.code === 'deduction.mandate');
        // Benefits in kind by the E3 field D112 declares them in, whole lei.
        const fields: Record<string, bigint> = {};
        for (const benefit of pay.benefits ?? [])
          for (const part of [...benefit.taxable, ...benefit.exempt])
            fields[part.field] = (fields[part.field] ?? 0n) + BigInt(part.amount);
        const benefits = Object.fromEntries(
          Object.entries(fields).map(([key, value]) => [
            key,
            whole(value, `${name}: avantajele în natură`),
          ]),
        );
        const hoursWorked = mandate ? 0 : (pay.activeDays + employerDays) * pay.dailyHours;
        // No hours at all: an absence that neither suspended the contract nor was paid took the
        // whole month, or the days of the month are still to be stated, which is asked above.
        if (!pensioner && !mandate && !hoursWorked && !suspended) {
          hourless.add(index);
          if (!away?.unexplained && !away?.undecided && !away?.contradicted)
            problems.push(
              absence(
                'D112_HOURS',
                `nu are în ${month} nicio oră lucrată și nicio oră de suspendare a contractului, iar D112 nu primește un asigurat în sistemul asigurărilor pentru șomaj fără ore lucrate sau suspendate. Întrebați expertul contabil cum se declară luna.`,
              ),
            );
        }
        return {
          cnp: sealer.open(companyId, employee.cnpSealed),
          lastName: employee.lastName ?? '',
          firstName: employee.firstName ?? '',
          from: away?.from ?? terms.startDate,
          ...(away?.until
            ? { until: away.until }
            : terms.endDate && terms.endDate <= monthEnd
              ? { until: terms.endDate }
              : {}),
          healthFund: (employee.healthFund ?? 'RO-B') as D112HealthFund,
          sickLeaveInsured: !unpaidMonth,
          unemploymentInsured: !pensioner && !mandate,
          ...(borne
            ? {
                minimum: {
                  kind: 'due' as const,
                  base: whole(step('minimum.base'), `${name}: suma limită`),
                },
              }
            : pay.minimumExemption
              ? { minimum: { kind: 'exempt' as const, reason: pay.minimumExemption } }
              : {}),
          employment: {
            type: mandate ? '6' : relief > 0n ? '51' : '1',
            pensioner,
            contract:
              pay.dailyHours === 8
                ? 'N'
                : (`P${pay.dailyHours}` as D112Insured['employment']['contract']),
            normHours: 8,
            baseSalary: whole(BigInt(pay.baseSalary), `${name}: salariul de bază`),
            hoursWorked,
            hoursSuspended: suspended * pay.dailyHours,
            daysWorked: pay.activeDays,
            unemploymentBase: mandate ? 0 : whole(line.cash - exemptSick, `${name}: salariul`),
            camBase: whole(step('cam.base'), `${name}: baza CAM`),
            cassBase: whole(step('cass.base'), `${name}: baza CASS`),
            cass: whole(line.cass, `${name}: CASS`),
            casBase: whole(step('cas.base'), `${name}: baza CAS`),
            cas: whole(line.cas, `${name}: CAS`),
            relief: whole(relief, `${name}: suma neimpozabilă`),
          },
          income: {
            mainJob,
            // The gross income without the indemnities art. 62 lit. c) leaves out of income.
            cash: whole(line.cash - exemptSick, `${name}: salariul`),
            mealVouchers: whole(items('meal_vouchers'), `${name}: tichetele de masă`),
            holidayVouchers: whole(items('holiday_vouchers'), `${name}: voucherele de vacanță`),
            dependents: mainJob ? pay.dependents : 0,
            deduction: {
              basic: whole(BigInt(result.deduction?.basic ?? '0'), `${name}: deducerea`),
              young: whole(BigInt(result.deduction?.young ?? '0'), `${name}: deducerea`),
              children: whole(BigInt(result.deduction?.children ?? '0'), `${name}: deducerea`),
            },
            otherDeductions: mainJob
              ? whole(BigInt(pay.unionDues), `${name}: cotizația sindicală`)
              : 0,
            taxBase: whole(step('tax.base'), `${name}: baza impozitului`),
            tax: whole(line.tax, `${name}: impozitul`),
            paid: whole(line.net, `${name}: suma plătită`),
            ...(Object.keys(benefits).length ? { benefits } : {}),
          },
          ...(sickLeave.length ? { sickLeave } : {}),
          ...(accidentRecords.length
            ? {
                accidents: {
                  cases: accidentRecords.length,
                  days: accidentRecords.reduce((days, stored) => days + stored.days, 0),
                  fundDays: accidentRecords.reduce((days, stored) => days + stored.fundDays, 0),
                  employer: whole(
                    paid('employer', accidentRecords),
                    `${name}: accidentul de muncă`,
                    true,
                  ),
                  fund: whole(paid('fund', accidentRecords), `${name}: accidentul de muncă`, true),
                },
              }
            : {}),
        };
      });
      const details = JSON.parse(seller.details) as Party;
      const [company] = await tx.select().from(companies).where(eq(companies.id, companyId));
      const address = details.address;
      // A rectifying declaration: stated, required for a month corrected after posting, and
      // refused as initial when the engine recorded the month's D112 as filed.
      const filed = await tx
        .select({ id: artifacts.id })
        .from(artifacts)
        .innerJoin(
          artifactEvents,
          and(
            eq(artifactEvents.companyId, artifacts.companyId),
            eq(artifactEvents.artifactId, artifacts.id),
          ),
        )
        .where(
          and(
            eq(artifacts.companyId, companyId),
            eq(artifacts.kind, 'D112'),
            eq(artifacts.period, month),
            inArray(artifactEvents.state, ['submitted', 'accepted']),
          ),
        )
        .limit(1);
      const corrected = (await postedRuns(tx, companyId, month)).length > 1;
      if (options.rectifying === undefined && corrected)
        problems.push({
          code: 'D112_RECTIFYING',
          message: `Statul de plată pentru ${month} a fost corectat după înregistrare: precizați dacă D112 al lunii a fost depus (rectifying), caz în care aceasta este o declarație rectificativă.`,
        });
      if (options.rectifying === false && filed.length)
        problems.push({
          code: 'D112_RECTIFYING',
          message: `D112 pentru ${month} este depusă: o nouă declarație pentru lună este rectificativă${orderCited(month, 'anexa nr. 6 cap. II pct. 2')}.`,
        });
      const model: D112 = {
        period: { year: Number(month.slice(0, 4)), month: Number(month.slice(5, 7)) },
        correction:
          options.rectifying === true || (options.rectifying === undefined && filed.length > 0),
        declarant: options.declarant,
        employer: {
          cui: company!.cui,
          caen: options.caen,
          name: details.name,
          registeredOffice: {
            address: [
              ...address.lines,
              address.city,
              address.subdivision ? counties[address.subdivision] : undefined,
            ]
              .filter(Boolean)
              .join(', '),
            ...(options.phone ? { phone: options.phone } : {}),
            ...(options.email ? { email: options.email } : {}),
          },
          healthFund: (address.subdivision ?? 'RO-B') as D112HealthFund,
        },
        insured,
        parameters: structure.parameters,
      };
      problems.push(
        ...checkD112(model)
          .filter(
            (check) =>
              check.severity === 'error' &&
              !(
                check.code === 'D112_HOURS' &&
                [...hourless].some((index) => check.path.startsWith(`insured.${index}.`))
              ),
          )
          .map(({ code, message, health }) => ({ code, message, ...(health ? { health } : {}) })),
      );
      return {
        xml: problems.length ? '' : writeD112(model),
        inputs,
        problems,
        summary: {
          month,
          insured: insured.length,
          runId: runId!,
          rectifying: model.correction,
          filing: await d112FilingOf(tx, companyId, month),
          away: awayHash(identities, companyId, month, declaredAway({ away: declared })),
          ...(notices.length ? { notices } : {}),
        },
      };
    },
  };
}
