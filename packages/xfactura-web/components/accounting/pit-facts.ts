/*
 * What people state about a year of a PFA, an II or an IF (`pfa.facts`), as the screens show it
 * and as the engine takes it back. Each fact is the answer to one question; one that holds a list
 * (losses, adjustments, other income) is stated entry by entry here, and sent back whole.
 */

import {
  statedAbout,
  type AdjustmentsFact,
  type AmountFact,
  type AttributionFact,
  type ChoicesFact,
  type EurRateFact,
  type IncomeFact,
  type LossesFact,
  type MemberFact,
  type NormFact,
  type StatedKind,
} from 'xfactura-core/ro/pit';
import { isStatedKind, type AskInput, type EntityForm } from './pfa-model';

/** What a fact is about: its kind, the year, and the activity or the member. */
export type FactAbout = {
  kind: StatedKind;
  year: number;
  sourceId: string | null;
  partyId: string | null;
};

/** A fact as `pfa.facts` reads it. */
export type StatedFact = {
  kind: StatedKind;
  subject: { kind: string; id: string };
  sourceId: string | null;
  partyId: string | null;
  questionId: string;
  /** Null with `redacted` for who may not read it. */
  value: unknown;
  redacted?: true;
  evidenceId: string;
  answeredBy: string;
  at: string;
  versions: number;
};
export type FactsRead = { year: number; form: string; items: StatedFact[] };

const subjectKinds: Record<StatedKind, 'year' | 'sourceYear' | 'memberYear'> = {
  'pit.eurRate': 'year',
  'pit.norm': 'sourceYear',
  'pit.gross': 'sourceYear',
  'pit.losses': 'sourceYear',
  'pit.adjustments': 'year',
  'pit.attribution': 'year',
  'pit.income': 'year',
  'pit.choices': 'year',
  'pit.member': 'memberYear',
};
export const factSubject = ({ kind, year, sourceId, partyId }: FactAbout) => ({
  kind: subjectKinds[kind],
  id: [year, sourceId, partyId].filter((part) => part !== null).join('/'),
});
/** What a question about the year is about; null for any other question. */
export function factAbout({ kind, subject }: Pick<AskInput, 'kind' | 'subject'>): FactAbout | null {
  if (!isStatedKind(kind)) return null;
  const about = statedAbout(kind, subject);
  return about && { kind, ...about };
}
export const factOf = (facts: readonly StatedFact[], about: FactAbout) =>
  facts.find((fact) => fact.kind === about.kind && fact.subject.id === factSubject(about).id) ??
  null;

export type Loss = LossesFact['losses'][number];
type Adjustment = AdjustmentsFact['items'][number];
type Account = AttributionFact['accounts'][number];
type Shared = AttributionFact['shared'][number];
type Declared = IncomeFact['declared'][number];
type Status = NonNullable<IncomeFact['status']>;

/** One thing a fact states, as a line shows it and a form takes it. */
export type FactEntry =
  | { kind: 'norm'; value: NormFact }
  | { kind: 'gross'; value: AmountFact }
  | { kind: 'rate'; value: EurRateFact }
  /** One document holds every loss, and every account's activity. */
  | { kind: 'loss'; value: Loss; evidenceId: string }
  | { kind: 'noLoss'; evidenceId: string }
  | { kind: 'adjustment'; value: Adjustment }
  | { kind: 'account'; value: Account; evidenceId: string }
  | { kind: 'shared'; value: Shared }
  /** `status` is said once for all the intellectual property of the year. */
  | { kind: 'declared'; value: Declared; status?: Status }
  | { kind: 'other'; value: AmountFact }
  | { kind: 'choices'; value: ChoicesFact }
  | { kind: 'member'; value: MemberFact };
export type EntryKind = FactEntry['kind'];

export const entryLabels: Record<EntryKind, string> = {
  norm: 'Norma de venit',
  gross: 'Venitul brut',
  rate: 'Cursul mediu BNR',
  loss: 'Pierdere din anii anteriori',
  noLoss: 'Nicio pierdere de recuperat',
  adjustment: 'Ajustare',
  account: 'Contul unei activități',
  shared: 'Cont folosit de mai multe activități',
  declared: 'Alt venit al titularului',
  other: 'Toate celelalte activități independente',
  choices: 'Opțiunile pentru CAS și CASS',
  member: 'Situația membrului pentru CAS și CASS',
};
export const adjustmentLabels: Record<Adjustment['kind'], string> = {
  in_kind: 'Venituri în natură',
  withdrawn_assets: 'Bunuri trecute în patrimoniul personal',
  forgiven_debts: 'Datorii anulate sau scutite',
  undepreciated_sold: 'Valoarea rămasă a bunurilor vândute',
};
export const declaredLabels: Record<Declared['kind'], string> = {
  rent: 'Chirii',
  investment: 'Investiții (dobânzi, câștiguri)',
  dividends: 'Dividende',
  intellectual_property: 'Drepturi de proprietate intelectuală',
};
export const cassSituations = [
  { id: 'none', label: 'Fără opțiune' },
  { id: 'B', label: 'După o pierdere fiscală' },
  { id: 'C', label: 'După un venit net zero' },
];
export const casStatuses = [
  { id: 'liable', label: 'Datorează CAS' },
  { id: 'pensioner', label: 'Pensionar' },
  { id: 'own_system', label: 'Asigurat într-un sistem propriu de pensii' },
];
export const cassExceptions = [
  { id: 'none', label: 'Fără excepție de la CASS minimă' },
  { id: 'salary', label: 'Exceptat: salarii de cel puțin 6 salarii minime' },
  { id: 'other_income', label: 'Exceptat: alte venituri cu CASS la cel puțin 6 salarii minime' },
  { id: 'pension', label: 'Exceptat: venituri din pensii' },
  { id: 'previous_year', label: 'Exceptat: exceptat sau cu opțiune în anul precedent' },
];

/** The entries each kind of fact is stated by; the first is what its question asks for. */
export const entryKinds: Record<StatedKind, readonly EntryKind[]> = {
  'pit.eurRate': ['rate'],
  'pit.norm': ['norm'],
  'pit.gross': ['gross'],
  'pit.losses': ['loss', 'noLoss'],
  'pit.adjustments': ['adjustment'],
  'pit.attribution': ['account', 'shared'],
  'pit.income': ['declared', 'other'],
  'pit.choices': ['choices'],
  'pit.member': ['member'],
};
export const factKindOf = (kind: EntryKind) =>
  (Object.keys(entryKinds) as StatedKind[]).find((id) => entryKinds[id].includes(kind))!;

/** What a line says when the answer is that there is none. */
export const noneLabels: Partial<Record<StatedKind, string>> = {
  'pit.adjustments': 'Ajustări · nu există',
  'pit.attribution': 'Repartizarea pe activități · niciun cont',
  'pit.income': 'Alte venituri ale titularului · nu există',
  'pit.choices': 'Opțiunile pentru CAS și CASS · niciuna',
};
/** What stays recorded once the last entry of a fact is taken out: the answer that there is none.
 * The engine has no way back to an unanswered question. */
export function lastRemoved(kind: StatedKind, year: number) {
  const kept: Partial<Record<StatedKind, string>> = {
    'pit.losses': `la sfârșitul anului ${year} nu mai era nicio pierdere de recuperat`,
    'pit.adjustments': `în ${year} nu există ajustări`,
    'pit.attribution': `în ${year} niciun cont nu este repartizat pe activități`,
    'pit.income': `în ${year} titularul nu a avut alte venituri`,
    'pit.choices': `pentru ${year} nu există opțiuni pentru CAS și CASS`,
  };
  return [
    `Dacă scoți ultima înregistrare, rămâne declarat că ${kept[kind]}.`,
    'Nu se mai poate reveni la situația în care nu s-a spus nimic.',
    // Losses and attribution have no notice of their own before an authorization.
    ...(kind in noneAnswers
      ? ['Înainte de autorizarea declarației unice nu mai apare niciun avertisment despre asta.']
      : []),
  ].join(' ');
}
/** The answer that there is none, for the facts it needs no document for. */
export const noneAnswers: Partial<Record<StatedKind, { label: string; value: unknown }>> = {
  'pit.adjustments': { label: 'Nu există', value: { items: [] } },
  'pit.income': { label: 'Nu există', value: { declared: [] } },
  'pit.choices': { label: 'Fără opțiuni', value: {} },
};

/** A kind of entry the form offers, with the year its fact is about. */
export type EntrySlot = { kind: EntryKind; year: number };
export const slotId = ({ kind, year }: EntrySlot) => `${kind}:${year}`;
/** The kinds that may be stated for more than one year name theirs. */
export const slotLabel = ({ kind, year }: EntrySlot) =>
  kind === 'rate' || kind === 'gross' ? `${entryLabels[kind]} ${year}` : entryLabels[kind];

/** What can be stated for a year's register: the losses, the gross income and the rate a norm is
 * checked against are those of the year before. */
export function entrySlots(
  form: EntityForm,
  year: number,
  sources: number,
  norm: boolean,
): EntrySlot[] {
  const of = (kinds: readonly EntryKind[], of = year) => kinds.map((kind) => ({ kind, year: of }));
  return [
    ...(norm ? of(['norm']) : []),
    ...of(['loss', 'noLoss'], year - 1),
    ...of(['adjustment']),
    ...(sources > 1 ? of(['account', 'shared']) : []),
    ...of(form === 'if' ? ['member'] : ['declared', 'other', 'choices']),
    ...of(['rate']),
    ...(norm ? of(['rate', 'gross'], year - 1) : []),
  ];
}

/** What a fact states, entry by entry; none for an answer that there is none. */
export function entriesOf(kind: StatedKind, value: unknown): FactEntry[] {
  switch (kind) {
    case 'pit.eurRate':
      return [{ kind: 'rate', value: value as EurRateFact }];
    case 'pit.norm':
      return [{ kind: 'norm', value: value as NormFact }];
    case 'pit.gross':
      return [{ kind: 'gross', value: value as AmountFact }];
    case 'pit.losses': {
      const { losses, evidenceId } = value as LossesFact;
      return losses.length
        ? losses.map((loss) => ({ kind: 'loss', value: loss, evidenceId }))
        : [{ kind: 'noLoss', evidenceId }];
    }
    case 'pit.adjustments':
      return (value as AdjustmentsFact).items.map((item) => ({ kind: 'adjustment', value: item }));
    case 'pit.attribution': {
      const { accounts, shared, evidenceId } = value as AttributionFact;
      return [
        ...accounts.map((item): FactEntry => ({ kind: 'account', value: item, evidenceId })),
        ...shared.map((item): FactEntry => ({ kind: 'shared', value: item })),
      ];
    }
    case 'pit.income': {
      const { declared, activities, status } = value as IncomeFact;
      return [
        ...declared.map((item): FactEntry => ({
          kind: 'declared',
          value: item,
          ...(item.kind === 'intellectual_property' && status ? { status } : {}),
        })),
        ...(activities ? [{ kind: 'other', value: activities } as const] : []),
      ];
    }
    case 'pit.choices': {
      const choices = value as ChoicesFact;
      return choices.casIncome === undefined && !choices.cassOption
        ? []
        : [{ kind: 'choices', value: choices }];
    }
    case 'pit.member':
      return [{ kind: 'member', value: value as MemberFact }];
  }
}

const same = (a: unknown, b: unknown): boolean => {
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return a === b;
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
  return [...keys].every((key) => same(left[key], right[key]));
};

/** Whether two entries of a list state the same thing, so the later one takes the earlier's place. */
function replaces(added: FactEntry, held: FactEntry) {
  if (added.kind === 'loss' && held.kind === 'loss') return added.value.year === held.value.year;
  if (
    (added.kind === 'account' || added.kind === 'shared') &&
    (held.kind === 'account' || held.kind === 'shared')
  )
    return added.value.match === held.value.match;
  return added.kind === held.kind && added.kind === 'other';
}

/** What adding an entry, or moving `corrected` onto it, takes the place of. */
export const replacedBy = (
  kind: StatedKind,
  held: unknown,
  added: FactEntry,
  corrected: FactEntry | null = null,
) =>
  held === null || held === undefined
    ? []
    : entriesOf(kind, held).filter(
        (entry) => replaces(added, entry) && !(corrected && same(entry, corrected)),
      );

/** The losses with those the books give for years the list does not name, under its document. */
export function withLosses(value: unknown, losses: readonly Loss[], evidenceId: string) {
  const stated = value as LossesFact;
  const missing = losses.filter(({ year }) => !stated.losses.some((loss) => loss.year === year));
  return { losses: [...stated.losses, ...missing], evidenceId };
}

/** The entries as the one answer the engine keeps. `held` is what the fact stated before. */
function answerOf(
  kind: StatedKind,
  entries: readonly FactEntry[],
  held: unknown,
  added?: FactEntry,
) {
  const of = <K extends EntryKind>(wanted: K) =>
    entries.filter((entry): entry is Extract<FactEntry, { kind: K }> => entry.kind === wanted);
  const document = () =>
    added && 'evidenceId' in added
      ? added.evidenceId
      : ((held as { evidenceId?: string } | null)?.evidenceId ??
        (added?.kind === 'shared' ? added.value.evidenceId : ''));
  switch (kind) {
    case 'pit.losses':
      return { losses: of('loss').map(({ value }) => value), evidenceId: document() };
    case 'pit.adjustments':
      return { items: of('adjustment').map(({ value }) => value) };
    case 'pit.attribution':
      return {
        accounts: of('account').map(({ value }) => value),
        shared: of('shared').map(({ value }) => value),
        evidenceId: document(),
      };
    case 'pit.income': {
      const declared = of('declared');
      const [other] = of('other');
      const status =
        added?.kind === 'declared' && added.status
          ? added.status
          : declared.find((entry) => entry.status)?.status;
      return {
        declared: declared.map(({ value }) => value),
        ...(other ? { activities: other.value } : {}),
        ...(status ? { status } : {}),
      };
    }
    case 'pit.choices':
      return of('choices')[0]?.value ?? {};
    default: {
      const [entry] = entries;
      return entry && 'value' in entry ? entry.value : null;
    }
  }
}

/** The kinds of fact that hold several entries; any other is one entry, replaced whole. */
const lists: ReadonlySet<StatedKind> = new Set([
  'pit.losses',
  'pit.adjustments',
  'pit.attribution',
  'pit.income',
]);

export const singleEntry = (kind: StatedKind) => !lists.has(kind);

/**
 * A fact with an entry added, or put in the place of `corrected`. Null when the entry corrected is
 * no longer in it: someone changed the fact in between.
 */
export function withEntry(
  kind: StatedKind,
  held: unknown,
  added: FactEntry,
  corrected: FactEntry | null = null,
) {
  const before = held === null || held === undefined ? [] : entriesOf(kind, held);
  if (corrected && !before.some((entry) => same(entry, corrected))) return null;
  if (!lists.has(kind) || added.kind === 'noLoss') return answerOf(kind, [added], held, added);
  const at = corrected ? before.findIndex((entry) => same(entry, corrected)) : -1;
  const entries = before.flatMap((entry, index) =>
    index === at ? [added] : replaces(added, entry) ? [] : [entry],
  );
  return answerOf(kind, at < 0 ? [...entries, added] : entries, held, added);
}

/** Whether an entry can be taken out: a norm, a rate, a gross income or a member's situation is
 * only corrected, as the engine keeps no answer that takes one back. */
export const removable = (kind: EntryKind) =>
  !['norm', 'rate', 'gross', 'member', 'noLoss'].includes(kind);
/** A fact without an entry; null when the entry is no longer in it. */
export function withoutEntry(kind: StatedKind, held: unknown, removed: FactEntry) {
  const before = entriesOf(kind, held);
  const at = before.findIndex((entry) => same(entry, removed));
  return at < 0
    ? null
    : answerOf(
        kind,
        before.filter((_, index) => index !== at),
        held,
      );
}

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
/** What is wrong with the day a norm was set and the minimum wage of that day; null when nothing
 * is. */
export function normProblem(year: number, setOn: string, wage: string) {
  if (setOn && setOn > `${year}-12-31`)
    return `Data deciziei DGRFP nu poate fi după sfârșitul anului ${year}.`;
  return wage && !/[1-9]/.test(wage) ? 'Salariul minim trebuie să fie mai mare decât zero.' : null;
}
