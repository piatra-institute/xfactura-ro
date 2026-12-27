'use client';

import { useState, type FormEvent } from 'react';
import { FormFoot, PersonField, useHolder, useIncomeSources } from './activity';
import { companyPath } from './api';
import type { Declaration } from './deadlines';
import { EvidenceField, useEvidenceChoice } from './evidence-field';
import { formatAmount, formatDate } from './format';
import { SectionLink } from './navigation';
import { compareD212, d212Summary, hiddenText, sourcesOfYear } from './pfa-model';
import { useFormFocus } from './presentation';
import type { Question } from './questions';
import { failure } from './register-common';
import { RegisterItems, useFacts, type OpenEntry } from './register-items';
import { useAccountingData } from './use-data';
import { Button, Chip, DateField, Select, TextField } from './ui';
import { useWorkspace } from './workspace';

/** One person's declaration of a year: the holder's, or a member's with their name. */
export type D212Person = { partyId: string; name: string } | null;

/** The versions of one person's return, oldest first. */
export const versionsOf = (artifacts: readonly Declaration[], person: D212Person) =>
  artifacts.filter(
    (artifact) => (d212Summary(artifact)?.partyId ?? null) === (person?.partyId ?? null),
  );

const figure = (value: string | null) =>
  value === null || value === hiddenText ? (value ?? '') : formatAmount(value);

/** What the return declares, beside the version before it. */
export function D212Figures({
  current,
  earlier,
}: {
  current: Declaration;
  earlier: Declaration | null;
}) {
  const summary = d212Summary(current);
  if (!summary) return null;
  const before = earlier ? d212Summary(earlier) : null;
  const rows = compareD212(summary, before);
  return (
    <div className="acc-d212-figures">
      <div className="acc-table-scroll">
        <table className="acc-register-table">
          <caption>Sume în RON</caption>
          <thead>
            <tr>
              <th scope="col" className="acc-text">
                Element
              </th>
              {before ? <th scope="col">Versiunea anterioară</th> : null}
              <th scope="col">{before ? 'Versiunea nouă' : 'Declarat'}</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.key} data-changed={row.changed || undefined}>
                <td className="acc-text" data-label="Element">
                  {row.label}
                  {row.changed ? (
                    <>
                      {' '}
                      <Chip tone="warning">schimbat</Chip>
                    </>
                  ) : null}
                </td>
                {before ? <td data-label="Versiunea anterioară">{figure(row.before)}</td> : null}
                <td data-label={before ? 'Versiunea nouă' : 'Declarat'}>{figure(row.after)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {summary.redacted && !summary.notes.some((note) => note.code === 'PIT_PERSONAL_WITHHELD') ? (
        <p className="acc-hint">
          Unele date personale din declarație sunt ascunse pentru rolul tău.
        </p>
      ) : null}
      {summary.unlisted.includes('cassOther') ? (
        <p className="acc-hint">
          CASS pentru celelalte venituri declarate nu este în tabel; se vede în fișierul
          declarației.
        </p>
      ) : null}
      {summary.notes.length ? (
        <ul className="acc-register-issues">
          {summary.notes.map((note, index) => (
            <li key={index}>
              <p>{note.message}</p>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

/** What a D212 needs besides the books, the profile and what was stated about the year, for the
 * holder or for a member. */
export function D212Preparation({
  period,
  person,
  replaces,
  disabled,
  submit,
}: {
  period: string;
  person: D212Person;
  /** The version this one replaces was already prepared. */
  replaces: boolean;
  disabled: boolean;
  submit: (options: Record<string, unknown>) => Promise<unknown>;
}) {
  const year = Number(period);
  const recorded = useHolder(!person);
  const sources = useIncomeSources();
  const own = sourcesOfYear(sources.data ?? [], year);
  const facts = useFacts(year, !!person);
  const [adding, setAdding] = useState<OpenEntry | null>(null);
  const [holder, setHolder] = useState<string | null | undefined>(undefined);
  const [rectifies, setRectifies] = useState('none');
  const [problem, setProblem] = useState('');
  /** Nobody said yet how this member stands with CAS and CASS, which their return needs. */
  const unstated =
    !!person &&
    !!facts.data &&
    !facts.data.items.some((fact) => fact.kind === 'pit.member' && fact.partyId === person.partyId);
  // The holder is the partner recorded as such, until another is chosen; no one is assumed.
  const holderPartyId = person?.partyId ?? (holder === undefined ? recorded.partyId : holder);
  const send = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const field = (name: string) => String(data.get(name) ?? '').trim();
    if (!holderPartyId) return setProblem('Alege titularul.');
    if (unstated) return setProblem('Adaugă situația membrului pentru CAS și CASS.');
    setProblem('');
    const taxpayer: Record<string, string> = {};
    if (person)
      for (const name of ['lastName', 'initial', 'firstName', 'address', 'phone', 'email'])
        if (field(name)) taxpayer[name] = field(name);
    void submit({
      holderPartyId,
      ...(person
        ? {
            taxpayer,
            association: { number: field('associationNumber'), date: field('associationDate') },
          }
        : {}),
      ...(field('iban') ? { iban: field('iban').replace(/\s+/g, '') } : {}),
      ...(rectifies !== 'none' ? { rectifies } : {}),
    });
  };
  return (
    <div className="acc-d212-prepare">
      <RegisterItems
        year={year}
        sources={own}
        norm={own.some((source) => source.versions.some((version) => version.method === 'norma'))}
        person={person?.partyId}
        open={adding}
        onOpen={setAdding}
      />
      {unstated ? (
        <div className="acc-form-actions">
          <Button
            onPress={() => setAdding({ slot: { kind: 'member', year }, partyId: person.partyId })}
          >
            Situația membrului pentru CAS și CASS
          </Button>
        </div>
      ) : null}
      <form
        className="acc-activity-form"
        aria-label={person ? `Declarația unică, ${person.name}` : 'Declarația unică'}
        onSubmit={send}
      >
        <div className="acc-activity-fields">
          {person ? (
            <>
              <TextField label="Nume" name="lastName" isRequired />
              <TextField label="Prenume" name="firstName" isRequired />
              <TextField label="Inițiala tatălui (opțional)" name="initial" maxLength={3} />
              <TextField
                label="Domiciliul fiscal"
                name="address"
                className="acc-activity-wide"
                isRequired
              />
              <TextField
                label="Acordul înregistrat la ANAF, număr"
                name="associationNumber"
                maxLength={50}
                isRequired
              />
              <DateField
                label="Acordul înregistrat la ANAF, data"
                name="associationDate"
                isRequired
              />
            </>
          ) : (
            <PersonField label="Titular" value={holderPartyId} onChange={setHolder} />
          )}
          <TextField label="IBAN pentru restituiri (opțional)" name="iban" maxLength={42} />
          {replaces ? (
            <Select
              label="Declarație rectificativă"
              options={[
                { id: 'none', label: 'Nu' },
                { id: 'income', label: 'Pentru veniturile realizate' },
                { id: 'option', label: 'Pentru opțiunea de CASS' },
                { id: 'both', label: 'Pentru amândouă' },
              ]}
              value={rectifies}
              onChange={(id) => id && setRectifies(id)}
            />
          ) : null}
        </div>
        <FormFoot
          problem={problem}
          busy={disabled}
          label={replaces ? 'Pregătește versiunea nouă' : 'Pregătește declarația'}
        />
      </form>
    </div>
  );
}

/** What a filing is about: the return and the year and, in an IF, whose return it is. */
const filingSubject = (kind: string, period: string, person: D212Person) => ({
  kind: 'obligation',
  id: [kind, period, ...(person ? [person.partyId] : [])].join('/'),
});

/** A return filed on ANAF's site: its registration number, its day and its receipt. */
export function FiledByHand({
  kind,
  period,
  person = null,
}: {
  kind: string;
  period: string;
  person?: D212Person;
}) {
  const { can, invoke, act, company, evidence } = useWorkspace();
  const receipt = useEvidenceChoice();
  const [editing, setEditing] = useState(false);
  const area = useFormFocus(editing);
  const [problem, setProblem] = useState('');
  const [busy, setBusy] = useState(false);
  const subject = filingSubject(kind, period, person);
  const title = person ? `Depunerea la ANAF, ${person.name}` : 'Depunerea la ANAF';
  const questions = useAccountingData<Question[]>(
    'questions.list',
    { limit: 200 },
    can('questions.list'),
    true,
  );
  const answer = questions.data?.findLast(
    (question) =>
      question.kind === 'obligation.filed' &&
      question.subject.id === subject.id &&
      question.status === 'answered',
  )?.answer;
  const filed =
    answer && !answer.redacted
      ? (answer.value as { registrationNumber: string; submittedOn: string; evidenceId: string })
      : null;
  if (!can('questions.ask') || !can('questions.answer')) return null;
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    if (!receipt.chosen) return setProblem('Alege recipisa.');
    setProblem('');
    setBusy(true);
    const saved = await act(
      async () => {
        const evidenceId = await receipt.resolve();
        const asked = await invoke<{ id: string }>('questions.ask', {
          kind: 'obligation.filed',
          subject,
          params: { kind, period, ...(person ? { partyId: person.partyId } : {}) },
        });
        await invoke('questions.answer', {
          questionId: asked.id,
          value: {
            registrationNumber: String(data.get('registrationNumber') ?? '').trim(),
            submittedOn: String(data.get('submittedOn') ?? ''),
            evidenceId,
          },
        });
      },
      'Depunerea a fost înregistrată.',
      (reason) => setProblem(failure(reason, 'Depunerea nu a putut fi înregistrată.')),
    );
    setBusy(false);
    if (saved) setEditing(false);
  };
  return (
    <section ref={area} className="acc-activity-part" aria-label={title}>
      <div className="acc-activity-head">
        <h4>{title}</h4>
        {filed && !editing ? (
          <Button size="small" variant="quiet" data-opener onPress={() => setEditing(true)}>
            Înregistrează altă depunere
          </Button>
        ) : null}
      </div>
      {filed ? (
        <dl className="acc-work-details">
          <div>
            <dt>Număr de înregistrare</dt>
            <dd>{filed.registrationNumber}</dd>
          </div>
          <div>
            <dt>Data depunerii</dt>
            <dd>{formatDate(filed.submittedOn)}</dd>
          </div>
          <div>
            <dt>Recipisa</dt>
            <dd>
              <a href={`${companyPath(company.id)}/evidence/${filed.evidenceId}`}>
                {evidence.find((file) => file.id === filed.evidenceId)?.filename ?? 'Recipisa'}
              </a>
            </dd>
          </div>
        </dl>
      ) : null}
      {!filed || editing ? (
        <form className="acc-activity-form" aria-label={title} onSubmit={submit}>
          <div className="acc-activity-fields">
            <TextField
              label="Număr de înregistrare"
              name="registrationNumber"
              maxLength={60}
              isRequired
            />
            <DateField label="Data depunerii" name="submittedOn" isRequired />
            <EvidenceField choice={receipt} label="Recipisa" placeholder="Alege recipisa" />
          </div>
          <FormFoot
            problem={problem}
            busy={busy}
            label="Înregistrează depunerea"
            onCancel={editing ? () => setEditing(false) : undefined}
          />
        </form>
      ) : null}
    </section>
  );
}

/** Where the year's figures are read before the return is prepared. */
export const FiscalRegisterLink = () => (
  <SectionLink section="registers" filters={{ register: 'fiscal' }}>
    Registrul de evidență fiscală
  </SectionLink>
);
