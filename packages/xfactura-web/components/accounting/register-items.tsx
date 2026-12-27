'use client';

import { useState, type FormEvent } from 'react';
import { normCriteria } from 'xfactura-core/ro/declarations/d212';
import type { ChoicesFact } from 'xfactura-core/ro/pit';
import { useIncomeSources, useReturnPeople, type ReturnPerson } from './activity';
import { EvidenceField, useEvidenceChoice } from './evidence-field';
import { formatDate, formatMoney } from './format';
import {
  hiddenText,
  memberName,
  sourcesOfYear,
  type AskInput,
  type IncomeSource,
} from './pfa-model';
import {
  adjustmentLabels,
  casStatuses,
  cassExceptions,
  cassSituations,
  coefficientInput,
  coefficientProblem,
  declaredLabels,
  entriesOf,
  entryKinds,
  entryLabels,
  entrySlots,
  factAbout,
  factKindOf,
  factOf,
  factSubject,
  lastRemoved,
  noneAnswers,
  noneLabels,
  normProblem,
  percentInput,
  rateInput,
  removable,
  replacedBy,
  singleEntry,
  slotId,
  slotLabel,
  withEntry,
  withLosses,
  withoutEntry,
  type EntrySlot,
  type FactAbout,
  type FactEntry,
  type FactsRead,
  type Loss,
  type StatedFact,
} from './pit-facts';
import { questionLabels } from './question-schema';
import { accountOptions, useAccounts } from './reference-data';
import {
  Button,
  ComboBox,
  DateField,
  Dialog,
  IconButton,
  MoneyField,
  NumberField,
  Select,
  TextField,
  icons,
} from './ui';
import { failure } from './register-common';
import { useAccountingData } from './use-data';
import { useWorkspace } from './workspace';

/** What people stated about a year. */
export function useFacts(year: number, enabled = true) {
  const { can } = useWorkspace();
  return useAccountingData<FactsRead>('pfa.facts', { year }, enabled && can('pfa.facts'));
}

const changed = 'Datele s-au schimbat între timp. Închide, verifică-le și încearcă din nou.';

/**
 * States a fact: what is held is read again, changed by `change`, and sent back whole as the answer
 * to the fact's question. `change` gives null when what it was made for is no longer held.
 */
function useStateFact() {
  const { invoke, act, refresh } = useWorkspace();
  return (
    about: FactAbout,
    name: string | null,
    change: (held: StatedFact | null) => unknown,
    onError: (message: string) => void,
  ) =>
    act(
      async () => {
        const read = await invoke<FactsRead>('pfa.facts', { year: about.year });
        const held = factOf(read.items, about);
        if (held?.redacted) throw new Error('Datele acestea sunt ascunse pentru rolul tău.');
        const value = await change(held);
        if (value === null) {
          refresh();
          throw new Error(changed);
        }
        const asked = await invoke<{ id: string }>('questions.ask', {
          kind: about.kind,
          subject: factSubject(about),
          params: name && (about.sourceId || about.partyId) ? { name } : {},
        });
        await invoke('questions.answer', { questionId: asked.id, value });
      },
      'Datele au fost înregistrate.',
      (reason) => onError(failure(reason, 'Datele nu au putut fi înregistrate.')),
    );
}

const nameOf = (sources: readonly IncomeSource[], id: string) =>
  sources.find((source) => source.sourceId === id)?.versions.at(-1)?.name ?? 'Activitate';
const personName = (people: readonly ReturnPerson[], id: string) => {
  const at = people.findIndex((person) => person.partyId === id);
  return at < 0 ? 'Membru' : memberName(people[at]!.name, at);
};
/** Whom or what a fact is about, as its question names it. */
const aboutName = (
  about: Pick<FactAbout, 'sourceId' | 'partyId'>,
  sources: readonly IncomeSource[],
  people: readonly ReturnPerson[],
) =>
  about.partyId
    ? (people.find((person) => person.partyId === about.partyId)?.name ?? null)
    : about.sourceId
      ? nameOf(sources, about.sourceId)
      : null;
const percentText = (value: string) => `${value.replace('.', ',')}%`;
const labelOf = (options: readonly { id: string; label: string }[], id: string) =>
  options.find((option) => option.id === id)?.label ?? id;
const choicesText = ({ casIncome, cassOption }: ChoicesFact) => [
  casIncome ? `CAS la ${formatMoney(casIncome)}` : null,
  cassOption
    ? `CASS prin opțiune, ${labelOf(cassSituations, cassOption.situation).toLowerCase()}`
    : null,
];

/** An entry in one line: what it is about, then its figure. */
function describe(entry: FactEntry, sources: readonly IncomeSource[]) {
  switch (entry.kind) {
    case 'norm': {
      const { norm, increasePercent, reductionPercent, setOn, minimumWage } = entry.value;
      return {
        about: [
          increasePercent ? `majorare ${percentText(increasePercent)}` : null,
          reductionPercent ? `reducere ${percentText(reductionPercent)}` : null,
          setOn ? `din ${formatDate(setOn)}` : null,
          minimumWage ? `salariu minim ${formatMoney(minimumWage.amount)}` : null,
        ],
        figure: formatMoney(norm),
      };
    }
    case 'loss':
      return { about: [`din ${entry.value.year}`], figure: formatMoney(entry.value.amount) };
    case 'adjustment':
      return {
        about: [
          adjustmentLabels[entry.value.kind],
          entry.value.description,
          sources.length > 1 ? nameOf(sources, entry.value.sourceId) : null,
        ],
        figure: formatMoney(entry.value.amount),
      };
    case 'account':
      return {
        about: [`Contul ${entry.value.match}`, nameOf(sources, entry.value.sourceId)],
        figure: '',
      };
    case 'shared':
      return {
        about: [
          `Contul ${entry.value.match}`,
          entry.value.key.kind === 'fixed'
            ? entry.value.key.shares
                .map((share) => `${nameOf(sources, share.sourceId)} ${percentText(share.percent)}`)
                .join(', ')
            : 'după venitul brut',
        ],
        figure: '',
      };
    case 'declared':
      return {
        about: [declaredLabels[entry.value.kind], entry.value.description],
        figure: formatMoney(entry.value.amount),
      };
    case 'rate':
      return { about: [], figure: `${entry.value.rate.replace('.', ',')} lei pentru 1 euro` };
    case 'choices':
      return { about: choicesText(entry.value), figure: '' };
    case 'member':
      return {
        about: [
          labelOf(casStatuses, entry.value.casStatus),
          entry.value.casOption ? 'optează pentru CAS' : null,
          labelOf(cassExceptions, entry.value.cassException),
          ...choicesText(entry.value),
        ],
        figure: '',
      };
    case 'noLoss':
      return { about: [], figure: '' };
    default:
      return { about: [], figure: formatMoney(entry.value.amount) };
  }
}

/** Whose or which fact it is, when its entries do not say it themselves. */
const ofWhom = (
  fact: StatedFact,
  sources: readonly IncomeSource[],
  people: readonly ReturnPerson[],
) => [
  fact.partyId ? personName(people, fact.partyId) : null,
  fact.sourceId ? nameOf(sources, fact.sourceId) : null,
];
const yearOf = (fact: StatedFact) => Number(fact.subject.id.slice(0, 4));

/** What is being stated: an entry added or, with `corrected`, put in another's place. */
export type OpenEntry = {
  slot: EntrySlot;
  sourceId?: string | null;
  partyId?: string | null;
  corrected?: FactEntry;
  /** The minimum wage of the day of the norm's decision is what is missing. */
  wage?: boolean;
};
/** The form a question of the engine's leads to. */
export const entryAsked = (question: AskInput, wage = false): OpenEntry | null => {
  const about = factAbout(question);
  return (
    about && {
      slot: { kind: entryKinds[about.kind][0]!, year: about.year },
      sourceId: about.sourceId,
      partyId: about.partyId,
      wage,
    }
  );
};

/** The facts stated, entry by entry, each with its correction. */
function FactLines({
  facts,
  sources,
  people,
  onCorrect,
  onStated,
}: {
  facts: readonly StatedFact[];
  sources: readonly IncomeSource[];
  people: readonly ReturnPerson[];
  onCorrect: (open: OpenEntry) => void;
  /** After a fact was changed. */
  onStated?: () => void;
}) {
  const { can } = useWorkspace();
  const state = useStateFact();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const allowed = can('questions.ask') && can('questions.answer');
  /** The last entry of a fact, asked about before it is taken out. */
  const [last, setLast] = useState<{ fact: StatedFact; entry: FactEntry } | null>(null);
  const remove = async (fact: StatedFact, entry: FactEntry, asked = false) => {
    setBusy(true);
    setProblem('');
    const saved = await state(
      { ...fact, year: yearOf(fact) },
      aboutName(fact, sources, people),
      (held) =>
        held && (asked || entriesOf(fact.kind, held.value).length > 1)
          ? withoutEntry(fact.kind, held.value, entry)
          : null,
      setProblem,
    );
    setBusy(false);
    setLast(null);
    if (saved) onStated?.();
  };
  if (!facts.length) return null;
  return (
    <>
      {problem ? (
        <p role="alert" className="acc-error">
          {problem}
        </p>
      ) : null}
      <ul className="acc-register-item-list">
        {facts.flatMap((fact) => {
          const year = yearOf(fact);
          if (fact.redacted)
            return (
              <li key={fact.questionId}>
                <span>
                  {[questionLabels[fact.kind], ...ofWhom(fact, sources, people)]
                    .filter(Boolean)
                    .join(' · ')}
                </span>
                <span>{hiddenText}</span>
              </li>
            );
          const entries = entriesOf(fact.kind, fact.value);
          if (!entries.length)
            return (
              <li key={fact.questionId}>
                <span>{noneLabels[fact.kind]}</span>
              </li>
            );
          return entries.map((entry, index) => {
            const { about, figure } = describe(entry, sources);
            const line = [
              slotLabel({ kind: entry.kind, year }),
              ...ofWhom(fact, sources, people),
              ...about,
            ]
              .filter(Boolean)
              .join(' · ');
            return (
              <li key={`${fact.questionId}:${index}`}>
                <span>{line}</span>
                <span className="acc-numeric">{figure}</span>
                {allowed ? (
                  <Button
                    size="small"
                    variant="quiet"
                    aria-label={`Corectează: ${line}`}
                    onPress={() =>
                      onCorrect({
                        slot: { kind: entry.kind, year },
                        sourceId: fact.sourceId,
                        partyId: fact.partyId,
                        corrected: entry,
                      })
                    }
                  >
                    Corectează
                  </Button>
                ) : null}
                {allowed && removable(entry.kind) ? (
                  <IconButton
                    label={`Scoate: ${line}`}
                    icon={icons.close}
                    size="small"
                    isDisabled={busy}
                    onPress={() =>
                      entries.length > 1 ? void remove(fact, entry) : setLast({ fact, entry })
                    }
                  />
                ) : null}
              </li>
            );
          });
        })}
      </ul>
      {last ? (
        <Dialog
          title="Scoți ultima înregistrare?"
          isOpen
          onOpenChange={(shown) => !shown && setLast(null)}
        >
          <div className="acc-stack">
            <p>{lastRemoved(last.fact.kind, yearOf(last.fact))}</p>
            <div className="acc-form-actions">
              <Button
                variant="primary"
                isDisabled={busy}
                onPress={() => void remove(last.fact, last.entry, true)}
              >
                Scoate și declară că nu există
              </Button>
              <Button variant="quiet" onPress={() => setLast(null)}>
                Renunță
              </Button>
            </div>
          </div>
        </Dialog>
      ) : null}
    </>
  );
}

/** What people stated for a year's register, and the form that adds to it. */
export function RegisterItems({
  year,
  sources,
  norm,
  person = null,
  open,
  onOpen,
}: {
  year: number;
  sources: readonly IncomeSource[];
  /** An activity of the year is on a norm. */
  norm: boolean;
  /** The member whose facts alone are shown, beside the enterprise's. */
  person?: string | null;
  /** What is being stated. */
  open: OpenEntry | null;
  onOpen: (open: OpenEntry | null) => void;
}) {
  const { form, can } = useWorkspace();
  const { people } = useReturnPeople(String(year), form === 'if');
  const own = useFacts(year);
  const earlier = useFacts(year - 1);
  const facts = [
    ...(own.data?.items ?? []),
    // Of the year before, only what this one's register reads.
    ...(earlier.data?.items ?? []).filter(
      (fact) =>
        fact.kind === 'pit.losses' ||
        (norm && (fact.kind === 'pit.gross' || fact.kind === 'pit.eurRate')),
    ),
  ];
  const slots = entrySlots(form ?? 'pfa', year, sources.length, norm);
  const error = own.error || earlier.error;
  return (
    <section className="acc-register-items" aria-label="Din afara registrelor">
      <div className="acc-activity-head">
        <h3>Din afara registrelor</h3>
        {can('questions.ask') && can('questions.answer') ? (
          <Button
            size="small"
            onPress={() => onOpen({ slot: slots[0]!, partyId: person })}
            isDisabled={!sources.length || !own.data || !earlier.data}
          >
            {icons.plus}
            Adaugă
          </Button>
        ) : null}
      </div>
      {!can('pfa.facts') ? <p className="acc-hint">Nu ai acces la aceste date.</p> : null}
      {error ? (
        <p role="alert" className="acc-error">
          {error}
        </p>
      ) : null}
      <FactLines
        facts={facts.filter((fact) => !person || !fact.partyId || fact.partyId === person)}
        sources={sources}
        people={people}
        onCorrect={onOpen}
      />
      {open && own.data && earlier.data ? (
        <EntryDialog
          open={open}
          slots={slots}
          facts={[...own.data.items, ...earlier.data.items]}
          sources={sources}
          people={people}
          onSlot={(slot) => onOpen({ slot, partyId: person })}
          onClose={() => onOpen(null)}
        />
      ) : null}
    </section>
  );
}

/** The answer to a question about a fact of a year: what is stated, and the forms that state it. */
export function FactAnswer({
  question,
  onStated,
}: {
  question: AskInput;
  /** After the answer was given or changed. */
  onStated?: () => void;
}) {
  const about = factAbout(question);
  return about ? (
    <AnswerOf about={about} onStated={onStated} />
  ) : (
    <p className="acc-hint">Întrebarea nu spune despre ce an este vorba.</p>
  );
}
function AnswerOf({ about, onStated }: { about: FactAbout; onStated?: () => void }) {
  const { form, can } = useWorkspace();
  const read = useFacts(about.year);
  const all = useIncomeSources();
  const { people } = useReturnPeople(String(about.year), form === 'if');
  const state = useStateFact();
  const [open, setOpen] = useState<OpenEntry | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  if (read.error || all.error)
    return (
      <p role="alert" className="acc-error">
        {read.error || all.error}
      </p>
    );
  if (!can('pfa.facts')) return <p className="acc-hint">Nu ai acces la aceste date.</p>;
  if (!read.data || !all.data)
    return (
      <p className="acc-hint" aria-busy="true">
        Se încarcă…
      </p>
    );
  const sources = sourcesOfYear(all.data, about.year);
  const fact = factOf(read.data.items, about);
  const none = noneAnswers[about.kind];
  const slots = entryKinds[about.kind].map((kind) => ({ kind, year: about.year }));
  // A fact of one entry is corrected on its line.
  const adds = !fact || !singleEntry(about.kind);
  const allowed = can('questions.ask') && can('questions.answer') && !fact?.redacted;
  return (
    <div className="acc-fact-answer">
      <FactLines
        facts={fact ? [fact] : []}
        sources={all.data}
        people={people}
        onCorrect={setOpen}
        onStated={onStated}
      />
      {problem ? (
        <p role="alert" className="acc-error">
          {problem}
        </p>
      ) : null}
      {allowed && (adds || (none && !entriesOf(about.kind, fact?.value).length)) ? (
        <div className="acc-form-actions">
          {slots.map((slot) => (
            <Button
              key={slot.kind}
              size="small"
              onPress={() => setOpen({ slot, sourceId: about.sourceId, partyId: about.partyId })}
            >
              {icons.plus}
              {entryLabels[slot.kind]}
            </Button>
          ))}
          {none && !fact ? (
            <Button
              size="small"
              variant="quiet"
              isDisabled={busy}
              onPress={async () => {
                setBusy(true);
                setProblem('');
                const saved = await state(
                  about,
                  null,
                  (held) => (held ? null : none.value),
                  setProblem,
                );
                setBusy(false);
                if (saved) onStated?.();
              }}
            >
              {none.label}
            </Button>
          ) : null}
        </div>
      ) : null}
      {open ? (
        <EntryDialog
          open={open}
          slots={[open.slot]}
          facts={read.data.items}
          sources={sources}
          people={people}
          onSlot={(slot) => setOpen({ ...open, slot })}
          onClose={() => setOpen(null)}
          onStated={onStated}
        />
      ) : null}
    </div>
  );
}

const yesNo = [
  { id: 'true', label: 'Da' },
  { id: 'false', label: 'Nu' },
];
/** The criteria of a norm's coefficients, by the D212's own codes. */
const criteria = [
  { id: '', label: 'Fără criteriu' },
  ...normCriteria.map((code) => ({ id: code, label: `Criteriul ${code}` })),
];
type BooksLosses = {
  final: boolean;
  sources: { sourceId: string; losses?: { carried: Loss[] } | null }[];
  enterprise: { members: { partyId: string; loss: string | null }[] } | null;
};
/**
 * The losses the books kept here leave at the end of a year: an activity's or, in an IF, what the
 * year itself gave the member. The list a person states takes their place.
 */
function useBooksLosses(
  year: number,
  sourceId: string | null,
  partyId: string | null,
  on: boolean,
) {
  const { form, can } = useWorkspace();
  const sources = useIncomeSources(on);
  const active = sourcesOfYear(sources.data ?? [], year).some(
    (source) => source.sourceId === sourceId,
  );
  const read = useAccountingData<BooksLosses>(
    'pfa.fiscalRegister',
    { year },
    on && active && can('pfa.fiscalRegister'),
  );
  const own = read.data?.enterprise?.members.find((member) => member.partyId === partyId)?.loss;
  const losses =
    form === 'if'
      ? own
        ? [{ year, amount: own }]
        : []
      : (read.data?.sources.find((source) => source.sourceId === sourceId)?.losses?.carried ?? []);
  return {
    losses: on && active ? losses.filter((loss) => loss.amount !== '0.00') : [],
    loading: on && (sources.loading || (active && read.loading)),
    failed: on && active && !!read.error,
    final: read.data?.final ?? true,
  };
}

/** The entries whose document may be missing. */
const undocumented: readonly EntrySlot['kind'][] = ['choices', 'member'];

function EntryDialog({
  open,
  slots,
  facts,
  sources,
  people,
  onSlot,
  onClose,
  onStated,
}: {
  open: OpenEntry;
  /** The kinds „Ce adaugi” offers. */
  slots: readonly EntrySlot[];
  /** Everything stated for the years the slots are about. */
  facts: readonly StatedFact[];
  sources: readonly IncomeSource[];
  people: readonly ReturnPerson[];
  onSlot: (slot: EntrySlot) => void;
  onClose: () => void;
  /** After the entry was kept. */
  onStated?: () => void;
}) {
  const { form, refresh } = useWorkspace();
  const state = useStateFact();
  const { accounts } = useAccounts();
  const {
    slot: { kind, year },
  } = open;
  const factKind = factKindOf(kind);
  const heldFor = (slot: EntrySlot, sourceId: string | null, partyId: string | null) => {
    const wanted = factKindOf(slot.kind);
    const subject = { kind: wanted, year: slot.year, sourceId, partyId };
    return factOf(facts, subject);
  };
  // What is corrected: the entry pressed or, for a fact of one entry, the one held.
  const [corrected] = useState<FactEntry | null>(() => {
    if (open.corrected) return open.corrected;
    if (!singleEntry(factKind)) return null;
    const held = heldFor(open.slot, open.sourceId ?? null, open.partyId ?? null);
    return held && !held.redacted ? (entriesOf(held.kind, held.value)[0] ?? null) : null;
  });
  const from = corrected && corrected.kind === kind ? corrected : null;
  const value = from && 'value' in from ? (from.value as Record<string, unknown>) : {};
  const given = (name: string) => (typeof value[name] === 'string' ? value[name] : null);
  const stated = (name: string) => (typeof value[name] === 'boolean' ? String(value[name]) : null);
  // One document holds the attribution of every account, and one every loss of an activity; one
  // answer, the salaries and pension.
  const documentOf = (slot: EntrySlot) => {
    const held = facts.find(
      (fact) =>
        !fact.redacted &&
        yearOf(fact) === slot.year &&
        fact.kind === factKindOf(slot.kind) &&
        ['account', 'loss'].includes(slot.kind) &&
        (!fact.partyId || fact.partyId === open.partyId) &&
        (!fact.sourceId || sources.length === 1 || fact.sourceId === open.sourceId),
    );
    return (held?.value as { evidenceId?: string } | undefined)?.evidenceId ?? null;
  };
  const income = facts.find((fact) => fact.kind === 'pit.income' && yearOf(fact) === year);
  const status = (income?.value as { status?: { salaries: boolean; pension: boolean } } | null)
    ?.status;
  const document = useEvidenceChoice(
    from ? ('evidenceId' in from ? from.evidenceId : given('evidenceId')) : documentOf(open.slot),
  );
  const wageHeld = value.minimumWage as { amount: string; evidenceId: string } | undefined;
  const wageDocument = useEvidenceChoice(wageHeld?.evidenceId ?? null);
  const [withWage, setWithWage] = useState(!!open.wage || !!wageHeld);
  const [typedAmount, setTypedAmount] = useState<string | null>(given('amount') ?? given('norm'));
  const [sourceId, setSourceId] = useState<string | null>(
    open.sourceId ?? given('sourceId') ?? (sources.length === 1 ? sources[0]!.sourceId : null),
  );
  const [partyId, setPartyId] = useState<string | null>(open.partyId ?? null);
  const [adjustment, setAdjustment] = useState<string | null>(
    kind === 'adjustment' ? given('kind') : null,
  );
  const [incomeKind, setIncomeKind] = useState<string | null>(
    kind === 'declared' ? given('kind') : null,
  );
  const [account, setAccount] = useState<string | null>(given('match'));
  const shares = from?.kind === 'shared' && from.value.key.kind === 'fixed' ? from.value.key : null;
  const [split, setSplit] = useState(shares ? 'fixed' : 'gross');
  const [settled, setSettled] = useState<string | null>(stated('taxSettled'));
  const [salaries, setSalaries] = useState<string | null>(status ? String(status.salaries) : null);
  const [pension, setPension] = useState<string | null>(status ? String(status.pension) : null);
  const [increase, setIncrease] = useState(given('increaseCriterion') ?? '');
  const [reduction, setReduction] = useState(given('reductionCriterion') ?? '');
  const [casStatus, setCasStatus] = useState<string | null>(given('casStatus'));
  const [casOption, setCasOption] = useState(stated('casOption') ?? 'false');
  const [cassException, setCassException] = useState<string | null>(given('cassException'));
  const [cassOption, setCassOption] = useState(
    (value.cassOption as { situation: string } | undefined)?.situation ?? 'none',
  );
  const [problem, setProblem] = useState('');
  const [busy, setBusy] = useState(false);
  const ofSource = ['norm', 'loss', 'noLoss', 'gross'].includes(kind);
  const aboutSource = ofSource || ['adjustment', 'account'].includes(kind);
  const aboutMember = kind === 'member' || (form === 'if' && ['loss', 'noLoss'].includes(kind));
  const property = kind === 'declared' && incomeKind === 'intellectual_property';
  const optional = undocumented.includes(kind);
  const about: FactAbout = {
    kind: factKind,
    year,
    sourceId: ofSource ? sourceId : null,
    partyId: aboutMember ? partyId : null,
  };
  const held = factOf(facts, about);
  const lines = held && !held.redacted ? entriesOf(held.kind, held.value) : [];
  // A fact of one entry already stated gives its place to this one; so do the losses to none.
  const replaced =
    !corrected &&
    ((singleEntry(factKind) && lines.length > 0) ||
      (kind === 'noLoss' && lines[0]?.kind === 'loss'));
  const none = noneAnswers[factKind];
  const ofLosses = kind === 'loss' || kind === 'noLoss';
  const books = useBooksLosses(year, sourceId, partyId, ofLosses);
  const [withBooks, setWithBooks] = useState(false);
  const unlisted = books.losses.filter(
    (loss) => !lines.some((line) => line.kind === 'loss' && line.value.year === loss.year),
  );
  const [lossYear, setLossYear] = useState<number | null>(
    from?.kind === 'loss' ? from.value.year : null,
  );
  /** What tells the entry apart from others of its list, before the rest of the form is filled. */
  const probe: FactEntry | null =
    kind === 'loss' && lossYear
      ? { kind, value: { year: lossYear, amount: '' }, evidenceId: '' }
      : kind === 'account' && account
        ? { kind, value: { match: account, sourceId: '' }, evidenceId: '' }
        : kind === 'shared' && account
          ? { kind, value: { match: account, key: { kind: 'gross' }, evidenceId: '' } }
          : kind === 'other'
            ? { kind, value: { amount: '', evidenceId: '' } }
            : null;
  const taken = replaced
    ? lines
    : probe && held && !held.redacted
      ? replacedBy(factKind, held.value, probe, corrected)
      : [];
  /** The entries whose replacement was shown to the person, who then pressed again. */
  const [agreed, setAgreed] = useState('');

  /** The entry the form states; a string is what is missing. */
  const read = (data: FormData, evidenceId: string, wageId: string): FactEntry | string => {
    const field = (name: string) => String(data.get(name) ?? '').trim();
    const amount = field('amount');
    const cited = evidenceId ? { evidenceId } : {};
    const options = {
      ...(amount ? { casIncome: amount } : {}),
      ...(cassOption === 'none' ? {} : { cassOption: { situation: cassOption as 'B' | 'C' } }),
      ...cited,
    };
    switch (kind) {
      case 'norm': {
        const percents: Record<string, string> = {};
        for (const [name, what, criterion, code] of [
          ['increasePercent', 'majorare', 'increaseCriterion', increase],
          ['reductionPercent', 'reducere', 'reductionCriterion', reduction],
        ] as const) {
          const wrong = coefficientProblem(what, field(name), code);
          if (wrong) return wrong;
          const percent = coefficientInput(field(name));
          if (percent === null) continue;
          percents[name] = percent;
          percents[criterion] = code;
        }
        const wrong = normProblem(year, field('setOn'), withWage ? field('wage') : '');
        if (wrong) return wrong;
        return {
          kind,
          value: {
            norm: amount,
            ...percents,
            ...(field('setOn') ? { setOn: field('setOn') } : {}),
            ...(withWage && field('wage')
              ? { minimumWage: { amount: field('wage'), evidenceId: wageId } }
              : {}),
            evidenceId,
          },
        };
      }
      case 'loss':
        return { kind, value: { year: Number(field('lossYear')), amount }, evidenceId };
      case 'noLoss':
        return { kind, evidenceId };
      case 'adjustment':
        if (!adjustment) return 'Alege felul ajustării.';
        if (field('description').length < 3) return 'Scrie o descriere de cel puțin 3 caractere.';
        return {
          kind,
          value: {
            sourceId: sourceId!,
            kind: adjustment as keyof typeof adjustmentLabels,
            amount,
            description: field('description'),
            evidenceId,
          },
        };
      case 'account':
        if (!account) return 'Alege contul.';
        return { kind, value: { match: account, sourceId: sourceId! }, evidenceId };
      case 'shared': {
        if (!account) return 'Alege contul.';
        if (split === 'gross')
          return { kind, value: { match: account, key: { kind: 'gross' }, evidenceId } };
        const parts = sources.map((source) => ({
          sourceId: source.sourceId,
          percent: percentInput(field(`share-${source.sourceId}`)) ?? '',
        }));
        if (parts.some((share) => !share.percent)) return 'Scrie cotele ca procente.';
        return {
          kind,
          value: { match: account, key: { kind: 'fixed', shares: parts }, evidenceId },
        };
      }
      case 'declared':
        if (!incomeKind) return 'Alege felul venitului.';
        if (field('description').length < 3) return 'Scrie o descriere de cel puțin 3 caractere.';
        if (!settled) return 'Indică dacă impozitul a fost reținut integral.';
        if (property && (!salaries || !pension)) return 'Indică dacă ai avut salarii sau pensie.';
        return {
          kind,
          value: {
            kind: incomeKind as keyof typeof declaredLabels,
            amount,
            cassWithheld: field('cassWithheld') || '0',
            taxSettled: settled === 'true',
            description: field('description'),
            evidenceId,
          },
          ...(property
            ? { status: { salaries: salaries === 'true', pension: pension === 'true' } }
            : {}),
        };
      case 'gross':
      case 'other':
        return { kind, value: { amount, evidenceId } };
      case 'choices':
        return { kind, value: options };
      case 'member':
        if (!casStatus || !cassException) return 'Alege situația față de CAS și CASS.';
        return {
          kind,
          value: {
            casStatus: casStatus as 'liable',
            casOption: casOption === 'true',
            cassException: cassException as 'none',
            ...options,
          },
        };
      case 'rate': {
        const rate = rateInput(field('rate'));
        return rate ? { kind, value: { rate, evidenceId } } : 'Scrie cursul ca 5,0914.';
      }
    }
  };
  const save = async (change: (held: StatedFact | null) => unknown) => {
    setProblem('');
    setBusy(true);
    const uploaded = !!document.file || !!wageDocument.file;
    const saved = await state(about, aboutName(about, sources, people), change, setProblem);
    setBusy(false);
    if (saved) {
      onStated?.();
      onClose();
    }
    // A file kept with a refused form is among the documents from now on.
    else if (uploaded) refresh();
  };
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    if (aboutMember && !partyId) return setProblem('Alege membrul.');
    if (aboutSource && !sourceId) return setProblem('Alege activitatea.');
    if (!optional && !document.chosen) return setProblem('Alege documentul.');
    if (kind === 'norm' && withWage && data.get('wage') && !wageDocument.chosen)
      return setProblem('Alege documentul salariului minim.');
    // What the form misses is said before its files are kept.
    const missing = read(data, '', '');
    if (typeof missing === 'string') return setProblem(missing);
    const gone = held ? replacedBy(factKind, held.value, missing, corrected) : [];
    // A year is read when its field is left, by the press itself: what it replaces is shown first.
    if (kind === 'loss' && gone.length && agreed !== JSON.stringify(gone)) {
      setProblem('');
      return setAgreed(JSON.stringify(gone));
    }
    // What replaces a fact of one entry was decided on the one shown.
    const versions = held?.versions ?? 0;
    void save(async (current) => {
      if (singleEntry(factKind) && (current?.versions ?? 0) !== versions) return null;
      const entry = read(
        data,
        (await document.resolve()) ?? '',
        (withWage && (await wageDocument.resolve())) || '',
      );
      if (typeof entry === 'string') return null;
      // Only what was shown is replaced, not what someone else stated in between.
      const now = current ? replacedBy(factKind, current.value, entry, corrected) : [];
      if (JSON.stringify(now) !== JSON.stringify(gone)) return null;
      const value = withEntry(factKind, current?.value ?? null, entry, corrected);
      return value && entry.kind === 'loss' && withBooks
        ? withLosses(value, books.losses, entry.evidenceId)
        : value;
    });
  };
  return (
    <Dialog
      title="Din afara registrelor"
      isOpen
      onOpenChange={(shown) => !shown && onClose()}
      isDismissable={false}
    >
      <form className="acc-stack" onSubmit={submit}>
        {corrected || slots.length === 1 ? (
          <p>
            <strong>{slotLabel(open.slot)}</strong>
          </p>
        ) : (
          <Select
            label="Ce adaugi"
            options={(slots.some((slot) => slotId(slot) === slotId(open.slot))
              ? slots
              : [open.slot, ...slots]
            ).map((slot) => ({ id: slotId(slot), label: slotLabel(slot) }))}
            value={slotId(open.slot)}
            onChange={(id) => {
              const chosen = slots.find((slot) => slotId(slot) === id);
              if (!chosen) return;
              const kept = documentOf(chosen);
              if (kept && !document.chosen) document.chooseDocument(kept);
              setProblem('');
              onSlot(chosen);
            }}
          />
        )}
        {taken.length ? (
          <p className="acc-warning">
            Înlocuiește ce este înregistrat:{' '}
            {taken
              .map((line) => {
                const { about, figure } = describe(line, sources);
                return [...about, figure].filter(Boolean).join(' · ') || entryLabels[line.kind];
              })
              .join('; ')}
          </p>
        ) : null}
        {kind === 'loss' ? (
          <p className="acc-hint">
            Scrie toate pierderile rămase la sfârșitul anului {year}, inclusiv cele din registrele
            ținute aici: lista înlocuiește calculul. Documentul ales este al întregii liste.
          </p>
        ) : kind === 'other' ? (
          <p className="acc-hint">
            Scrie totalul pentru toate celelalte activități independente, nu câte o sumă pentru
            fiecare.
          </p>
        ) : kind === 'account' ? (
          <p className="acc-hint">Documentul ales este al întregii repartizări pe activități.</p>
        ) : null}
        {aboutMember ? (
          <Select
            label="Membrul"
            options={people.map((person, index) => ({
              id: person.partyId,
              label: memberName(person.name, index),
            }))}
            value={partyId}
            onChange={setPartyId}
            isDisabled={!!open.partyId}
          />
        ) : null}
        {aboutSource && sources.length > 1 ? (
          <Select
            label="Activitatea"
            options={sources.map((source) => ({
              id: source.sourceId,
              label: nameOf(sources, source.sourceId),
            }))}
            value={sourceId}
            onChange={setSourceId}
            isDisabled={ofSource && !!open.sourceId}
          />
        ) : null}
        {kind === 'adjustment' || kind === 'declared' ? (
          <Select
            label={kind === 'adjustment' ? 'Felul ajustării' : 'Felul venitului'}
            options={Object.entries(kind === 'adjustment' ? adjustmentLabels : declaredLabels).map(
              ([id, label]) => ({ id, label }),
            )}
            value={kind === 'adjustment' ? adjustment : incomeKind}
            onChange={kind === 'adjustment' ? setAdjustment : setIncomeKind}
          />
        ) : null}
        {kind === 'account' || kind === 'shared' ? (
          <ComboBox
            label="Cont"
            options={accountOptions(accounts, (candidate) => /^[267]/.test(candidate.code))}
            value={account}
            onChange={setAccount}
            placeholder="Cod sau denumire"
            emptyMessage="Niciun cont"
          />
        ) : null}
        {kind === 'shared' ? (
          <>
            <Select
              label="Cum se împarte"
              options={[
                { id: 'gross', label: 'După venitul brut al fiecărei activități' },
                { id: 'fixed', label: 'În cote fixe' },
              ]}
              value={split}
              onChange={(id) => id && setSplit(id)}
            />
            {split === 'fixed'
              ? sources.map((source) => (
                  <TextField
                    key={source.sourceId}
                    label={`${nameOf(sources, source.sourceId)} (%)`}
                    name={`share-${source.sourceId}`}
                    inputMode="decimal"
                    defaultValue={shares?.shares
                      .find((share) => share.sourceId === source.sourceId)
                      ?.percent.replace('.', ',')}
                    isRequired
                  />
                ))
              : null}
          </>
        ) : null}
        {kind === 'loss' ? (
          <NumberField
            label="Anul pierderii"
            name="lossYear"
            minValue={2000}
            maxValue={year}
            defaultValue={from?.kind === 'loss' ? from.value.year : undefined}
            onChange={setLossYear}
            isRequired
          />
        ) : null}
        {ofLosses && books.loading ? (
          <p className="acc-hint" aria-busy="true">
            Se caută pierderile din registrele ținute aici…
          </p>
        ) : ofLosses && books.failed ? (
          <p className="acc-warning">
            Registrul anului {year} nu a putut fi citit: verifică dacă din el au rămas pierderi.
          </p>
        ) : unlisted.length ? (
          <div className="acc-books-losses">
            <p>
              Din registrele ținute aici:{' '}
              {unlisted
                .map((loss) => `pierdere din ${loss.year} · ${formatMoney(loss.amount)}`)
                .join('; ')}
              {books.final ? '' : ' (registrul nu este încă definitiv)'}
            </p>
            {kind === 'noLoss' ? (
              <p className="acc-warning">Dacă declari că nu există, nu se mai reportează.</p>
            ) : withBooks ? (
              <p className="acc-hint">Se adaugă în listă la salvare.</p>
            ) : (
              <Button size="small" onPress={() => setWithBooks(true)}>
                {icons.plus}
                Adaugă-le în listă
              </Button>
            )}
          </div>
        ) : null}
        {kind === 'member' ? (
          <>
            <Select
              label="Situația pentru CAS"
              options={casStatuses}
              value={casStatus}
              onChange={setCasStatus}
            />
            <Select
              label="Optează pentru plata CAS"
              options={yesNo}
              value={casOption}
              onChange={(id) => id && setCasOption(id)}
            />
            <Select
              label="CASS minimă"
              options={cassExceptions}
              value={cassException}
              onChange={setCassException}
            />
          </>
        ) : null}
        {kind === 'rate' ? (
          <TextField
            label={`Curs mediu ${year} (lei pentru 1 euro)`}
            name="rate"
            inputMode="decimal"
            defaultValue={given('rate')?.replace('.', ',')}
            isRequired
          />
        ) : optional ? (
          <>
            <MoneyField
              label="Venitul ales pentru CAS (opțional)"
              name="amount"
              defaultValue={given('casIncome') ?? undefined}
            />
            <Select
              label="Opțiunea pentru CASS"
              options={cassSituations}
              value={cassOption}
              onChange={(id) => id && setCassOption(id)}
            />
          </>
        ) : !['account', 'shared', 'noLoss'].includes(kind) ? (
          <MoneyField
            label={kind === 'norm' ? 'Norma anuală' : kind === 'other' ? 'Venitul total' : 'Sumă'}
            name="amount"
            defaultValue={typedAmount ?? undefined}
            onChange={setTypedAmount}
            isRequired
          />
        ) : null}
        {kind === 'norm' ? (
          <>
            <div className="acc-form-row">
              <TextField
                label="Majorare (%)"
                name="increasePercent"
                inputMode="decimal"
                defaultValue={given('increasePercent')?.replace('.', ',')}
              />
              <Select
                label="Criteriul majorării"
                options={criteria}
                value={increase}
                onChange={(id) => setIncrease(id ?? '')}
              />
              <TextField
                label="Reducere (%)"
                name="reductionPercent"
                inputMode="decimal"
                defaultValue={given('reductionPercent')?.replace('.', ',')}
              />
              <Select
                label="Criteriul reducerii"
                options={criteria}
                value={reduction}
                onChange={(id) => setReduction(id ?? '')}
              />
            </div>
            <DateField
              label="Data deciziei DGRFP"
              name="setOn"
              defaultValue={given('setOn') ?? undefined}
            />
          </>
        ) : null}
        {kind === 'declared' ? (
          <>
            <MoneyField
              label="CASS reținută"
              name="cassWithheld"
              defaultValue={given('cassWithheld') ?? undefined}
            />
            <Select
              label="Impozit reținut integral la sursă"
              options={yesNo}
              value={settled}
              onChange={setSettled}
            />
            {property ? (
              <div className="acc-form-row">
                <Select
                  label="Salarii în acest an"
                  options={yesNo}
                  value={salaries}
                  onChange={setSalaries}
                />
                <Select
                  label="Pensie în acest an"
                  options={yesNo}
                  value={pension}
                  onChange={setPension}
                />
              </div>
            ) : null}
          </>
        ) : null}
        {kind === 'adjustment' || kind === 'declared' ? (
          <TextField
            label="Descriere"
            name="description"
            minLength={3}
            maxLength={300}
            defaultValue={given('description') ?? undefined}
            isRequired
          />
        ) : null}
        <EvidenceField
          choice={document}
          label={
            kind === 'account'
              ? 'Documentul repartizării pe activități'
              : optional
                ? 'Document (opțional)'
                : 'Document'
          }
          placeholder={optional ? 'Fără document' : 'Alege documentul'}
        />
        {kind === 'norm' && withWage ? (
          <>
            <MoneyField
              label="Salariul minim la data deciziei"
              name="wage"
              defaultValue={wageHeld?.amount}
              isRequired={open.wage}
            />
            <EvidenceField
              choice={wageDocument}
              label="Documentul salariului minim"
              placeholder="Alege hotărârea Guvernului"
            />
          </>
        ) : kind === 'norm' ? (
          <div>
            <Button size="small" variant="quiet" onPress={() => setWithWage(true)}>
              {icons.plus}
              Salariul minim la data deciziei
            </Button>
          </div>
        ) : null}
        {problem ? (
          <p role="alert" className="acc-error">
            {problem}
          </p>
        ) : null}
        <div className="acc-form-actions">
          <Button type="submit" variant="primary" isDisabled={busy || (ofLosses && books.loading)}>
            {kind === 'loss' && taken.length && agreed
              ? 'Înlocuiește'
              : corrected
                ? 'Salvează corectura'
                : 'Adaugă'}
          </Button>
          {none && !held ? (
            <Button
              isDisabled={busy}
              onPress={() => void save((current) => (current ? null : none.value))}
            >
              {none.label}
            </Button>
          ) : null}
          <Button variant="quiet" onPress={onClose}>
            Renunță
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
