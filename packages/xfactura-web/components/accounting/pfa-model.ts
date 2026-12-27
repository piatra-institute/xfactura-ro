/*
 * What the screens of a PFA, an II or an IF need to know without a screen: the legal form in the
 * profile, the facts typed for the fiscal register in the shape `pfa.fiscalRegister` takes them,
 * the step that ends each of its issues, and two versions of a D212 side by side. No amount is
 * computed here: every figure is the engine's.
 */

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

/** Someone in the family enterprise, as `if.members.list` states an agreement. */
export type MemberAgreement = {
  version: number;
  effectiveFrom: string;
  effectiveTo: string | null;
  evidenceId: string;
  members: { partyId: string; name: string; quota: string; representative: boolean }[];
};
/** The agreement in force on a day: the latest version that applies by then. */
export const agreementOn = (agreements: readonly MemberAgreement[], day: string) =>
  agreements
    .filter((agreement) => agreement.effectiveFrom <= day)
    .toSorted((a, b) => a.effectiveFrom.localeCompare(b.effectiveFrom) || a.version - b.version)
    .at(-1) ??
  agreements[0] ??
  null;

const percentText = (text: string) => text.trim().replace(/\s*%$/, '').replace(',', '.');
/** `33,5` as the engine writes a share of a whole (`33.5`), at most 100; null when it is not one. */
export function percentInput(text: string) {
  const value = percentText(text);
  return /^(100(\.0{1,2})?|[1-9]?\d(\.\d{1,2})?)$/.test(value) ? value : null;
}
/** A coefficient or a first year's deduction as the engine writes it: a percent below 100. */
export function coefficientInput(text: string) {
  const value = percentText(text);
  return /^(0|[1-9]\d?)(\.\d{1,2})?$/.test(value) ? value : null;
}
/** What is wrong with a coefficient and the criterion it comes from, one without the other
 * included; null when nothing is. */
export function coefficientProblem(name: 'majorare' | 'reducere', text: string, criterion: string) {
  const of = name === 'majorare' ? 'majorării' : 'reducerii';
  if (text.trim() && coefficientInput(text) === null)
    return `Scrie procentul ${of} ca 10 sau 12,5.`;
  if (text.trim() && !criterion) return `Alege criteriul ${of}.`;
  return !text.trim() && criterion ? `Completează procentul ${of}.` : null;
}
/** An exchange rate as the engine writes it, at most four decimals. */
export function rateInput(text: string) {
  const value = text.trim().replace(',', '.');
  return /^\d{1,3}\.\d{1,4}$/.test(value) ? value : null;
}

/** What the person tells the fiscal register besides the books, one item at a time. */
export type RegisterItem = { id: string } & (
  | {
      kind: 'norm';
      sourceId: string;
      norm: string;
      increasePercent?: string;
      increaseCriterion?: string;
      reductionPercent?: string;
      reductionCriterion?: string;
      setOn?: string;
      evidenceId: string;
    }
  | { kind: 'loss'; sourceId: string; year: number; amount: string; evidenceId: string }
  | {
      kind: 'adjustment';
      sourceId: string;
      adjustment: AdjustmentKind;
      amount: string;
      description: string;
      evidenceId: string;
    }
  | { kind: 'account'; match: string; sourceId: string; evidenceId: string }
  | {
      kind: 'shared';
      match: string;
      /** Null shares the account by each activity's gross income. */
      shares: { sourceId: string; percent: string }[] | null;
      evidenceId: string;
    }
  | {
      kind: 'declared';
      income: DeclaredKind;
      amount: string;
      cassWithheld: string;
      taxSettled: boolean;
      description: string;
      evidenceId: string;
      /** Only with intellectual property: salaries or a pension that year. */
      salaries?: boolean;
      pension?: boolean;
    }
  | { kind: 'other'; amount: string; evidenceId: string }
  | { kind: 'casIncome'; amount: string }
  | { kind: 'rate'; rate: string; evidenceId: string }
  | { kind: 'previousRate'; rate: string; evidenceId: string }
  | { kind: 'previousGross'; sourceId: string; amount: string; evidenceId: string }
);
export type RegisterItemKind = RegisterItem['kind'];
export type AdjustmentKind =
  'in_kind' | 'withdrawn_assets' | 'forgiven_debts' | 'undepreciated_sold';
export type DeclaredKind = 'rent' | 'investment' | 'dividends' | 'intellectual_property';

export const adjustmentLabels: Record<AdjustmentKind, string> = {
  in_kind: 'Venituri în natură',
  withdrawn_assets: 'Bunuri trecute în patrimoniul personal',
  forgiven_debts: 'Datorii anulate sau scutite',
  undepreciated_sold: 'Valoarea rămasă a bunurilor vândute',
};
export const declaredLabels: Record<DeclaredKind, string> = {
  rent: 'Chirii',
  investment: 'Investiții (dobânzi, câștiguri)',
  dividends: 'Dividende',
  intellectual_property: 'Drepturi de proprietate intelectuală',
};
export const itemKindLabels: Record<RegisterItemKind, string> = {
  norm: 'Norma de venit',
  loss: 'Pierdere din anii anteriori',
  adjustment: 'Ajustare',
  account: 'Contul unei activități',
  shared: 'Cont folosit de mai multe activități',
  declared: 'Alt venit al titularului',
  other: 'Alte activități independente',
  casIncome: 'Venitul ales pentru CAS',
  rate: 'Cursul mediu BNR al anului',
  previousRate: 'Cursul mediu BNR al anului precedent',
  previousGross: 'Venitul brut din anul precedent',
};
/** Facts of the person, not of a family enterprise. */
const personal: ReadonlySet<RegisterItemKind> = new Set(['declared', 'other', 'casIncome']);
/** Facts the engine takes once a year; adding one again replaces it. */
const single: ReadonlySet<RegisterItemKind> = new Set([
  'other',
  'casIncome',
  'rate',
  'previousRate',
]);
/** Facts that make sense only with several activities in the year. */
const several: ReadonlySet<RegisterItemKind> = new Set(['account', 'shared']);
/** Facts only an activity on a norm needs. */
const normed: ReadonlySet<RegisterItemKind> = new Set(['norm', 'previousRate', 'previousGross']);

/** The kinds of facts the form offers for the year. */
export function itemKinds(form: EntityForm, sources: number, norm: boolean) {
  return (Object.keys(itemKindLabels) as RegisterItemKind[]).filter(
    (kind) =>
      (form !== 'if' || !personal.has(kind)) &&
      (sources > 1 || !several.has(kind)) &&
      (norm || !normed.has(kind)),
  );
}

/** Whether two items state the same fact, so the later one replaces the earlier. */
function sameFact(a: RegisterItem, b: RegisterItem) {
  if (a.kind !== b.kind) return false;
  if (single.has(a.kind)) return true;
  if (a.kind === 'norm' && b.kind === 'norm') return a.sourceId === b.sourceId;
  if (a.kind === 'previousGross' && b.kind === 'previousGross') return a.sourceId === b.sourceId;
  if (a.kind === 'loss' && b.kind === 'loss') return a.sourceId === b.sourceId && a.year === b.year;
  if (a.kind === 'account' && b.kind === 'account') return a.match === b.match;
  if (a.kind === 'shared' && b.kind === 'shared') return a.match === b.match;
  return false;
}
/** What the engine takes once for several items follows the last one typed: the document of the
 * accounts' attribution, and whether the holder had salaries or a pension. */
function shareFacts(item: RegisterItem, added: RegisterItem): RegisterItem {
  if (item.kind === 'account' && added.kind === 'account')
    return { ...item, evidenceId: added.evidenceId };
  if (
    item.kind === 'declared' &&
    added.kind === 'declared' &&
    item.salaries !== undefined &&
    added.salaries !== undefined
  )
    return { ...item, salaries: added.salaries, pension: added.pension };
  return item;
}
export const withItem = (items: readonly RegisterItem[], added: RegisterItem) => [
  ...items
    .filter((item) => item.id !== added.id && !sameFact(item, added))
    .map((item) => shareFacts(item, added)),
  added,
];

/** Values kept by key while the page is open, never in the browser's storage. */
function sessionStore<T>(empty: T) {
  const kept = new Map<string, T>();
  const listeners = new Set<() => void>();
  const told = () => {
    for (const listener of listeners) listener();
  };
  return {
    read: (key: string) => kept.get(key) ?? empty,
    write: (key: string, value: T) => {
      kept.set(key, value);
      told();
    },
    clear: () => {
      kept.clear();
      told();
    },
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

/**
 * What each person typed for a company's year: the register and the D212 read the same facts. The
 * engine takes them with each reading and keeps them only in a prepared return.
 */
export const typedItems = {
  key: (personId: string, companyId: string, year: number) =>
    JSON.stringify([personId, companyId, year]),
  ...sessionStore<readonly RegisterItem[]>([]),
};

/** The partner a person confirmed, or created here, as a company's holder of that name. */
export const holderLinks = {
  key: (personId: string, companyId: string) => JSON.stringify([personId, companyId]),
  ...sessionStore<{ name: string; partyId: string } | null>(null),
};

/** Signing out forgets what the person typed and confirmed. */
export function clearSession() {
  typedItems.clear();
  holderLinks.clear();
}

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

const ofKind = <K extends RegisterItemKind>(items: readonly RegisterItem[], kind: K) =>
  items.filter((item): item is Extract<RegisterItem, { kind: K }> => item.kind === kind);

/** The items as `pfa.fiscalRegister` takes them, without the year (`declarations.prepare` for the
 * D212 takes the same under `register`). The engine takes one document for the whole attribution
 * and one answer about salaries and pension; `withItem` keeps those the same on every item. */
export function registerInput(items: readonly RegisterItem[]) {
  const of = <K extends RegisterItemKind>(kind: K) => ofKind(items, kind);
  const input: Record<string, unknown> = {};
  const norms = of('norm').map(({ id: _, kind: _kind, ...norm }) => norm);
  if (norms.length) input.norms = norms;
  const losses = of('loss').map(({ id: _, kind: _kind, ...loss }) => loss);
  if (losses.length) input.openingLosses = losses;
  const adjustments = of('adjustment').map(({ sourceId, adjustment, amount, ...rest }) => ({
    sourceId,
    kind: adjustment,
    amount,
    description: rest.description,
    evidenceId: rest.evidenceId,
  }));
  if (adjustments.length) input.adjustments = adjustments;
  const accounts = of('account');
  const shared = of('shared');
  const cited = accounts[0] ?? shared[0];
  if (cited)
    input.attribution = {
      accounts: accounts.map(({ match, sourceId }) => ({ match, sourceId })),
      shared: shared.map(({ match, shares, evidenceId }) => ({
        match,
        key: shares ? { kind: 'fixed', shares } : { kind: 'gross' },
        evidenceId,
      })),
      evidenceId: cited.evidenceId,
    };
  const declared = of('declared');
  if (declared.length)
    input.declaredIncome = declared.map((item) => ({
      kind: item.income,
      amount: item.amount,
      cassWithheld: item.cassWithheld,
      taxSettled: item.taxSettled,
      description: item.description,
      evidenceId: item.evidenceId,
    }));
  const status = declared.findLast((item) => item.salaries !== undefined);
  if (status)
    input.otherStatus = { salaries: status.salaries === true, pension: status.pension === true };
  const [other] = of('other');
  if (other) input.otherIncome = { amount: other.amount, evidenceId: other.evidenceId };
  const [cas] = of('casIncome');
  if (cas) input.casIncome = cas.amount;
  const [rate] = of('rate');
  if (rate) input.eurAnnualRate = { rate: rate.rate, evidenceId: rate.evidenceId };
  const [previous] = of('previousRate');
  if (previous)
    input.previousEurAnnualRate = { rate: previous.rate, evidenceId: previous.evidenceId };
  const gross = of('previousGross').map(({ sourceId, amount, evidenceId }) => ({
    sourceId,
    amount,
    evidenceId,
  }));
  if (gross.length) input.previousGross = gross;
  return input;
}

/** The items the engine's refusal names, by the paths of `registerInput` (`norms.0.norm`). */
export function refusedItems(items: readonly RegisterItem[], paths: readonly string[]) {
  const lists: Record<string, RegisterItemKind> = {
    norms: 'norm',
    openingLosses: 'loss',
    adjustments: 'adjustment',
    declaredIncome: 'declared',
    previousGross: 'previousGross',
    otherIncome: 'other',
    casIncome: 'casIncome',
    eurAnnualRate: 'rate',
    previousEurAnnualRate: 'previousRate',
  };
  const refused = paths.flatMap((path): RegisterItem[] => {
    const [field = '', at, place] = path.split('.');
    if (field === 'attribution') {
      if (at === 'accounts')
        return ofKind(items, 'account').slice(Number(place), Number(place) + 1);
      if (at === 'shared') return ofKind(items, 'shared').slice(Number(place), Number(place) + 1);
      return [...ofKind(items, 'account'), ...ofKind(items, 'shared')];
    }
    if (field === 'otherStatus')
      return ofKind(items, 'declared').filter((item) => item.salaries !== undefined);
    const kind = lists[field];
    if (!kind) return [];
    const own = ofKind(items, kind);
    return at !== undefined && /^\d+$/.test(at) ? own.slice(Number(at), Number(at) + 1) : own;
  });
  return items.filter((item) => refused.includes(item));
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

/** What ends an issue: a question to answer, a fact to type here, or the screen that holds it. */
export type IssueStep =
  | { kind: 'ask'; question: AskInput }
  | { kind: 'item'; item: RegisterItemKind }
  | { kind: 'entry'; entryId: string }
  | { kind: 'asset'; assetId: string }
  | { kind: 'section'; section: 'activity' | 'settings' | 'registers' };

const itemSteps: Record<string, RegisterItemKind> = {
  PIT_NORM_MISSING: 'norm',
  PIT_NORM_SET_DATE: 'norm',
  PIT_NORMA_PREVIOUS_GROSS: 'previousGross',
  PIT_SOURCE_UNATTRIBUTED: 'account',
  PIT_ASSET_DISPOSED: 'adjustment',
  PIT_LAND_SOLD: 'adjustment',
  PIT_NONCASH_SETTLEMENT: 'adjustment',
  PIT_IP_STATUS: 'declared',
};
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
  if (question) return { kind: 'ask', question };
  if (typeof details.assetId === 'string') return { kind: 'asset', assetId: details.assetId };
  if (issue.code === 'PIT_ASSETS_UNCARDED') return { kind: 'asset', assetId: '' };
  // The rate is this year's as an information and last year's when it blocks a norm.
  if (issue.code === 'PIT_EUR_RATE')
    return { kind: 'item', item: issue.severity === 'block' ? 'previousRate' : 'rate' };
  const item = itemSteps[issue.code];
  if (item) return { kind: 'item', item };
  const section = sectionSteps[issue.code];
  if (section) return { kind: 'section', section };
  if (issue.code.startsWith('ENTERPRISE_') || issue.code.startsWith('PIT_IF_MEMBERS'))
    return { kind: 'section', section: 'activity' };
  const entryId = issue.entryId ?? details.entryId;
  return typeof entryId === 'string' ? { kind: 'entry', entryId } : null;
}

/** The issues that keep a year from being final first, in the engine's order. */
export const issuesByWeight = (issues: readonly RegisterIssue[]) => [
  ...issues.filter((issue) => issue.severity === 'block'),
  ...issues.filter((issue) => issue.severity !== 'block'),
];

/** What a prepared D212 declares, from the summary its first step keeps. */
export type D212Summary = {
  structure: string | null;
  /** Whether ANAF publishes a validator for the year's structure. */
  validator: boolean;
  partyId: string | null;
  net: string | null;
  loss: string | null;
  cas: string | null;
  cass: string | null;
  tax: string | null;
  cassOption: string | null;
  /** CASS on the holder's other income, where the engine gives it. */
  cassOther: string | null;
  /** Other income is declared and the summary does not give its CASS. */
  cassOtherUnlisted: boolean;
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
export function d212Summary(artifact: {
  steps: { state: string; detail: string | null }[];
}): D212Summary | null {
  const detail = artifact.steps.find((step) => step.state === 'prepared')?.detail;
  if (!detail) return null;
  try {
    const value: unknown = JSON.parse(detail);
    if (!isRecord(value)) return null;
    return {
      structure: text(value.structure),
      validator: typeof value.validator === 'string',
      partyId: isRecord(value.member) ? text(value.member.partyId) : null,
      net: text(value.net),
      loss: text(value.loss),
      cas: text(value.cas),
      cass: text(value.cass),
      tax: text(value.tax),
      cassOption: text(value.cassOption),
      cassOther: text(value.cassOther),
      cassOtherUnlisted:
        text(value.cassOther) === null &&
        Array.isArray(value.declared) &&
        value.declared.length > 0,
      notes: [...messages(value.warnings), ...messages(value.notes)],
    };
  } catch {
    return null;
  }
}

export const d212Figures = [
  { key: 'net', label: 'Venit net' },
  { key: 'loss', label: 'Pierdere fiscală' },
  { key: 'tax', label: 'Impozit pe venit' },
  { key: 'cas', label: 'CAS' },
  { key: 'cass', label: 'CASS' },
  { key: 'cassOther', label: 'CASS pentru alte venituri' },
  { key: 'cassOption', label: 'CASS prin opțiune' },
] as const;

/** A return's figures, beside those of the version before it when there is one. Figures neither
 * version has are left out. */
export function compareD212(later: D212Summary, earlier: D212Summary | null) {
  return d212Figures
    .map(({ key, label }) => ({
      key,
      label,
      after: later[key],
      before: earlier?.[key] ?? null,
      // A figure one of the two summaries does not list is not known to have changed.
      changed:
        earlier !== null &&
        earlier[key] !== later[key] &&
        !(key === 'cassOther' && (earlier.cassOtherUnlisted || later.cassOtherUnlisted)),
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
