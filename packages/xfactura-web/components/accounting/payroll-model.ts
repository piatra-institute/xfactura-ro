/*
 * What the payroll screens know without a screen: which contracts a month pays, what people
 * answered about it, the entry a run takes from what a person stated, where a month's runs and
 * their bookings stand, and the step each of the engine's problems leads to. Every amount is the
 * engine's or a person's: nothing here adds, rounds or derives one.
 */

import type { ProposalRead } from './effect-view';
import { isOpen, type BookedEntry } from './posting-model';

/** A version of a contract's terms as `payroll.contracts.list` states it. */
export type Terms = {
  seq: number;
  employeeId: string;
  number: string;
  startDate: string;
  endDate: string | null;
  effectiveFrom: string;
  baseSalary: string;
  dailyHours: number;
  mainJob: boolean;
  occupation: string;
  dependents: number;
  childrenInSchool: number;
  unionDues: string;
  minimumExemption: string | null;
  kind: 'employment' | 'mandate';
};
export type Contract = { contractId: string; employeeId: string; versions: Terms[] };
export type Employee = { id: string; partyId: string; name: string };

export type RunIssue = { code: string; message: string };
/** Where a run differs from the contracts and answers in force: wrong (`block`), or for a person to
 * confirm (`ack`). */
export type Mismatch = RunIssue & { severity: 'block' | 'ack'; contractId?: string };
/** What a line was computed from, as `payroll.runs.prepare` takes it; without the diagnosis and
 * the CNP a certificate names, which the engine does not give back. */
export type RunEntry = {
  activeDays?: number;
  leaveDays?: number;
  under26?: boolean;
  items?: { kind: string; amount: string; label: string }[];
  sickBase?: { income: string; days: number };
  sickLeave?: {
    series: string;
    number: string;
    issued: string;
    from: string;
    to: string;
    place?: string;
    hospitalized?: boolean;
    continues?: { series: string; number: string };
    nationalProgramme?: boolean;
    accidentConfirmed?: boolean;
    severeBurns?: boolean;
    urgencyCode?: string;
    infectiousCode?: string;
    prolongedTo?: string;
  }[];
  benefits?: {
    kind: string;
    label: string;
    evidenceId: string;
    inputValue?: string;
    rent?: string;
    km?: { personal: number; total: number };
    passenger?: boolean;
    exclusiveBusiness?: boolean;
    conditions?: boolean;
    occasion?: string;
    persons?: { recipient: string; value: string }[];
    health?: boolean;
    basis?: string;
  }[];
  decided?: {
    evidenceId: string;
    relief?: string;
    certificates?: { series: string; number: string; percent?: string; lostDay?: boolean }[];
  };
  /** What an older run had and did not keep as entered. */
  incomplete?: string[];
};
export type RunLine = {
  contractId: string;
  employeeId: string;
  name: string;
  cash: string;
  vouchers: string;
  inKind: string;
  cas: string;
  cass: string;
  casEmployer: string;
  cassEmployer: string;
  tax: string;
  net: string;
  cam: string;
  garnished: { orderId: string; amount: string }[];
  issues: RunIssue[];
  /** Null for a month that was the contract's alone. */
  entry?: RunEntry | null;
};
/** A payroll run as `payroll.runs.list` states it. */
export type Run = {
  id: string;
  month: string;
  round: number;
  /** The posted run a correction corrects. */
  corrects: string | null;
  workingDays: number;
  state: string;
  /** How many lines have problems. */
  issues: number;
  mismatches?: Mismatch[];
  lines: RunLine[];
};

/** What a round is called: the first computation of a month, or its nth correction. */
export const roundName = (round: number) =>
  round > 1 ? `corecția nr. ${round - 1}` : 'statul inițial';

/** The terms a month is paid by: its last version in force, when the contract runs in the month. */
export function termsIn({ versions }: Pick<Contract, 'versions'>, month: string): Terms | null {
  const last = `${month}-31`;
  const terms = versions.filter(({ effectiveFrom }) => effectiveFrom <= last).at(-1);
  return terms && terms.startDate <= last && (!terms.endDate || terms.endDate >= `${month}-01`)
    ? terms
    : null;
}

/** A message shown to a person, without any CNP it might quote. */
export const withoutCnp = (text: string) => text.replace(/(?<!\d)\d{13}(?!\d)/g, '*************');

/** A CNP that does not say its century (first digit 7, 8 or 9) needs the birth date beside it. */
export const needsBirthDate = (cnp: string) => /^[789]/.test(cnp.trim());

/* What people answered about the month */

export type Absence = {
  employeeId: string;
  /** `schedule`: working days the contract's schedule leaves free, by their number (`days`). */
  kind: 'medical' | 'unpaid' | 'other' | 'schedule';
  from: string;
  to: string;
  days?: number;
  code?: string;
  certificateEvidenceId?: string;
  suspended?: boolean;
};
export type Benefit = {
  employeeId: string;
  kind: 'car' | 'housing' | 'gift' | 'insurance' | 'other';
  description: string;
  value: string;
  evidenceId: string;
};
/** An answer about the whole company, or about one employee. */
type Answered<Row> = { subject: { kind: string; id: string }; at: string; rows: Row[] };
/** What a question's answers say of a month; `complete` once they cover every employee paid. */
export type Said<Row> = { rows: Row[]; complete: boolean; company: boolean };

/** The answers about a month together. An employee's own answer speaks for them, unless a later
 * one about the company names them; the one about the company for everybody else, then any that
 * names them (as the engine reads them, `payroll-stated.ts`). The same row said twice counts once. */
export function said<Row extends { employeeId: string }>(
  answers: readonly Answered<Row>[],
  paid: readonly string[],
): Said<Row> {
  const everybody = answers.find(({ subject }) => subject.kind === 'company');
  const company = !!everybody;
  const named = new Set(answers.flatMap(({ rows }) => rows.map(({ employeeId }) => employeeId)));
  const rows = new Map(
    [...named].flatMap((employeeId) => {
      const mine = ({ rows }: Answered<Row>) => rows.filter((row) => row.employeeId === employeeId);
      const own = answers.find(
        ({ subject }) => subject.kind === 'employee' && subject.id === employeeId,
      );
      const later = own && everybody && everybody.at > own.at && mine(everybody).length > 0;
      const answer = later
        ? everybody
        : (own ?? everybody ?? answers.findLast((one) => mine(one).length > 0));
      return answer ? mine(answer).map((row) => [rowKey(row), row] as const) : [];
    }),
  );
  const people = new Set(answers.map(({ subject }) => subject.id));
  return {
    rows: [...rows.values()],
    company,
    complete: company || (paid.length > 0 && paid.every((id) => people.has(id))),
  };
}

/** What tells an answered row from another: all it says. */
export const rowKey = (row: object) =>
  JSON.stringify(Object.entries(row).sort(([a], [b]) => (a < b ? -1 : 1)));

/* What a person states of one contract's month, as the form holds it */

export type YesNo = 'yes' | 'no' | null;
export type ItemDraft = { key: string; kind: string | null; amount: string | null; label: string };
export type CertificateDraft = {
  series: string;
  number: string;
  issued: string | null;
  place: string | null;
  diagnosis: string;
  hospitalized: YesNo;
  continuesSeries: string;
  continuesNumber: string;
  nationalProgramme: YesNo;
  accidentConfirmed: YesNo;
  severeBurns: YesNo;
  careCnp: string;
  urgencyCode: string;
  infectiousCode: string;
  prolongedTo: string | null;
  percent: string | null;
  lostDay: YesNo;
};
export type BenefitDraft = {
  /** What the document's value of a car is: its input value, or the month's rent. */
  valued: 'inputValue' | 'rent' | null;
  passenger: YesNo;
  exclusiveBusiness: YesNo;
  mixed: YesNo;
  kmPersonal: number | null;
  kmTotal: number | null;
  conditions: YesNo;
  occasion: string | null;
  /** Who received a gift: one gift in the answer is one recipient's, of the value stated there. */
  recipient: string | null;
  health: YesNo;
  basis: string;
};
export type EntryDraft = {
  activeDays: number | null;
  leaveDays: number | null;
  under26: YesNo;
  items: ItemDraft[];
  baseIncome: string | null;
  baseDays: number | null;
  relief: string | null;
  decisionEvidenceId: string | null;
  certificates: Record<string, CertificateDraft>;
  benefits: Record<string, BenefitDraft>;
};

export const emptyCertificate: CertificateDraft = {
  series: '',
  number: '',
  issued: null,
  place: null,
  diagnosis: '',
  hospitalized: null,
  continuesSeries: '',
  continuesNumber: '',
  nationalProgramme: null,
  accidentConfirmed: null,
  severeBurns: null,
  careCnp: '',
  urgencyCode: '',
  infectiousCode: '',
  prolongedTo: null,
  percent: null,
  lostDay: null,
};
export const emptyBenefit: BenefitDraft = {
  valued: null,
  passenger: null,
  exclusiveBusiness: null,
  mixed: null,
  kmPersonal: null,
  kmTotal: null,
  conditions: null,
  occasion: null,
  recipient: null,
  health: null,
  basis: '',
};
export const emptyEntry: EntryDraft = {
  activeDays: null,
  leaveDays: null,
  under26: null,
  items: [],
  baseIncome: null,
  baseDays: null,
  relief: null,
  decisionEvidenceId: null,
  certificates: {},
  benefits: {},
};

/** Under which key a form holds what it asks beside each answered row: a row corrected in its
 * answer (a code added, another last day or value) keeps what was already entered for it. */
export function draftKeys(rows: readonly (Absence | Benefit)[]): string[] {
  const seen = new Map<string, number>();
  return rows.map((row) => {
    const key =
      'from' in row
        ? `${row.kind}|${row.from}`
        : `${row.kind}|${row.description}|${row.evidenceId}`;
    const place = (seen.get(key) ?? 0) + 1;
    seen.set(key, place);
    return place > 1 ? `${key}|${place}` : key;
  });
}
const keyed = <Row extends Absence | Benefit>(rows: readonly Row[]) => {
  const keys = draftKeys(rows);
  return rows.map((row, index) => ({ row, key: keys[index]! }));
};
/** The medical absences of an answer, in the order their certificates are entered. */
export const medicalOf = (absences: readonly Absence[]) =>
  absences
    .filter(({ kind }) => kind === 'medical')
    .toSorted((a, b) => a.from.localeCompare(b.from));

const answerOf = (value: boolean | undefined): YesNo =>
  value === undefined ? null : value ? 'yes' : 'no';

/**
 * The form of a month as an earlier computation was made, so that computing it again starts from
 * the same data: null when that month was the contract's alone. The certificates and benefits are
 * those the answers still name; what the engine does not give back is asked again.
 */
export function draftOf(
  entry: RunEntry | null | undefined,
  absences: readonly Absence[],
  benefits: readonly Benefit[],
): EntryDraft | null {
  if (!entry) return null;
  const { decided } = entry;
  const certificates = keyed(medicalOf(absences)).flatMap(({ row, key }) => {
    const given = entry.sickLeave?.find(({ from }) => from === row.from);
    if (!given) return [];
    const choice = decided?.certificates?.find(
      ({ series, number }) => series === given.series && number === given.number,
    );
    const certificate: CertificateDraft = {
      ...emptyCertificate,
      series: given.series,
      number: given.number,
      issued: given.issued,
      place: given.place ?? null,
      hospitalized: answerOf(given.hospitalized ?? false),
      continuesSeries: given.continues?.series ?? '',
      continuesNumber: given.continues?.number ?? '',
      nationalProgramme: answerOf(given.nationalProgramme),
      accidentConfirmed: answerOf(given.accidentConfirmed),
      severeBurns: answerOf(given.severeBurns),
      urgencyCode: given.urgencyCode ?? '',
      infectiousCode: given.infectiousCode ?? '',
      prolongedTo: given.prolongedTo ?? null,
      percent: choice?.percent ?? null,
      lostDay: answerOf(choice?.lostDay),
    };
    return [[key, certificate] as const];
  });
  const left = [...(entry.benefits ?? [])];
  const facts = keyed(benefits).flatMap(({ row, key }) => {
    const place = left.findIndex(
      ({ kind, label, evidenceId }) =>
        kind === row.kind && label === benefitLabel(row) && evidenceId === row.evidenceId,
    );
    const [given] = place < 0 ? [] : left.splice(place, 1);
    if (!given) return [];
    const benefit: BenefitDraft = {
      valued: given.rent === undefined ? 'inputValue' : 'rent',
      passenger: answerOf(given.passenger),
      exclusiveBusiness: answerOf(given.exclusiveBusiness),
      mixed: answerOf(!!given.km),
      kmPersonal: given.km?.personal ?? null,
      kmTotal: given.km?.total ?? null,
      conditions: answerOf(given.conditions),
      occasion: given.occasion ?? null,
      recipient: given.persons?.length === 1 ? given.persons[0]!.recipient : null,
      health: answerOf(given.health),
      basis: given.basis ?? '',
    };
    return [[key, benefit] as const];
  });
  return {
    activeDays: entry.activeDays ?? null,
    leaveDays: entry.leaveDays ?? null,
    under26: answerOf(entry.under26),
    items: (entry.items ?? []).map((item, index) => ({ key: String(index + 1), ...item })),
    baseIncome: entry.sickBase?.income ?? null,
    baseDays: entry.sickBase?.days ?? null,
    relief: decided?.relief ?? null,
    decisionEvidenceId: decided?.evidenceId ?? null,
    certificates: Object.fromEntries(certificates),
    benefits: Object.fromEntries(facts),
  };
}

/** A certificate whose CNP was left empty keeps the one typed before. */
export const withHeldCnps = (given: EntryDraft, before: EntryDraft | undefined): EntryDraft => ({
  ...given,
  certificates: Object.fromEntries(
    Object.entries(given.certificates).map(([key, certificate]) => [
      key,
      {
        ...certificate,
        careCnp: certificate.careCnp || (before?.certificates[key]?.careCnp ?? ''),
      },
    ]),
  ),
});

/** The codes whose certificate names another person, by their CNP: the child, or the patient. */
export const careOf = (code: string | undefined) =>
  code === '09' || code === '91' ? 'copilului' : code === '17' ? 'pacientului' : null;
/** Work accidents and occupational diseases, which the pension house confirms. */
export const isAccident = (code: string | undefined) => ['02', '03', '04'].includes(code ?? '');
/** The codes given to patients of the national health programmes and to others too. */
export const asksProgramme = (code: string | undefined) => ['12', '13', '14'].includes(code ?? '');
export const isInfectious = (code: string | undefined) => ['05', '51'].includes(code ?? '');

const yes = (value: YesNo) => value === 'yes';
const stated = (value: YesNo, name: string) => (value === null ? {} : { [name]: yes(value) });

/** The contract an employee's certificates and benefits are entered on: the one of the main job,
 * else the first. */
export function principalOf(
  active: readonly { contract: Contract; terms: Terms }[],
  employeeId: string,
): string | null {
  const own = active.filter(({ terms }) => terms.employeeId === employeeId);
  return (own.find(({ terms }) => terms.mainJob) ?? own[0])?.contract.contractId ?? null;
}

/** What a contract's month still asks of the person before the engine is asked: what the answers
 * about the month need beside them, and what the entry would leave out without saying so. */
export type EntryProblem = {
  message: string;
  /** Data still to be entered, or data entered that cannot be right. */
  kind: 'missing' | 'wrong';
};
export function entryProblems(
  draft: EntryDraft | undefined,
  absences: readonly Absence[],
  benefits: readonly Benefit[],
  /** Whether the certificates and benefits are entered on this contract. */
  principal: boolean,
): EntryProblem[] {
  const given = draft ?? emptyEntry;
  const { activeDays, leaveDays, items } = given;
  const medical = medicalOf(absences);
  const problems: string[] = [];
  const wrong: string[] = [];
  if (medical.some(({ code }) => !code))
    problems.push(
      'Concediul medical nu are codul de indemnizație: completați-l în răspunsul despre absențe.',
    );
  if (principal) {
    if (
      keyed(medical).some(({ row, key }) => {
        const certificate = given.certificates[key];
        return (
          !!row.code &&
          (!certificate?.diagnosis.trim() || (!!careOf(row.code) && !certificate.careCnp.trim()))
        );
      })
    )
      problems.push('Completați datele certificatului medical.');
    if (
      keyed(benefits).some(({ row, key }) => {
        const benefit = given.benefits[key];
        return !benefit || (row.kind === 'gift' && !benefit.recipient);
      })
    )
      problems.push('Completați datele avantajului în natură.');
  } else if (medical.length && activeDays === null)
    problems.push(
      'Concediul medical este trecut la celălalt contract al salariatului: completați zilele active și la acesta.',
    );
  if (absences.some(({ kind }) => kind === 'unpaid') && activeDays === null)
    problems.push(
      'Salariatul a avut concediu fără plată: completați zilele active, fără zilele acestui concediu.',
    );
  if (absences.some(({ kind }) => kind === 'schedule') && activeDays === null)
    problems.push(
      'Salariatul are zile lucrătoare în afara programului de lucru: completați zilele active, fără aceste zile.',
    );
  if (
    absences.some(({ kind }) => kind === 'other') &&
    activeDays === null &&
    leaveDays === null &&
    !items.length
  )
    problems.push(
      'Salariatul a avut o altă absență: completați zilele de concediu de odihnă sau zilele active.',
    );
  if (items.length && activeDays !== 0 && !items.some(({ kind }) => kind === 'salary'))
    wrong.push(
      'Sumele lunii înlocuiesc salariul din contract: adăugați și salariul de bază cuvenit.',
    );
  if (items.length && leaveDays !== null && !items.some(({ kind }) => kind === 'leave'))
    wrong.push(
      'Când completați sumele lunii, indemnizația de concediu nu se mai calculează: adăugați-o între sume.',
    );
  return [
    ...problems.map((message) => ({ message, kind: 'missing' as const })),
    ...wrong.map((message) => ({ message, kind: 'wrong' as const })),
  ];
}

function certificateOf(absence: Absence, draft: CertificateDraft) {
  const { code } = absence;
  return {
    series: draft.series.trim(),
    number: draft.number.trim(),
    code,
    issued: draft.issued,
    from: absence.from,
    to: absence.to,
    hospitalized: yes(draft.hospitalized),
    ...(draft.continuesSeries.trim() || draft.continuesNumber.trim()
      ? {
          continues: { series: draft.continuesSeries.trim(), number: draft.continuesNumber.trim() },
        }
      : {}),
    ...(asksProgramme(code) ? stated(draft.nationalProgramme, 'nationalProgramme') : {}),
    ...(isAccident(code) ? stated(draft.accidentConfirmed, 'accidentConfirmed') : {}),
    ...(isAccident(code) ? stated(draft.severeBurns, 'severeBurns') : {}),
    ...(draft.place ? { place: draft.place } : {}),
    ...(draft.diagnosis.trim() ? { diagnosis: draft.diagnosis.trim() } : {}),
    ...(careOf(code) && draft.careCnp.trim() ? { careCnp: draft.careCnp.trim() } : {}),
    ...(code === '06' && draft.urgencyCode.trim() ? { urgencyCode: draft.urgencyCode.trim() } : {}),
    ...(isInfectious(code) && draft.infectiousCode.trim()
      ? { infectiousCode: draft.infectiousCode.trim() }
      : {}),
    ...(draft.prolongedTo ? { prolongedTo: draft.prolongedTo } : {}),
  };
}

/** A benefit's name in the run: its description in the answer. */
const benefitLabel = ({ description }: Benefit) => description.slice(0, 120).trim();

function benefitOf(benefit: Benefit, draft: BenefitDraft) {
  const { kind, value, evidenceId } = benefit;
  const shared = { kind, label: benefitLabel(benefit), evidenceId };
  switch (kind) {
    case 'car':
      return {
        ...shared,
        [draft.valued ?? 'inputValue']: value,
        ...(yes(draft.mixed) ? { km: { personal: draft.kmPersonal, total: draft.kmTotal } } : {}),
        passenger: yes(draft.passenger),
        exclusiveBusiness: yes(draft.exclusiveBusiness),
      };
    case 'housing':
      return { ...shared, value, conditions: yes(draft.conditions) };
    case 'gift':
      return {
        ...shared,
        occasion: draft.occasion,
        persons: [{ recipient: draft.recipient, value }],
      };
    case 'insurance':
      return { ...shared, premium: value, health: yes(draft.health) };
    case 'other':
      return { ...shared, value, basis: draft.basis.trim() };
  }
}

/**
 * The entry a run takes for a contract: what the person stated of the month, its certificates and
 * benefits as people answered them. Null for a month that is the contract's alone.
 */
export function entryOf(
  contractId: string,
  draft: EntryDraft | undefined,
  absences: readonly Absence[],
  benefits: readonly Benefit[],
): Record<string, unknown> | null {
  const given = draft ?? emptyEntry;
  const certificates = keyed(medicalOf(absences)).map(({ row, key }) => ({
    absence: row,
    draft: given.certificates[key] ?? emptyCertificate,
  }));
  const decided = certificates.filter(({ draft }) => draft.percent || draft.lostDay);
  const entry = {
    ...(given.activeDays === null ? {} : { activeDays: given.activeDays }),
    ...(given.leaveDays === null ? {} : { leaveDays: given.leaveDays }),
    ...(given.under26 === null ? {} : { under26: yes(given.under26) }),
    ...(given.items.length
      ? {
          items: given.items.map(({ kind, amount, label }) => ({
            kind,
            amount,
            label: label.trim(),
          })),
        }
      : {}),
    ...(certificates.length
      ? {
          sickLeave: certificates.map(({ absence, draft }) => certificateOf(absence, draft)),
          ...(given.baseIncome !== null && given.baseDays !== null
            ? { sickBase: { income: given.baseIncome, days: given.baseDays } }
            : {}),
        }
      : {}),
    ...(benefits.length
      ? {
          benefits: keyed(benefits).map(({ row, key }) =>
            benefitOf(row, given.benefits[key] ?? emptyBenefit),
          ),
        }
      : {}),
    ...(given.relief !== null || decided.length
      ? {
          decided: {
            evidenceId: given.decisionEvidenceId,
            ...(given.relief === null ? {} : { relief: given.relief }),
            ...(decided.length
              ? {
                  certificates: decided.map(({ draft }) => ({
                    series: draft.series.trim(),
                    number: draft.number.trim(),
                    ...(draft.percent ? { percent: draft.percent } : {}),
                    ...stated(draft.lostDay, 'lostDay'),
                  })),
                }
              : {}),
          },
        }
      : {}),
  };
  return Object.keys(entry).length ? { contractId, ...entry } : null;
}

/* What each of the engine's problems leads to */

/** Where a problem of a person's month is settled: in what the person states of the month, in the
 * answer about its absences, in the contract's terms, in the company's facts, among the BNR rates
 * imported, or nowhere in the application. */
export type IssueStep = 'entry' | 'absences' | 'contract' | 'profile' | 'rates' | null;
const contractIssues = new Set(['BELOW_MINIMUM_WAGE', 'HOURS']);
const profileIssues = new Set(['BENEFIT_CAR_REGIME']);
// A certificate's days and that there is one at all come from the answer, not from the form.
const absenceIssues = new Set(['SICK_DATES', 'MANDATE_LEAVE']);
const entryIssues = new Set([
  'PARTIAL_MONTH',
  'SALARY_ITEMS',
  'YOUNG_TO_DECIDE',
  'DAYS',
  'LEAVE_DAYS',
  'AMOUNTS',
  'NEGATIVE_NET',
  'RELIEF_UNSETTLED',
  'RELIEF_DECIDED',
  'BENEFIT_CAR',
  'BENEFIT_GIFT',
]);
export function issueStep(code: string, medical = true): IssueStep {
  if (contractIssues.has(code)) return 'contract';
  if (profileIssues.has(code)) return 'profile';
  if (code === 'BENEFIT_EUR_RATE') return 'rates';
  // An administrator's annual leave is entered in the form; their sick leave comes from the answer.
  if (absenceIssues.has(code)) return medical ? 'absences' : 'entry';
  // The certificates' problems, whatever the engine finds in them, but for a code it never pays.
  if (entryIssues.has(code) || (code.startsWith('SICK_') && code !== 'SICK_CODE')) return 'entry';
  return null;
}

/** The step a refused booking leads to: the company's facts, or a new computation. */
export function bookingStep(codes: readonly (string | undefined)[]): 'profile' | 'compute' | null {
  if (codes.some((code) => code === 'EMPLOYER' || code === 'POLICY_MISSING')) return 'profile';
  if (codes.some((code) => code?.startsWith('RUN_'))) return 'compute';
  return null;
}

/* Where a month stands */

/** The start of the subjects of a month's bookings: `payroll:<month>:<round>`. */
export const payrollSubject = (month: string) => `payroll:${month}:`;
const runIdOf = (proposal: ProposalRead) =>
  typeof proposal.input?.runId === 'string' ? proposal.input.runId : null;
const roundOf = (subject: string) => Number(subject.split(':')[2]) || 1;

export type Booking = { runId: string | null; round: number; entry: BookedEntry };
export type MonthState = {
  /** The computation in force: the latest one no other replaced. */
  current: Run | null;
  /** The computation the current one replaced or corrects. */
  previous: Run | null;
  /** The bookings no reversal took back, by round. */
  booked: Booking[];
  /** Whether the current computation is the one booked last. */
  settled: boolean;
  /** The proposals to book the current computation. */
  open: ProposalRead[];
  /** Those of a computation that was replaced: they cannot be posted any more. */
  outdated: ProposalRead[];
  /** The current computation corrects a booking that no longer stands. */
  orphan: boolean;
};

/** Where a month stands, from its runs (the latest first, as the engine lists them), the
 * proposals to book them and the entries of those posted. */
export function monthState(
  month: string,
  runs: readonly Run[],
  proposals: readonly ProposalRead[],
  entries: readonly BookedEntry[],
): MonthState {
  const own = runs.filter((run) => run.month === month);
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  const about = proposals.filter(({ subject }) => subject.startsWith(payrollSubject(month)));
  const booked = about
    .flatMap((proposal): Booking[] => {
      const entry = proposal.entry ? byId.get(proposal.entry.id) : undefined;
      return entry && !entry.reversedBy.length
        ? [{ runId: runIdOf(proposal), round: roundOf(proposal.subject), entry }]
        : [];
    })
    .toSorted((a, b) => a.round - b.round);
  // A round keeps one computation in force, the posted one included: the last round's is the month's.
  const [current = null] = own
    .filter(({ state }) => state === 'prepared')
    .toSorted((a, b) => b.round - a.round);
  const settled = !!current && booked.at(-1)?.runId === current.id;
  const waiting = about.filter(isOpen);
  return {
    current,
    previous:
      (current &&
        (own.find((run) => run.id !== current.id && run.round === current.round) ??
          own.find(({ id }) => id === current.corrects))) ??
      null,
    booked,
    settled,
    open: waiting.filter((proposal) => runIdOf(proposal) === current?.id),
    outdated: waiting.filter((proposal) => runIdOf(proposal) !== current?.id),
    orphan: !!current?.corrects && !booked.some(({ runId }) => runId === current.corrects),
  };
}

export type RunStatus = 'booked' | 'corrected' | 'superseded' | 'blocked' | 'computed';
/** A run in the list of the month's: booked, booked and then corrected, replaced, or waiting. */
export function runStatus(run: Run, { booked }: Pick<MonthState, 'booked'>): RunStatus {
  const place = booked.findIndex(({ runId }) => runId === run.id);
  if (place >= 0) return place === booked.length - 1 ? 'booked' : 'corrected';
  if (run.state === 'superseded') return 'superseded';
  return run.issues ? 'blocked' : 'computed';
}
