'use client';

import { useId, useMemo, useRef, useState, type FormEvent } from 'react';
import { isValidCnp } from 'xfactura-core/ro/identifiers';
import { ApiError } from './api';
import { EvidenceField, useEvidenceChoice } from './evidence-field';
import { EvidenceLink } from './evidence-link';
import { formatDate, todayInRomania } from './format';
import {
  agreementOn,
  memberName,
  methodChoices,
  methodInput,
  methodOf,
  namesakesAmong,
  sameName,
  versionOn,
  type IncomeSource,
  type MemberAgreement,
  type MethodChoice,
  type SourceVersion,
} from './pfa-model';
import { percentInput } from './pit-facts';
import { useFormFocus } from './presentation';
import type { Question } from './questions';
import { useParties, type Party } from './reference-data';
import { failure, NotRead } from './register-common';
import { useAccountingData } from './use-data';
import {
  Button,
  Chip,
  ComboBox,
  DateField,
  EmptyState,
  IconButton,
  Select,
  TextField,
  icons,
} from './ui';
import { useWorkspace } from './workspace';

/** The day the setup of the year reads versions on: today within the year, else its last day. */
function useYearDay() {
  const { year } = useWorkspace();
  const today = todayInRomania();
  return !year || (year.from <= today && today <= year.to) ? today : year.to;
}

export function useIncomeSources(enabled = true) {
  const { can } = useWorkspace();
  return useAccountingData<IncomeSource[]>(
    'pfa.sources.list',
    {},
    enabled && can('pfa.sources.list'),
    true,
  );
}
export function useAgreements(enabled = true) {
  const { can } = useWorkspace();
  return useAccountingData<MemberAgreement[]>(
    'if.members.list',
    {},
    enabled && can('if.members.list'),
    true,
  );
}
/** Someone who files a D212 of their own: a member of an IF. A name is null for who may not read it. */
export type ReturnPerson = { partyId: string; name: string | null };

/** The members of an IF in a year, by the agreement in force at its end; no one otherwise. */
export function useReturnPeople(period: string, enabled: boolean) {
  const agreements = useAgreements(enabled);
  const people = useMemo(
    () =>
      (agreementOn(agreements.data ?? [], `${period}-12-31`)?.members ?? []).map(
        ({ partyId, name }): ReturnPerson => ({ partyId, name }),
      ),
    [agreements.data, period],
  );
  return {
    people,
    error: agreements.error,
    loading: enabled && !agreements.data && !agreements.error,
  };
}

/** The people a return or the owner's account may name. */
export function usePeople() {
  const { parties, error } = useParties();
  const people = useMemo(
    () => parties?.filter((party) => party.kind === 'ro_individual') ?? null,
    [parties],
  );
  return { people, error };
}

type HolderRead = {
  holder: { partyId: string | null; cnpRecorded: boolean } | null;
};

/**
 * The holder as recorded (`pit.holder`), and the partner who is this person. A name alone never
 * says who a partner is (a private buyer may have the holder's): the partner is the one the answer
 * names, and null until it names one.
 */
export function useHolder(enabled = true) {
  const { can } = useWorkspace();
  const questions = useAccountingData<Question[]>(
    'questions.list',
    { limit: 200 },
    enabled && can('questions.list'),
    true,
  );
  const holder = useAccountingData<HolderRead>('pfa.holder', {}, enabled && can('pfa.holder'));
  const { people, error } = usePeople();
  const answer =
    questions.data?.findLast((item) => item.kind === 'pit.holder' && item.status !== 'withdrawn')
      ?.answer ?? null;
  const known = answer && !answer.redacted ? (answer.value as HolderAnswer) : null;
  return {
    answer,
    known,
    name: known ? holderName(known) : '',
    /** Null until read; also when this person may not read the partners. */
    people,
    partyId: holder.data?.holder?.partyId ?? null,
    cnpRecorded: holder.data?.holder?.cnpRecorded ?? false,
    error: questions.error || holder.error || error,
    loading:
      (can('questions.list') && !questions.data) ||
      (can('pfa.holder') && !holder.data) ||
      (can('parties.list') && !people),
  };
}

type PartyDocument = { number: string | null; date: string; party: { id: string } | null };

/** What tells people of one name apart, as far as the documents say. */
function usePersonDetail(enabled: boolean) {
  const { can } = useWorkspace();
  const documents = useAccountingData<PartyDocument[]>(
    'documents.list',
    { limit: 200 },
    enabled && can('documents.list'),
    true,
  );
  const latest = useMemo(() => {
    const byPerson = new Map<string, PartyDocument>();
    for (const document of documents.data ?? []) {
      const known = document.party && byPerson.get(document.party.id);
      if (document.party && (!known || known.date <= document.date))
        byPerson.set(document.party.id, document);
    }
    return byPerson;
  }, [documents.data]);
  const failed = !can('documents.list') || (!!documents.error && !documents.data);
  return {
    loading: enabled && !failed && !documents.data,
    failed,
    detail: (person: Party) => {
      const last = latest.get(person.id);
      return [
        person.taxId ? 'cu cod fiscal' : '',
        last
          ? `ultimul document: ${[last.number, formatDate(last.date)].filter(Boolean).join(' din ')}`
          : documents.data
            ? 'fără documente'
            : failed
              ? 'documentele nu au putut fi citite'
              : 'se încarcă documentele…',
      ]
        .filter(Boolean)
        .join(', ');
    },
  };
}

/** „Nu, altă persoană”: a new partner is created. */
const someoneElse = 'new';

/** Whether a partner of the same name is this person. Nothing is chosen in advance, and none can
 * be before what tells them apart is read. */
function Namesakes({
  people,
  who,
  value,
  onChange,
}: {
  people: readonly Party[];
  who: 'titularul' | 'membrul';
  value: string | null;
  onChange: (choice: string) => void;
}) {
  const group = useId();
  const { detail, loading, failed } = usePersonDetail(true);
  const several = people.length > 1;
  const details = people.map(detail);
  const choices = [
    ...people.map((person, index) => ({
      id: person.id,
      label: `Da, este ${who}${several ? ` (${details[index]})` : ''}`,
    })),
    { id: someoneElse, label: 'Nu, altă persoană' },
  ];
  return (
    <fieldset className="acc-namesakes">
      <legend>
        {several
          ? `Există deja mai mulți parteneri cu acest nume. Este unul dintre ei ${who}?`
          : `Există deja un partener cu acest nume. Este ${who}?`}
      </legend>
      {several ? null : <p className="acc-hint">Partenerul existent: {details[0]}.</p>}
      {failed ? (
        <p role="alert" className="acc-error">
          Documentele partenerilor nu au putut fi citite, deci nu știm ce îi deosebește.
        </p>
      ) : !loading && new Set(details).size < details.length ? (
        <p className="acc-warning">
          Unii dintre acești parteneri au aceleași date și nu pot fi deosebiți aici.
        </p>
      ) : null}
      {choices.map((choice) => (
        <label key={choice.id}>
          <input
            type="radio"
            name={group}
            checked={value === choice.id}
            disabled={loading && choice.id !== someoneElse}
            onChange={() => onChange(choice.id)}
          />
          {choice.label}
        </label>
      ))}
    </fieldset>
  );
}

/** The answer about the partners of a name: it holds for that name alone. */
function useNamesakes(people: readonly Party[], name: string) {
  const [answer, setAnswer] = useState<{ name: string; choice: string } | null>(null);
  const matches = people.filter((person) => sameName(person.name, name));
  const choice =
    answer?.name === name &&
    (answer.choice === someoneElse || matches.some((person) => person.id === answer.choice))
      ? answer.choice
      : null;
  return {
    matches,
    choice,
    choose: (chosen: string) => setAnswer({ name, choice: chosen }),
    /** The partner confirmed as this person. */
    confirmed: choice === someoneElse ? null : choice,
  };
}
const undecided = (who: 'titularul' | 'membrul') =>
  `Alege dacă partenerul cu acest nume este ${who}.`;

/** Stands in for what is not read yet; after a failure, the way to read it again. */
function Reading({ failed }: { failed: boolean }) {
  return failed ? (
    <NotRead />
  ) : (
    <p className="acc-hint" aria-busy="true">
      Se încarcă…
    </p>
  );
}

/** Titular și activități: who holds the business, or an IF's members, and what it does. */
export default function Activity() {
  const { form, formError, capabilities, loadError } = useWorkspace();
  if (form === null || !capabilities.length) return <Reading failed={!!(formError || loadError)} />;
  if (form === 'srl')
    return <p className="acc-empty">Partea aceasta se completează pentru o PFA, II sau IF.</p>;
  return (
    <div className="acc-activity">
      {form === 'if' ? <Members /> : <Holder />}
      <Sources />
    </div>
  );
}

type HolderAnswer = {
  lastName?: string;
  initial?: string;
  firstName?: string;
  address?: string;
  phone?: string;
  email?: string;
  partyId?: string;
};
const holderName = (holder: HolderAnswer) =>
  `${holder.lastName ?? ''} ${holder.firstName ?? ''}`.trim();
/** A CNP that is not valid is refused before the partner is created for it. */
const cnpProblem = (value: string) =>
  isValidCnp(value.trim()) ? null : 'CNP-ul nu este corect. Verifică cele 13 cifre.';

/** The CNP of a person already kept, who may have one: it may be left empty. */
const keptCnpProblem = (value: string) => (value.trim() ? cnpProblem(value) : null);
const keptCnpLabel = 'CNP (dacă nu este înregistrat)';
/** Said before it is kept: the engine replaces no CNP. */
const cnpOnce = 'După înregistrare, CNP-ul nu mai poate fi schimbat.';

/** The holder as the D212 names them (`pit.holder`), and the partner whose CNP is kept sealed. */
function Holder() {
  const { can } = useWorkspace();
  const { answer, known, name, people, partyId, cnpRecorded, error, loading } = useHolder();
  const [open, setOpen] = useState<'holder' | 'cnp' | 'partner' | null>(null);
  const area = useFormFocus(open);
  const editing = open === 'holder';
  const allowed = can('questions.ask') && can('questions.answer');
  const mayCnp = can('parties.create') && can('parties.recordCnp');
  // With a partner named, or others of the same name, the form is offered rather than shown.
  const kept = !!partyId || !!people?.some((person) => sameName(person.name, name));
  const offersPartner = !loading && !editing && known && mayCnp && allowed;
  const offersCnp = offersPartner && !cnpRecorded;
  const partner = people?.find((person) => person.id === partyId);
  return (
    <section ref={area} className="acc-activity-part" aria-labelledby="holder-heading">
      <div className="acc-activity-head">
        <h2 id="holder-heading">Titular</h2>
        {answer && allowed && !editing ? (
          <Button
            size="small"
            variant="quiet"
            data-opener="holder"
            onPress={() => setOpen('holder')}
          >
            Corectează
          </Button>
        ) : null}
      </div>
      {error ? (
        <p role="alert" className="acc-error">
          {error}
        </p>
      ) : null}
      {loading ? (
        <Reading failed={!!error} />
      ) : !can('questions.list') ? (
        <p className="acc-hint">Nu ai acces la datele titularului.</p>
      ) : editing || (!answer && allowed) ? (
        <HolderForm
          known={known}
          partyId={partyId}
          cnpRecorded={cnpRecorded}
          people={people ?? []}
          onDone={() => setOpen(null)}
        />
      ) : answer?.redacted ? (
        <p className="acc-hint">Datele titularului sunt ascunse pentru rolul tău.</p>
      ) : known ? (
        <dl className="acc-work-details">
          <div>
            <dt>Nume</dt>
            <dd>{[known.lastName, known.initial, known.firstName].filter(Boolean).join(' ')}</dd>
          </div>
          <div>
            <dt>Domiciliul fiscal</dt>
            <dd>{known.address}</dd>
          </div>
          {known.phone ? (
            <div>
              <dt>Telefon</dt>
              <dd>{known.phone}</dd>
            </div>
          ) : null}
          {known.email ? (
            <div>
              <dt>E-mail</dt>
              <dd>{known.email}</dd>
            </div>
          ) : null}
          {partner && !sameName(partner.name, name) ? (
            <div>
              <dt>Partener</dt>
              <dd>{partner.name}</dd>
            </div>
          ) : null}
          {can('pfa.holder') ? (
            <div>
              <dt>CNP</dt>
              <dd>{cnpRecorded ? 'Înregistrat' : 'Neînregistrat'}</dd>
            </div>
          ) : null}
        </dl>
      ) : (
        <p className="acc-empty">Titularul nu este înregistrat.</p>
      )}
      {(offersCnp && (!kept || open === 'cnp')) || (offersPartner && open === 'partner') ? (
        <CnpForm
          known={known}
          partyId={open === 'partner' ? null : partyId}
          people={people ?? []}
          onDone={() => setOpen(null)}
          onCancel={kept ? () => setOpen(null) : undefined}
        />
      ) : offersPartner ? (
        <div className="acc-form-actions">
          {offersCnp ? (
            <Button size="small" variant="quiet" data-opener="cnp" onPress={() => setOpen('cnp')}>
              {partyId ? icons.plus : null}
              {partyId ? 'Adaugă CNP-ul' : 'Alege partenerul titularului'}
            </Button>
          ) : null}
          {partyId ? (
            <Button
              size="small"
              variant="quiet"
              data-opener="partner"
              onPress={() => setOpen('partner')}
            >
              Schimbă partenerul
            </Button>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

const entered = (data: FormData, field: string) => String(data.get(field) ?? '').trim();

function HolderForm({
  known,
  partyId: linked,
  cnpRecorded,
  people,
  onDone,
}: {
  known: HolderAnswer | null;
  /** The partner the holder recorded names, and whether their CNP is kept. */
  partyId: string | null;
  cnpRecorded: boolean;
  people: readonly Party[];
  onDone: () => void;
}) {
  const { act, can } = useWorkspace();
  const { create, seal } = useRecordPerson();
  const state = useStateHolder();
  // The answer already kept by this form: sent again for its CNP alone, it is not given twice.
  const answered = useRef('');
  // The partner this form created, before the holder is read again.
  const [own, setOwn] = useState<{ name: string; partyId: string } | null>(null);
  const [typed, setTyped] = useState({
    lastName: known?.lastName ?? '',
    firstName: known?.firstName ?? '',
  });
  const name = holderName({ lastName: typed.lastName.trim(), firstName: typed.firstName.trim() });
  // Correcting a name keeps the partner: it is the same person's.
  const partyId = own?.name === name ? own.partyId : linked;
  const namesakes = useNamesakes(people, name);
  const [problem, setProblem] = useState('');
  const [busy, setBusy] = useState(false);
  const withCnp = can('parties.create') && can('parties.recordCnp') && !cnpRecorded;
  const asks = withCnp && !partyId && namesakes.matches.length > 0;
  const existing = !!partyId || (asks && !!namesakes.confirmed);
  // A correction does not wait for the CNP: without it no partner is created here.
  const optionalCnp = existing || !!known;
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const value: Record<string, string> = {};
    for (const field of ['lastName', 'initial', 'firstName', 'address', 'phone', 'email'])
      if (entered(data, field)) value[field] = entered(data, field);
    const cnp = entered(data, 'cnp');
    if (asks && !namesakes.choice) return setProblem(undecided('titularul'));
    setProblem('');
    setBusy(true);
    let kept = false;
    const saved = await act(
      async () => {
        const id =
          partyId ?? namesakes.confirmed ?? (cnp ? await create('holder', name) : undefined);
        if (id) setOwn({ name, partyId: id });
        const answer = { ...value, ...(id ? { partyId: id } : {}) };
        if (answered.current !== JSON.stringify(answer)) {
          await state(answer);
          answered.current = JSON.stringify(answer);
        }
        kept = true;
        // The CNP comes last: refused, it is asked for again beside the holder already kept.
        return id && cnp ? seal(id, cnp) : true;
      },
      (recorded) =>
        recorded ? 'Titularul a fost înregistrat.' : `Titularul a fost înregistrat. ${cnpKept}`,
      (reason) =>
        setProblem(
          kept
            ? `Titularul a fost înregistrat, dar CNP-ul nu. ${failure(reason, '')}`.trim()
            : failure(reason, 'Titularul nu a putut fi înregistrat.'),
        ),
    );
    setBusy(false);
    if (saved) onDone();
  };
  return (
    <form className="acc-activity-form" aria-label="Titular" onSubmit={submit}>
      <div className="acc-activity-fields">
        <TextField
          label="Nume"
          name="lastName"
          defaultValue={known?.lastName}
          onChange={(lastName) => setTyped((current) => ({ ...current, lastName }))}
          isRequired
        />
        <TextField
          label="Prenume"
          name="firstName"
          defaultValue={known?.firstName}
          onChange={(firstName) => setTyped((current) => ({ ...current, firstName }))}
          isRequired
        />
        <TextField
          label="Inițiala tatălui (opțional)"
          name="initial"
          maxLength={3}
          defaultValue={known?.initial}
        />
        {withCnp ? (
          <TextField
            label={optionalCnp ? keptCnpLabel : 'CNP'}
            name="cnp"
            inputMode="numeric"
            autoComplete="off"
            maxLength={13}
            description={cnpOnce}
            isRequired={!optionalCnp}
            validate={optionalCnp ? keptCnpProblem : cnpProblem}
          />
        ) : null}
        <TextField
          label="Domiciliul fiscal"
          name="address"
          className="acc-activity-wide"
          defaultValue={known?.address}
          isRequired
        />
        <TextField
          label="Telefon (opțional)"
          name="phone"
          type="tel"
          maxLength={15}
          defaultValue={known?.phone}
        />
        <TextField
          label="E-mail (opțional)"
          name="email"
          type="email"
          defaultValue={known?.email}
        />
      </div>
      {asks ? (
        <Namesakes
          people={namesakes.matches}
          who="titularul"
          value={namesakes.choice}
          onChange={namesakes.choose}
        />
      ) : null}
      <FormFoot
        problem={problem}
        busy={busy}
        onCancel={known ? onDone : undefined}
        label="Salvează titularul"
      />
    </form>
  );
}

/** A CNP is kept once: the engine replaces none, so another one typed later changes nothing. */
const cnpKept = 'CNP-ul era deja înregistrat și a rămas neschimbat.';

/** Records who the holder is: the answer is kept whole, with the partner it names. */
function useStateHolder() {
  const { invoke } = useWorkspace();
  return async (value: HolderAnswer) => {
    const asked = await invoke<{ id: string }>('questions.ask', {
      kind: 'pit.holder',
      subject: { kind: 'company', id: 'company' },
      params: {},
    });
    await invoke('questions.answer', { questionId: asked.id, value });
  };
}

/**
 * A person as a partner, and their CNP, sealed: the one the D212 takes it from. The form keeps
 * whom it created and which CNP it recorded, by its own `place` for the person and their name:
 * refused further on and sent again, it goes on with the same person.
 */
function useRecordPerson() {
  const { invoke } = useWorkspace();
  const created = useRef(new Map<string, string>());
  const recorded = useRef(new Map<string, string>());
  return {
    create: async (place: string, name: string) => {
      const key = JSON.stringify([place, name]);
      const known = created.current.get(key);
      if (known) return known;
      const { id } = await invoke<{ id: string }>('parties.create', {
        kind: 'ro_individual',
        country: 'RO',
        name,
      });
      created.current.set(key, id);
      return id;
    },
    /** False when the partner had a CNP already, which stays. */
    seal: async (partyId: string, cnp: string) => {
      if (recorded.current.get(partyId) === cnp) return true;
      try {
        await invoke('parties.recordCnp', { partyId, cnp });
      } catch (reason) {
        if (reason instanceof ApiError && reason.code === 'CNP_RECORDED') return false;
        throw reason;
      }
      recorded.current.set(partyId, cnp);
      return true;
    },
  };
}

/** The holder's partner and their CNP on their own: for the partner the holder names, for another
 * of that name, or for a new one. */
function CnpForm({
  known,
  partyId,
  people,
  onDone,
  onCancel,
}: {
  known: HolderAnswer;
  /** Null asks which partner it is. */
  partyId: string | null;
  people: readonly Party[];
  onDone: () => void;
  onCancel?: () => void;
}) {
  const { act } = useWorkspace();
  const { create, seal } = useRecordPerson();
  const state = useStateHolder();
  const name = holderName(known);
  const namesakes = useNamesakes(people, name);
  const asks = !partyId && namesakes.matches.length > 0;
  const confirmed = asks ? namesakes.confirmed : null;
  const [problem, setProblem] = useState('');
  const [busy, setBusy] = useState(false);
  return (
    <form
      className="acc-activity-form"
      aria-label="CNP"
      onSubmit={async (event) => {
        event.preventDefault();
        const cnp = entered(new FormData(event.currentTarget), 'cnp');
        if (asks && !namesakes.choice) return setProblem(undecided('titularul'));
        setProblem('');
        setBusy(true);
        const saved = await act(
          async () => {
            const id = partyId ?? confirmed ?? (await create('holder', name));
            if (id !== known.partyId) await state({ ...known, partyId: id });
            return cnp ? seal(id, cnp) : true;
          },
          (recorded) =>
            !recorded
              ? cnpKept
              : cnp
                ? 'CNP-ul a fost înregistrat.'
                : 'Partenerul titularului a fost ales.',
          (reason) => setProblem(failure(reason, 'CNP-ul nu a putut fi înregistrat.')),
        );
        setBusy(false);
        if (saved) onDone();
      }}
    >
      {asks ? (
        <Namesakes
          people={namesakes.matches}
          who="titularul"
          value={namesakes.choice}
          onChange={namesakes.choose}
        />
      ) : null}
      <div className="acc-activity-fields">
        <TextField
          label={confirmed ? keptCnpLabel : 'CNP-ul titularului'}
          name="cnp"
          inputMode="numeric"
          autoComplete="off"
          maxLength={13}
          description={cnpOnce}
          isRequired={!confirmed}
          validate={confirmed ? keptCnpProblem : cnpProblem}
        />
      </div>
      <FormFoot
        problem={problem}
        busy={busy}
        label={asks ? 'Salvează partenerul' : 'Salvează CNP-ul'}
        onCancel={onCancel}
      />
    </form>
  );
}

export function FormFoot({
  problem,
  busy,
  label,
  onCancel,
}: {
  problem: string;
  busy: boolean;
  label: string;
  onCancel?: () => void;
}) {
  return (
    <>
      {problem ? (
        <p role="alert" className="acc-error">
          {problem}
        </p>
      ) : null}
      <div className="acc-form-actions">
        <Button type="submit" variant="primary" isDisabled={busy}>
          {label}
        </Button>
        {onCancel ? (
          <Button variant="quiet" onPress={onCancel}>
            Renunță
          </Button>
        ) : null}
      </div>
    </>
  );
}

/** An IF's members and shares, by the agreement in force. */
function Members() {
  const { can, evidence } = useWorkspace();
  const day = useYearDay();
  const agreements = useAgreements();
  const [editing, setEditing] = useState(false);
  const area = useFormFocus(editing);
  const agreement = agreementOn(agreements.data ?? [], day);
  const allowed = can('if.members.record');
  const file = evidence.find((kept) => kept.id === agreement?.evidenceId);
  return (
    <section ref={area} className="acc-activity-part" aria-labelledby="members-heading">
      <div className="acc-activity-head">
        <h2 id="members-heading">Membrii întreprinderii familiale</h2>
        {agreement && allowed && !editing ? (
          <Button size="small" variant="quiet" data-opener onPress={() => setEditing(true)}>
            Act adițional
          </Button>
        ) : null}
      </div>
      {agreements.error ? (
        <>
          <p role="alert" className="acc-error">
            {agreements.error}
          </p>
          <NotRead />
        </>
      ) : !can('if.members.list') ? (
        <p className="acc-hint">Nu ai acces la membrii întreprinderii.</p>
      ) : !agreements.data ? (
        <Reading failed={false} />
      ) : editing || (!agreement && allowed) ? (
        <AgreementForm known={agreement} onDone={() => setEditing(false)} />
      ) : agreement ? (
        <>
          <table className="acc-register-table">
            <caption>
              De la {formatDate(agreement.effectiveFrom)}
              {file ? (
                <>
                  {' · '}
                  <EvidenceLink id={file.id}>{file.filename}</EvidenceLink>
                </>
              ) : null}
            </caption>
            <thead>
              <tr>
                <th scope="col" className="acc-text">
                  Membru
                </th>
                <th scope="col">Cota</th>
              </tr>
            </thead>
            <tbody>
              {agreement.members.map((member, index) => (
                <tr key={member.partyId}>
                  <td className="acc-text" data-label="Membru">
                    {memberName(member.name, index)}
                    {member.representative ? (
                      <>
                        {' '}
                        <Chip>reprezentant</Chip>
                      </>
                    ) : null}
                  </td>
                  <td data-label="Cota">{member.quota.replace('.', ',')}%</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      ) : (
        <p className="acc-empty">Membrii nu sunt înregistrați.</p>
      )}
    </section>
  );
}

type MemberRow = {
  key: number;
  partyId: string | null;
  quota?: string;
  /** The name typed for a new person, and whether a partner of that name is the member. */
  name?: string;
  namesake?: string;
};

/** The agreement's members: people already kept as partners, or new ones with their CNP. */
function AgreementForm({ known, onDone }: { known: MemberAgreement | null; onDone: () => void }) {
  const { can, invoke, act, years } = useWorkspace();
  const { people } = usePeople();
  const { create, seal } = useRecordPerson();
  const document = useEvidenceChoice();
  const [rows, setRows] = useState<MemberRow[]>(
    known
      ? known.members.map((member, key) => ({ key, partyId: member.partyId, quota: member.quota }))
      : [
          { key: 0, partyId: null },
          { key: 1, partyId: null },
        ],
  );
  const [representative, setRepresentative] = useState<string | null>(
    String(Math.max(0, known?.members.findIndex((member) => member.representative) ?? 0)),
  );
  const [problem, setProblem] = useState('');
  const [busy, setBusy] = useState(false);
  const change = (key: number, changes: Partial<MemberRow>) =>
    setRows((current) => current.map((row) => (row.key === key ? { ...row, ...changes } : row)));
  const twice = useMemo(() => namesakesAmong(people ?? []), [people]);
  const { detail } = usePersonDetail(twice.size > 0);
  /** The partners a new member's name may already be; none for a person chosen from the list. */
  const namesakesOf = (row: MemberRow) =>
    row.partyId ? [] : (people ?? []).filter((person) => sameName(person.name, row.name ?? ''));
  const confirmedOf = (row: MemberRow) =>
    namesakesOf(row).find((person) => person.id === row.namesake)?.id ?? null;
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const quotas = rows.map((row) => percentInput(entered(data, `quota-${row.key}`)));
    if (quotas.some((quota) => quota === null)) return setProblem('Scrie cotele ca procente.');
    if (rows.some((row) => namesakesOf(row).length && !row.namesake))
      return setProblem(undecided('membrul'));
    if (!document.chosen) return setProblem('Alege acordul de constituire.');
    setProblem('');
    setBusy(true);
    const saved = await act(
      async () => {
        const members: { partyId: string; quota: string; representative: boolean }[] = [];
        const unchanged: string[] = [];
        for (const [index, row] of rows.entries()) {
          const name = row.partyId
            ? (people?.find((person) => person.id === row.partyId)?.name ?? '')
            : entered(data, `name-${row.key}`);
          const cnp = entered(data, `cnp-${row.key}`);
          const partyId = row.partyId ?? confirmedOf(row) ?? (await create(String(row.key), name));
          if (cnp && !(await seal(partyId, cnp))) unchanged.push(name);
          members.push({
            partyId,
            quota: quotas[index]!,
            representative: String(row.key) === representative,
          });
        }
        await invoke('if.members.record', {
          effectiveFrom: entered(data, 'effectiveFrom'),
          members,
          evidenceId: await document.resolve(),
        });
        return unchanged;
      },
      (unchanged) =>
        (unchanged as string[]).length
          ? `Membrii au fost înregistrați. CNP deja înregistrat, rămas neschimbat: ${(unchanged as string[]).join(', ')}.`
          : 'Membrii au fost înregistrați.',
      (reason) => setProblem(failure(reason, 'Membrii nu au putut fi înregistrați.')),
    );
    setBusy(false);
    if (saved) onDone();
  };
  const nameOf = (row: MemberRow, index: number) =>
    people?.find((person) => person.id === row.partyId)?.name ?? `Membrul ${index + 1}`;
  return (
    <form className="acc-activity-form" aria-label="Acordul de constituire" onSubmit={submit}>
      {rows.map((row, index) => (
        <fieldset key={row.key} className="acc-activity-member">
          <legend>Membrul {index + 1}</legend>
          <div className="acc-activity-fields">
            {people?.length ? (
              <Select
                label="Persoană"
                options={[
                  { id: 'new', label: 'Persoană nouă' },
                  ...people.map((person) => ({
                    id: person.id,
                    label: twice.has(person.id)
                      ? `${person.name} (${detail(person)})`
                      : person.name,
                  })),
                ]}
                value={row.partyId ?? 'new'}
                onChange={(id) => change(row.key, { partyId: id === 'new' ? null : id })}
              />
            ) : null}
            {row.partyId ? (
              can('parties.recordCnp') ? (
                <TextField
                  key={row.partyId}
                  label={keptCnpLabel}
                  name={`cnp-${row.key}`}
                  inputMode="numeric"
                  autoComplete="off"
                  maxLength={13}
                  description={cnpOnce}
                  validate={keptCnpProblem}
                />
              ) : null
            ) : (
              <>
                <TextField
                  label="Nume și prenume"
                  name={`name-${row.key}`}
                  defaultValue={row.name}
                  onChange={(name) => change(row.key, { name, namesake: undefined })}
                  isRequired
                />
                <TextField
                  label={confirmedOf(row) ? keptCnpLabel : 'CNP'}
                  name={`cnp-${row.key}`}
                  inputMode="numeric"
                  autoComplete="off"
                  maxLength={13}
                  description={cnpOnce}
                  isRequired={!confirmedOf(row)}
                  validate={confirmedOf(row) ? keptCnpProblem : cnpProblem}
                />
              </>
            )}
            <TextField
              label="Cota (%)"
              name={`quota-${row.key}`}
              inputMode="decimal"
              defaultValue={row.quota?.replace('.', ',')}
              isRequired
            />
            {namesakesOf(row).length ? (
              <Namesakes
                people={namesakesOf(row)}
                who="membrul"
                value={row.namesake ?? null}
                onChange={(namesake) => change(row.key, { namesake })}
              />
            ) : null}
          </div>
          {rows.length > 2 ? (
            <IconButton
              label={`Scoate membrul ${index + 1}`}
              icon={icons.close}
              size="small"
              onPress={() => setRows((current) => current.filter((item) => item !== row))}
            />
          ) : null}
        </fieldset>
      ))}
      <div>
        <Button
          size="small"
          variant="quiet"
          onPress={() =>
            setRows((current) => [
              ...current,
              { key: Math.max(...current.map((row) => row.key)) + 1, partyId: null },
            ])
          }
        >
          {icons.plus}
          Încă un membru
        </Button>
      </div>
      <div className="acc-activity-fields">
        <Select
          label="Reprezentant"
          options={rows.map((row, index) => ({ id: String(row.key), label: nameOf(row, index) }))}
          value={representative}
          onChange={setRepresentative}
        />
        <DateField
          label="De la"
          name="effectiveFrom"
          defaultValue={known ? undefined : years.find((year) => year.kind === 'financial')?.from}
          isRequired
        />
        <EvidenceField
          choice={document}
          label={known ? 'Act adițional' : 'Acord de constituire'}
          placeholder="Alege documentul"
        />
      </div>
      <FormFoot
        problem={problem}
        busy={busy}
        label="Salvează membrii"
        onCancel={known ? onDone : undefined}
      />
    </form>
  );
}

/** The activities the income comes from, each with the way its net income is set. */
function Sources() {
  const { can } = useWorkspace();
  const day = useYearDay();
  const sources = useIncomeSources();
  const [editing, setEditing] = useState<string | null>(null);
  const area = useFormFocus(editing);
  const allowed = can('pfa.sources.record');
  const items = sources.data ?? [];
  return (
    <section ref={area} className="acc-activity-part" aria-labelledby="sources-heading">
      <div className="acc-activity-head">
        <h2 id="sources-heading">Activități</h2>
        {items.length && allowed && editing !== 'new' ? (
          <Button size="small" variant="quiet" data-opener="new" onPress={() => setEditing('new')}>
            {icons.plus}
            Activitate nouă
          </Button>
        ) : null}
      </div>
      {sources.error ? (
        <>
          <p role="alert" className="acc-error">
            {sources.error}
          </p>
          <NotRead />
        </>
      ) : !can('pfa.sources.list') ? (
        <p className="acc-hint">Nu ai acces la activități.</p>
      ) : !sources.data ? (
        <Reading failed={false} />
      ) : !items.length && editing !== 'new' ? (
        <EmptyState
          message="Nicio activitate înregistrată."
          action={
            allowed ? { label: 'Adaugă activitatea', onPress: () => setEditing('new') } : undefined
          }
        />
      ) : null}
      {editing === 'new' ? <SourceForm onDone={() => setEditing(null)} /> : null}
      {items.map((source) => {
        const version = versionOn(source, day);
        return (
          <article key={source.sourceId} className="acc-activity-source">
            <div className="acc-activity-head">
              <h3>{version.name}</h3>
              {allowed && editing !== source.sourceId ? (
                <Button
                  size="small"
                  variant="quiet"
                  data-opener={source.sourceId}
                  aria-label={`Schimbă activitatea ${version.name}`}
                  onPress={() => setEditing(source.sourceId)}
                >
                  Schimbă
                </Button>
              ) : null}
            </div>
            {editing === source.sourceId ? (
              <SourceForm source={source} onDone={() => setEditing(null)} />
            ) : (
              <SourceFacts version={version} />
            )}
            {source.versions.length > 1 ? (
              <details className="acc-disclosure">
                <summary>Istoric</summary>
                <ul>
                  {source.versions.map((item) => (
                    <li key={item.seq}>
                      De la {formatDate(item.effectiveFrom)}: {item.name},{' '}
                      {methodChoices.find((choice) => choice.id === methodOf(item))?.label}
                    </li>
                  ))}
                </ul>
              </details>
            ) : null}
          </article>
        );
      })}
    </section>
  );
}

function SourceFacts({ version }: { version: SourceVersion }) {
  const rows: [string, string][] = [
    ['Mod de impunere', methodChoices.find((choice) => choice.id === methodOf(version))!.label],
    ['Cod CAEN', version.caen],
    ['Sediu', `${version.place}, ${version.county}`],
    ['Început la', formatDate(version.startedOn)],
    ...(version.authorization
      ? [
          [
            'Autorizație',
            `${version.authorization.number} din ${formatDate(version.authorization.date)}`,
          ] as [string, string],
        ]
      : []),
    ...(version.suspension
      ? [
          [
            'Suspendată',
            `de la ${formatDate(version.suspension.from)}${version.suspension.to ? ` până la ${formatDate(version.suspension.to)}` : ''}`,
          ] as [string, string],
        ]
      : []),
    ...(version.endedOn ? [['Încetată la', formatDate(version.endedOn)] as [string, string]] : []),
  ];
  return (
    <dl className="acc-work-details">
      {rows.map(([label, value]) => (
        <div key={label}>
          <dt>{label}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

/** A new activity, or its next version from a day. */
function SourceForm({ source, onDone }: { source?: IncomeSource; onDone: () => void }) {
  const { invoke, act, years } = useWorkspace();
  const last = source?.versions.at(-1);
  const document = useEvidenceChoice();
  const [method, setMethod] = useState<MethodChoice | null>(last ? methodOf(last) : null);
  const [liberal, setLiberal] = useState(last ? String(last.liberal) : 'false');
  const [problem, setProblem] = useState('');
  const [busy, setBusy] = useState(false);
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const field = (name: string) => entered(data, name);
    if (!method) return setProblem('Alege modul de impunere.');
    if (!!field('authorizationNumber') !== !!field('authorizationDate'))
      return setProblem('Completează numărul și data autorizației.');
    if (!document.chosen) return setProblem('Alege documentul activității.');
    setProblem('');
    setBusy(true);
    const saved = await act(
      async () =>
        invoke('pfa.sources.record', {
          ...(source ? { sourceId: source.sourceId } : {}),
          effectiveFrom: source ? field('effectiveFrom') : field('startedOn'),
          name: field('name'),
          caen: field('caen'),
          place: field('place'),
          county: field('county').toUpperCase(),
          ...(field('authorizationNumber')
            ? {
                authorization: {
                  number: field('authorizationNumber'),
                  date: field('authorizationDate'),
                },
              }
            : {}),
          startedOn: field('startedOn'),
          ...(field('suspendedFrom')
            ? {
                suspension: {
                  from: field('suspendedFrom'),
                  ...(field('suspendedTo') ? { to: field('suspendedTo') } : {}),
                },
              }
            : {}),
          ...(field('endedOn') ? { endedOn: field('endedOn') } : {}),
          liberal: liberal === 'true',
          ...methodInput(method),
          evidenceId: await document.resolve(),
        }),
      'Activitatea a fost înregistrată.',
      (reason) => setProblem(failure(reason, 'Activitatea nu a putut fi înregistrată.')),
    );
    setBusy(false);
    if (saved) onDone();
  };
  return (
    <form
      className="acc-activity-form"
      aria-label={source ? `Activitatea ${last?.name}` : 'Activitate nouă'}
      onSubmit={submit}
    >
      <div className="acc-activity-fields">
        <TextField
          label="Denumirea activității"
          name="name"
          className="acc-activity-wide"
          defaultValue={last?.name}
          minLength={2}
          maxLength={200}
          isRequired
        />
        <TextField
          label="Cod CAEN"
          name="caen"
          inputMode="numeric"
          maxLength={4}
          defaultValue={last?.caen}
          isRequired
          validate={(value) => (/^\d{4}$/.test(value) ? null : 'Codul CAEN are patru cifre.')}
        />
        <DateField
          label="Început la"
          name="startedOn"
          defaultValue={last?.startedOn ?? years.find((year) => year.kind === 'financial')?.from}
          isRequired
        />
        <TextField
          label="Sediu"
          name="place"
          defaultValue={last?.place}
          minLength={2}
          maxLength={300}
          isRequired
        />
        <TextField
          label="Județ (prescurtat)"
          name="county"
          maxLength={2}
          defaultValue={last?.county}
          isRequired
          validate={(value) =>
            /^[a-zA-Z]{1,2}$/.test(value.trim()) ? null : 'Scrie prescurtarea: CJ, IS, B.'
          }
        />
        <TextField
          label="Autorizație, număr"
          name="authorizationNumber"
          maxLength={60}
          defaultValue={last?.authorization?.number}
        />
        <DateField
          label="Autorizație, data"
          name="authorizationDate"
          defaultValue={last?.authorization?.date}
        />
        <Select
          label="Mod de impunere"
          options={methodChoices}
          value={method}
          onChange={(id) => setMethod(id as MethodChoice | null)}
        />
        <Select
          label="Profesie liberală"
          options={[
            { id: 'false', label: 'Nu' },
            { id: 'true', label: 'Da' },
          ]}
          value={liberal}
          onChange={(id) => id && setLiberal(id)}
        />
        {source ? (
          <>
            <DateField label="Schimbarea se aplică de la" name="effectiveFrom" isRequired />
            <DateField
              label="Încetată la (opțional)"
              name="endedOn"
              defaultValue={last?.endedOn ?? undefined}
            />
            <DateField
              label="Suspendată de la (opțional)"
              name="suspendedFrom"
              defaultValue={last?.suspension?.from}
            />
            <DateField
              label="Suspendată până la (opțional)"
              name="suspendedTo"
              defaultValue={last?.suspension?.to ?? undefined}
            />
          </>
        ) : null}
        <EvidenceField choice={document} placeholder="Certificat sau opțiune" />
      </div>
      <FormFoot problem={problem} busy={busy} label="Salvează activitatea" onCancel={onDone} />
    </form>
  );
}

/** The people kept as partners, each told apart from another of the same name or the holder's. */
export function usePersonOptions(enabled = true) {
  const { form } = useWorkspace();
  const { people } = usePeople();
  const holder = useHolder(enabled && form !== 'if');
  // One with the holder's name who was not said to be the holder may be someone else.
  const unclear = useMemo(() => {
    const twice = namesakesAmong(people ?? []);
    for (const person of people ?? [])
      if (person.id !== holder.partyId && sameName(person.name, holder.name)) twice.add(person.id);
    return twice;
  }, [people, holder.partyId, holder.name]);
  const { detail } = usePersonDetail(enabled && unclear.size > 0);
  return (people ?? []).map((person) => ({
    id: person.id,
    name: unclear.has(person.id) ? `${person.name} (${detail(person)})` : person.name,
  }));
}

/** A person kept as a partner, for a return or for the owner's account. */
export function PersonField({
  label,
  value,
  onChange,
}: {
  label: string;
  value: string | null;
  onChange: (id: string | null) => void;
}) {
  const options = usePersonOptions();
  return (
    <ComboBox
      label={label}
      options={options}
      value={value}
      onChange={onChange}
      emptyMessage="Nicio persoană înregistrată"
    />
  );
}
