/*
 * What the screens of a PFA, an II or an IF need to know without a screen: the legal form in the
 * profile, the step that ends each issue of the fiscal register, and two versions of a D212 side by
 * side. No amount is computed here: every figure is the engine's. What people state about a year
 * is in `pit-facts.ts`.
 */

import { statedKindIds, type StatedKind } from 'xfactura-core/ro/pit';

export type EntityForm = 'srl' | 'pfa' | 'ii' | 'if';

/** The forms whose books are single entry and whose holder files the D212. */
export const isIndividual = (form: EntityForm | null | undefined) =>
  form === 'pfa' || form === 'ii' || form === 'if';

export const asForm = (value: string | null | undefined): EntityForm =>
  value === 'pfa' || value === 'ii' || value === 'if' ? value : 'srl';

type FormFact = { value: string } | null | undefined;
type ProfileLike = {
  items?: { axis: string; current: FormFact; impliedDefault: FormFact }[];
};

/** The legal form in a profile read on a day; the engine's default when none is recorded. */
export function formOf(profile: ProfileLike): EntityForm {
  const item = profile.items?.find((candidate) => candidate.axis === 'entity.form');
  return asForm(item?.current?.value ?? item?.impliedDefault?.value);
}

/** The part of Setări that holds who earns the income and from what, by its people. */
export const activityLabel = (form: EntityForm | null) =>
  form === 'if' ? 'Membrii IF și activități' : 'Titular și activități';

/** The setup's questions that belong to one kind of taxpayer. An IF's members each have their own
 * CAS and CASS, given with their return. */
const companyAxes = new Set(['income_tax', 'size.category']);
const holderAxes = new Set(['cas.status', 'cas.option', 'cass.exception']);
export function axisFits(axis: string, form: EntityForm) {
  if (companyAxes.has(axis)) return form === 'srl';
  if (holderAxes.has(axis)) return form === 'pfa' || form === 'ii';
  return true;
}

/** An activity as `pfa.sources.list` states it. */
export type SourceVersion = {
  seq: number;
  effectiveFrom: string;
  name: string;
  caen: string;
  place: string;
  county: string;
  authorization: { number: string; date: string } | null;
  startedOn: string;
  suspension: { from: string; to: string | null } | null;
  endedOn: string | null;
  liberal: boolean;
  method: 'sistem_real' | 'norma';
  realBasis: 'required' | 'option' | null;
  evidenceId: string;
};
export type IncomeSource = { sourceId: string; versions: SourceVersion[] };

/** How a source's net income is set, as one choice: the real system by law or by option, a norm. */
export type MethodChoice = 'required' | 'option' | 'norma';
export const methodChoices: { id: MethodChoice; label: string }[] = [
  { id: 'required', label: 'Sistem real, obligatoriu' },
  { id: 'option', label: 'Sistem real, prin opțiune' },
  { id: 'norma', label: 'Normă de venit' },
];
export const methodOf = (version: Pick<SourceVersion, 'method' | 'realBasis'>): MethodChoice =>
  version.method === 'norma' ? 'norma' : (version.realBasis ?? 'required');
export const methodInput = (choice: MethodChoice) =>
  choice === 'norma'
    ? { method: 'norma' as const }
    : { method: 'sistem_real' as const, realBasis: choice };

/** An activity's versions as people read them: the one in force on a day, else the first. */
export const versionOn = (source: IncomeSource, day: string) =>
  source.versions.filter((version) => version.effectiveFrom <= day).at(-1) ?? source.versions[0]!;

/** The activities of a year: those started by its end and not ended before it. */
export const sourcesOfYear = (sources: readonly IncomeSource[], year: number) =>
  sources.filter((source) => {
    const last = source.versions.at(-1)!;
    return last.startedOn <= `${year}-12-31` && !(last.endedOn && last.endedOn < `${year}-01-01`);
  });

/** Someone in the family enterprise, as `if.members.list` states an agreement. */
export type MemberAgreement = {
  version: number;
  effectiveFrom: string;
  effectiveTo: string | null;
  evidenceId: string;
  members: { partyId: string; name: string | null; quota: string; representative: boolean }[];
};
/** The agreement in force on a day: the latest version that applies by then. */
export const agreementOn = (agreements: readonly MemberAgreement[], day: string) =>
  agreements
    .filter((agreement) => agreement.effectiveFrom <= day)
    .toSorted((a, b) => a.effectiveFrom.localeCompare(b.effectiveFrom) || a.version - b.version)
    .at(-1) ??
  agreements[0] ??
  null;

/** A name without case, diacritics and the order of its words. */
const nameKey = (name: string) =>
  name
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .split(/[\s-]+/)
    .filter(Boolean)
    .toSorted()
    .join(' ');
/** Whether two names may be one person's: a reason to ask, never an answer. */
export const sameName = (a: string, b: string) => nameKey(a) !== '' && nameKey(a) === nameKey(b);
/** The people whose name another of them has too, by id. */
export function namesakesAmong(people: readonly { id: string; name: string }[]) {
  const byName = Map.groupBy(people, (person) => nameKey(person.name));
  return new Set(
    [...byName.values()].flatMap((group) => (group.length > 1 ? group.map(({ id }) => id) : [])),
  );
}

/** An issue of the engine's single-entry reads (`pfa.fiscalRegister`, `pfa.journal`). */
export type RegisterIssue = {
  code: string;
  severity?: string;
  message: string;
  entryId?: string;
  details?: Record<string, unknown>;
};
/** A question as `questions.ask` takes it. */
export type AskInput = {
  kind: string;
  subject: { kind: string; id: string };
  params: Record<string, unknown>;
};
const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
export function askInput(value: unknown): AskInput | null {
  if (!isRecord(value) || typeof value.kind !== 'string' || !isRecord(value.subject)) return null;
  const { kind, id } = value.subject;
  if (typeof kind !== 'string' || typeof id !== 'string') return null;
  return {
    kind: value.kind,
    subject: { kind, id },
    params: isRecord(value.params) ? value.params : {},
  };
}

/** Whether a question is about a fact of the year people state, which has a form of its own. */
export const isStatedKind = (kind: string): kind is StatedKind =>
  (statedKindIds as readonly string[]).includes(kind);

/** What ends an issue: a fact of the year to state, another question, or the screen that holds it. */
export type IssueStep =
  | { kind: 'fact'; question: AskInput; wage: boolean }
  | { kind: 'ask'; question: AskInput }
  | { kind: 'adjustment' }
  | { kind: 'entry'; entryId: string }
  | { kind: 'asset'; assetId: string }
  | { kind: 'section'; section: 'activity' | 'settings' | 'registers' };

/** Issues settled by an item outside receipts and payments. */
const adjusted = new Set(['PIT_ASSET_DISPOSED', 'PIT_LAND_SOLD', 'PIT_NONCASH_SETTLEMENT']);
const sectionSteps: Record<string, 'activity' | 'settings'> = {
  INCOME_SOURCE: 'activity',
  PIT_NORMA_MIXED: 'activity',
  PIT_NORMA_REAL_REQUIRED: 'activity',
  PIT_IF_SOURCES: 'activity',
  CAS_STATUS_UNSTATED: 'settings',
  CASS_EXCEPTION_UNSTATED: 'settings',
};

/** The step that ends an issue; null when its message is all there is to say. */
export function issueStep(issue: RegisterIssue): IssueStep | null {
  const details = issue.details ?? {};
  const question = askInput(details.question);
  if (question)
    return isStatedKind(question.kind)
      ? // The minimum wage is asked for with the norm it limits.
        { kind: 'fact', question, wage: issue.code === 'PIT_NORM_WAGE' }
      : { kind: 'ask', question };
  if (typeof details.assetId === 'string') return { kind: 'asset', assetId: details.assetId };
  if (issue.code === 'PIT_ASSETS_UNCARDED') return { kind: 'asset', assetId: '' };
  if (adjusted.has(issue.code)) return { kind: 'adjustment' };
  const section = sectionSteps[issue.code];
  if (section) return { kind: 'section', section };
  if (issue.code.startsWith('ENTERPRISE_') || issue.code.startsWith('PIT_IF_MEMBERS'))
    return { kind: 'section', section: 'activity' };
  const entryId = issue.entryId ?? details.entryId;
  return typeof entryId === 'string' ? { kind: 'entry', entryId } : null;
}

/** An authorization's preview without its notices, and the notices with the question each asks. */
export function previewNotices(preview: unknown) {
  if (!isRecord(preview)) return { notices: [], rest: preview };
  const { notices, ...rest } = preview;
  // What stops the authorization and was already said while preparing is shown once.
  const told = new Set(
    Array.isArray(notices) ? notices.map((notice) => isRecord(notice) && notice.message) : [],
  );
  if (Array.isArray(rest.findings) && rest.findings.length) {
    const left = rest.findings.filter(
      (finding) => !isRecord(finding) || !told.has(finding.message as string),
    );
    if (left.length) rest.findings = left;
    else delete rest.findings;
  }
  return {
    notices: Array.isArray(notices)
      ? notices.flatMap((notice) =>
          isRecord(notice) && typeof notice.message === 'string'
            ? [
                {
                  message: notice.message,
                  question: askInput(isRecord(notice.details) ? notice.details.question : null),
                },
              ]
            : [],
        )
      : [],
    rest,
  };
}

/** The questions about a VAT return filed outside the engine: a finding that names one is answered
 * beside it. */
const answeredInPlace = new Set(['obligation.filed', 'vat.filedContent']);
export function questionInPlace(details: unknown): AskInput | null {
  const question = askInput(isRecord(details) ? details.question : null);
  return question && answeredInPlace.has(question.kind) ? question : null;
}

/** The questions of a refused preparation, each once. */
export function problemQuestions(details: unknown): AskInput[] {
  const problems = isRecord(details) && Array.isArray(details.problems) ? details.problems : [];
  const found = new Map<string, AskInput>();
  for (const problem of problems) {
    const question = questionInPlace(isRecord(problem) ? problem.details : null);
    if (question) found.set(`${question.kind}|${question.subject.id}`, question);
  }
  return [...found.values()];
}

/** What a prepared return says and asks: its notices that name a question answered in place. */
export function askingNotices(artifact: { steps: { state: string; detail: string | null }[] }) {
  const detail = artifact.steps.find((step) => step.state === 'prepared')?.detail;
  if (!detail) return [];
  try {
    return previewNotices(JSON.parse(detail)).notices.flatMap(({ message, question }) => {
      const asked = questionInPlace({ question });
      return asked ? [{ message, question: asked }] : [];
    });
  } catch {
    return [];
  }
}

/** The issues that keep a year from being final first, in the engine's order. */
export const issuesByWeight = (issues: readonly RegisterIssue[]) => [
  ...issues.filter((issue) => issue.severity === 'block'),
  ...issues.filter((issue) => issue.severity !== 'block'),
];

/** What stands for a figure or a name this person may not read: never 0, never an empty place. */
export const hiddenText = 'ascuns';

/** A member as this person may read them; one whose name is withheld by their place. */
export const memberName = (name: string | null, index: number) =>
  name ?? `Membrul ${index + 1} (nume ascuns)`;

export const d212Figures = [
  { key: 'net', label: 'Venit net' },
  { key: 'loss', label: 'Pierdere fiscală' },
  { key: 'tax', label: 'Impozit pe venit' },
  { key: 'cas', label: 'CAS' },
  { key: 'cass', label: 'CASS' },
  { key: 'cassOther', label: 'CASS pentru alte venituri' },
  { key: 'cassOtherWithheld', label: 'CASS reținută pentru alte venituri' },
  { key: 'cassOtherToPay', label: 'CASS de plată pentru alte venituri' },
  { key: 'cassOtherToRecover', label: 'CASS de recuperat pentru alte venituri' },
  { key: 'cassOption', label: 'CASS prin opțiune' },
] as const;
type FigureKey = (typeof d212Figures)[number]['key'];

/** What a prepared D212 declares, from the summary its first step keeps. */
export type D212Summary = Record<FigureKey, string | null> & {
  structure: string | null;
  /** Whether ANAF publishes a validator for the year's structure. */
  validator: boolean;
  partyId: string | null;
  /** The holder's personal data is withheld from this person. */
  redacted: boolean;
  /** The figures withheld: null, though the return has them. */
  hidden: readonly FigureKey[];
  /** The figures of other income a summary written before they were kept does not give. */
  unlisted: readonly FigureKey[];
  notes: { code: string; message: string }[];
};
const text = (value: unknown) => (typeof value === 'string' ? value : null);
const messages = (value: unknown) =>
  Array.isArray(value)
    ? value.flatMap((item) =>
        isRecord(item) && typeof item.message === 'string'
          ? [{ code: String(item.code ?? ''), message: item.message }]
          : [],
      )
    : [];
/** Every return has these, so a null one is withheld. */
const always: readonly FigureKey[] = ['tax', 'cas', 'cass'];
const ofOther: readonly FigureKey[] = ['cassOtherWithheld', 'cassOtherToPay', 'cassOtherToRecover'];
export function d212Summary(artifact: {
  steps: { state: string; detail: string | null }[];
}): D212Summary | null {
  const detail = artifact.steps.find((step) => step.state === 'prepared')?.detail;
  if (!detail) return null;
  try {
    const value: unknown = JSON.parse(detail);
    if (!isRecord(value)) return null;
    const redacted = value.redacted === true;
    const declares = Array.isArray(value.declared) && value.declared.length > 0;
    const figures = Object.fromEntries(
      d212Figures.map(({ key }) => [key, text(value[key])]),
    ) as Record<FigureKey, string | null>;
    return {
      ...figures,
      structure: text(value.structure),
      validator: typeof value.validator === 'string',
      partyId: isRecord(value.member) ? text(value.member.partyId) : null,
      redacted,
      hidden: redacted
        ? // With the contributions withheld, so is whether there was other income; the option for
          // CASS is withheld on its own too.
          [
            ...(value.cas === null ? [...always, 'cassOther' as const, ...ofOther] : []),
            'cassOption' as const,
          ].filter((key) => (value[key] ?? null) === null)
        : [],
      unlisted: declares
        ? (['cassOther', ...ofOther] as const).filter(
            (key) => value[key] === undefined || (key === 'cassOther' && value[key] === null),
          )
        : [],
      notes: [...messages(value.warnings), ...messages(value.notes)],
    };
  } catch {
    return null;
  }
}

/** A return's figures, beside those of the version before it when there is one. Figures neither
 * version has are left out. One withheld from this person, or not listed by a version, is not known
 * to have changed. */
export function compareD212(later: D212Summary, earlier: D212Summary | null) {
  const known = (summary: D212Summary, key: FigureKey) =>
    !summary.hidden.includes(key) && !summary.unlisted.includes(key);
  const shown = (summary: D212Summary | null, key: FigureKey) =>
    summary?.hidden.includes(key) ? hiddenText : (summary?.[key] ?? null);
  return d212Figures
    .map(({ key, label }) => ({
      key,
      label,
      after: shown(later, key),
      before: shown(earlier, key),
      changed:
        earlier !== null && known(earlier, key) && known(later, key) && earlier[key] !== later[key],
    }))
    .filter((row) => row.after !== null || row.before !== null);
}

/** What a movement of the owner's account is, on the side of the money's direction. */
export type OwnerMoney = 'contribution' | 'withdrawal' | 'own_contributions' | 'own_income_tax';
export const ownerMoneyLabels: Record<OwnerMoney, string> = {
  contribution: 'Bani puși de titular',
  withdrawal: 'Bani retrași de titular',
  own_contributions: 'CAS și CASS ale titularului',
  own_income_tax: 'Impozitul pe venit al titularului',
};
export const ownerMoneyChoices = (received: boolean): OwnerMoney[] =>
  received ? ['contribution'] : ['withdrawal', 'own_contributions', 'own_income_tax'];

/** The owner's money as `bank.settle` opens it on 4551. */
export const ownerOpen = (choice: OwnerMoney, partyId: string, amount: string) => ({
  account: '4551' as const,
  partyId,
  amount,
  ...(choice === 'own_contributions' || choice === 'own_income_tax' ? { purpose: choice } : {}),
});
