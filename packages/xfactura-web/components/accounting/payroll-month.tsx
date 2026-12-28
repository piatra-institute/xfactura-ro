'use client';

import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import type { ProposalRead } from './effect-view';
import { EvidenceField, useEvidenceChoice } from './evidence-field';
import { FindingText } from './finding-text';
import { formatDate, formatInterval, formatMoney, formatMonth, todayInRomania } from './format';
import { PartyDialog } from './journal-entry';
import { SectionLink } from './navigation';
import { EntryForm } from './payroll-entry';
import {
  bookingStep,
  draftOf,
  entryOf,
  entryProblems,
  issueStep,
  principalOf,
  roundName,
  rowKey,
  said,
  termsIn,
  withoutCnp,
  type Absence,
  type Benefit,
  type Contract,
  type Employee,
  type EntryDraft,
  type MonthState,
  type Run,
  type Said,
  type Terms,
} from './payroll-model';
import type { OpenForm } from './payroll-people';
import { RunIssues, RunLines } from './payroll-run';
import { taxAuthorityOf } from './posting-model';
import { keepFocus, Refusals, useCurrent, useFieldProblems, usePreparation } from './preparation';
import { AskInPlace } from './question-answer';
import type { Question } from './questions';
import { useParties } from './reference-data';
import { useFormFocus } from './presentation';
import { EntryLink, failure } from './register-common';
import { ProposalCard } from './review';
import { Choice, Day } from './payroll-fields';
import { Button } from './ui';
import { useAccountingData } from './use-data';
import { useWorkspace } from './workspace';

type AbsencesRead = {
  items: { subject: { kind: string; id: string }; at: string; absences: Absence[] | null }[];
};
const absenceLabels = {
  medical: 'concediu medical',
  unpaid: 'concediu fără plată',
  other: 'altă absență',
  schedule: 'zile în afara programului de lucru',
};
const reasons = [
  { id: 'error', label: 'O eroare găsită după înregistrare' },
  { id: 'retroactive', label: 'O modificare retroactivă a contractului' },
];

/** What people answered about the month's absences and benefits. */
function useAnswers(month: string, paid: readonly string[]) {
  const { can } = useWorkspace();
  const absences = useAccountingData<AbsencesRead>(
    'payroll.absences.list',
    { month },
    can('payroll.absences.list'),
  );
  const benefits = useAccountingData<Question[]>(
    'questions.list',
    { kind: 'payroll.benefits', status: 'answered' },
    can('questions.list'),
    true,
  );
  return {
    absences: said<Absence>(
      (absences.data?.items ?? []).flatMap(({ subject, at, absences }) =>
        absences ? [{ subject, at, rows: absences }] : [],
      ),
      paid,
    ),
    benefits: said<Benefit>(
      (benefits.data ?? []).flatMap(({ subject, params, answer }) =>
        params.month === month && answer && !answer.redacted
          ? [{ subject, at: answer.at, rows: (answer.value as { benefits: Benefit[] }).benefits }]
          : [],
      ),
      paid,
    ),
    read: !!absences.data && !!benefits.data,
    current: !absences.unavailable && !benefits.unavailable,
    error: absences.error || benefits.error,
  };
}

/** Data kept for a contract's month, with the version of its terms it was kept under. */
type KeptDraft = { draft: EntryDraft; termsSeq: number };
/** What a month holds that no computation has yet: kept while another month, another register or
 * another section is shown. */
type Unsent = {
  /** What was kept for the computation, by contract. */
  drafts: Record<string, KeptDraft>;
  /** What the open form holds, before it is kept. */
  typed: { contractId: string; draft: EntryDraft } | null;
  editing: string | null;
  reason: string | null;
  documentId: string | null;
  file: File | null;
};
/** In milliseconds: the longest a double click takes, and the 80 after which the kit's button
 * presses itself when it was disabled under the pointer. */
const doubleClick = 600;
const nothing: Unsent = {
  drafts: {},
  typed: null,
  editing: null,
  reason: null,
  documentId: null,
  file: null,
};

/**
 * A month's payroll, in its order: what people say of its absences and benefits, what differs
 * from each contract, the computation with its problems, and its booking.
 */
export function PayrollMonth({
  month,
  employees,
  contracts,
  state,
  current: listsRead,
  onOpenPerson,
}: {
  month: string;
  employees: readonly Employee[];
  contracts: readonly Contract[];
  state: MonthState;
  /** Whether the lists above are the ones last read. */
  current: boolean;
  onOpenPerson: (open: OpenForm) => void;
}) {
  const { company, can, invoke, act, refresh, unsent } = useWorkspace();
  const unsentKey = `payroll:${month}`;
  const [found] = useState(() => (unsent.get(unsentKey) as Unsent | undefined) ?? nothing);
  const active = contracts.flatMap((contract) => {
    const terms = termsIn(contract, month);
    return terms ? [{ contract, terms }] : [];
  });
  const names = new Map(employees.map(({ id, name }) => [id, name]));
  const nameOf = (employeeId: string) => names.get(employeeId) ?? 'Salariat';
  const paid = [...new Set(active.map(({ terms }) => terms.employeeId))];
  const answers = useAnswers(month, paid);
  const [drafts, setDrafts] = useState(found.drafts);
  const [editing, setEditing] = useState(found.editing);
  const typed = useRef(found.typed);
  const [reason, setReason] = useState(found.reason);
  const document = useEvidenceChoice(found.documentId, found.file);
  const { documentId, file } = document;
  const keepUnsent = () =>
    unsent.set(unsentKey, { drafts, typed: typed.current, editing, reason, documentId, file });
  useEffect(() => {
    keepUnsent();
  });
  const closeForm = () => {
    typed.current = null;
    setEditing(null);
  };
  const [asking, setAsking] = useState(0);
  const [correcting, setCorrecting] = useState(0);
  const correction = useRef<HTMLFormElement>(null);
  useEffect(() => {
    if (correcting) correction.current?.querySelector('button')?.focus();
  }, [correcting]);
  const [problem, setProblem] = useState('');
  const [busy, setBusy] = useState(false);
  const [attempted, setAttempted] = useState(false);
  const running = useRef(false);
  /** When the last computation was sent, until the month's data changes. */
  const sentAt = useRef(-Infinity);
  const area = useFormFocus(editing);
  const result = useRef<HTMLHeadingElement>(null);
  const { current } = state;
  const booked = state.booked.at(-1) ?? null;
  const wrong = (current?.mismatches ?? []).some(({ severity }) => severity === 'block');
  const months = active.map(({ contract, terms }) => {
    const { contractId } = contract;
    const principal = principalOf(active, terms.employeeId) === contractId;
    const own = <Row extends { employeeId: string }>(answered: Said<Row>) =>
      answered.rows.filter(({ employeeId }) => employeeId === terms.employeeId);
    const absences = own(answers.absences);
    const benefits = principal ? own(answers.benefits) : [];
    const line = current?.lines.find((line) => line.contractId === contractId);
    const kept = drafts[contractId]?.draft;
    const draft = kept ?? draftOf(line?.entry, principal ? absences : [], benefits) ?? undefined;
    // Amounts entered under other terms, here or for the computation they are taken from, would
    // pay the earlier salary again.
    const outdated =
      !!draft?.items.some(({ kind }) => kind === 'salary') &&
      (kept
        ? drafts[contractId]!.termsSeq !== terms.seq
        : !!current?.mismatches?.some(
            (mismatch) => mismatch.code === 'RUN_TERMS' && mismatch.contractId === contractId,
          ));
    return {
      contractId,
      terms,
      name: nameOf(terms.employeeId),
      absences,
      medical: principal ? absences : [],
      benefits,
      draft,
      /** Whether the data comes from the computation in force, not from the form. */
      taken: !kept && !!draft,
      lost: kept ? [] : (line?.entry?.incomplete ?? []),
      problems: [
        ...entryProblems(draft, absences, benefits, principal),
        ...(outdated
          ? [
              {
                kind: 'wrong' as const,
                message: `Sumele lunii sunt cele dinaintea modificării contractului. Contractul prevede acum ${formatMoney(terms.baseSalary)}: verificați-le.`,
              },
            ]
          : []),
      ],
      // A month computed as it is stated asks nothing more of anyone.
      asks: wrong || !!kept || attempted || !line || line.issues.length > 0,
      issues: line?.issues ?? [],
    };
  });
  // The computation just made is what the person looks at next.
  const made = useRef(false);
  useEffect(() => {
    if (!made.current || !current || !listsRead) return;
    made.current = false;
    result.current?.focus();
  }, [current?.id, listsRead]);

  const compute = async (pressedAt: number) => {
    // One computation at a time.
    if (running.current) return;
    setAttempted(true);
    const lacking = [
      ...(!answers.absences.complete ? ['Răspundeți la întrebarea despre absențe.'] : []),
      ...(!answers.benefits.complete
        ? ['Răspundeți la întrebarea despre avantajele în natură.']
        : []),
      ...(months.some(({ problems }) => problems.length)
        ? ['Completați datele lunii la salariații de mai sus.']
        : []),
      ...(booked && !document.chosen ? ['Alegeți documentul corecției.'] : []),
    ];
    if (lacking.length) {
      setProblem(lacking.join('\n'));
      return;
    }
    running.current = true;
    sentAt.current = pressedAt;
    setBusy(true);
    setProblem('');
    let run: Pick<Run, 'lines'> | null = null;
    const saved = await act(
      async () => {
        const sent = !!document.file;
        const evidenceId = booked ? await document.resolve() : null;
        try {
          run = await invoke<Pick<Run, 'lines'>>('payroll.runs.prepare', {
            month,
            ...(booked ? { correction: { reason, evidenceId } } : {}),
            entries: months.flatMap(({ contractId, medical, benefits, draft }) => {
              const entry = entryOf(contractId, draft, medical, benefits);
              return entry ? [entry] : [];
            }),
          });
        } catch (cause) {
          // The file is kept though the computation was refused.
          if (sent) refresh();
          throw cause;
        }
      },
      'Statul de plată a fost calculat.',
      (cause) => setProblem(withoutCnp(failure(cause, 'Statul de plată nu a putut fi calculat.'))),
    );
    running.current = false;
    setBusy(false);
    const { lines } = (run as Pick<Run, 'lines'> | null) ?? { lines: [] };
    if (!saved) return;
    made.current = true;
    setAttempted(false);
    // What was computed is read back from the computation: the form no longer holds it, nor the
    // CNP and the diagnosis of a certificate, which are asked again if ever needed.
    const computed = new Set(
      lines.flatMap(({ contractId, issues }) => (issues.length ? [] : [contractId])),
    );
    setDrafts((all) => Object.fromEntries(Object.entries(all).filter(([id]) => !computed.has(id))));
  };

  const title = `Salariile lunii ${formatMonth(month)}`;
  if (!active.length)
    return (
      <section className="acc-payroll-month" aria-labelledby="payroll-month">
        <h3 id="payroll-month">{title}</h3>
        <p className="acc-empty">Niciun contract nu este în vigoare în această lună.</p>
      </section>
    );
  return (
    <section ref={area} className="acc-payroll-month" aria-labelledby="payroll-month">
      <h3 id="payroll-month">{title}</h3>
      <MonthStanding month={month} state={state} />
      {current ? (
        <Differences run={current} booked={state.settled}>
          {state.settled && can('payroll.runs.prepare') ? (
            <Button
              size="small"
              onPress={() => {
                setEditing(null);
                setCorrecting((times) => times + 1);
              }}
            >
              Corectează luna
            </Button>
          ) : null}
        </Differences>
      ) : null}
      {answers.error ? (
        <p role="alert" className="acc-error">
          {answers.error}
        </p>
      ) : null}
      <h4>Absențe și avantaje în natură</h4>
      {answers.read ? (
        <>
          <Answered
            said={answers.absences}
            none="Niciun salariat nu a absentat."
            open="Nu s-a răspuns încă la întrebarea despre absențe."
            row={(absence) =>
              `${nameOf(absence.employeeId)}: ${absenceLabels[absence.kind]}${absence.days ? ` (${absence.days})` : ''}, ${formatInterval(absence.from, absence.to)}`
            }
          />
          <AskInPlace
            shown
            request={asking}
            question={{
              kind: 'payroll.absences',
              subject: { kind: 'company', id: company.id },
              params: { month },
            }}
          />
          <Answered
            said={answers.benefits}
            none="Niciun salariat nu a primit avantaje în natură."
            open="Nu s-a răspuns încă la întrebarea despre avantajele în natură."
            row={(benefit) =>
              `${nameOf(benefit.employeeId)}: ${benefit.description}, ${formatMoney(benefit.value)}`
            }
          />
          <AskInPlace
            shown
            question={{
              kind: 'payroll.benefits',
              subject: { kind: 'company', id: company.id },
              params: { month },
            }}
          />
        </>
      ) : answers.error ? null : (
        <p aria-busy="true">Se încarcă…</p>
      )}
      <h4>Datele lunii</h4>
      <ul className="acc-register-issues acc-payroll-entries">
        {months.map(({ contractId, name, terms, draft, taken, lost, asks, problems }) => (
          <li key={contractId}>
            <div>
              <strong>{name}</strong>
              <span className="acc-cell-note">
                {taken
                  ? booked && (state.settled || !!current?.corrects)
                    ? `Contractul ${terms.number}: date preluate din ${state.settled ? 'statul de plată înregistrat' : 'corecția calculată'}`
                    : `Contractul ${terms.number}: date preluate din ultimul calcul`
                  : draft
                    ? 'Date completate pentru această lună'
                    : asks && problems.length
                      ? `Contractul ${terms.number}`
                      : `Contractul ${terms.number}: lună întreagă, ${formatMoney(terms.baseSalary)}`}
              </span>
              {lost.length ? (
                <p className="acc-hint">
                  Statul de plată mai cuprinde: {lost.join(', ')}. Aceste date nu s-au putut prelua;
                  completați-le din nou.
                </p>
              ) : null}
              {(asks ? problems : []).map(({ message, kind }) => (
                <p key={message} className={kind === 'wrong' ? 'acc-error' : 'acc-hint'}>
                  {message}
                </p>
              ))}
            </div>
            {can('payroll.runs.prepare') ? (
              <Button
                size="small"
                data-opener={contractId}
                aria-label={`Completează luna: ${name}, contractul ${terms.number}`}
                isDisabled={!answers.read}
                onPress={() => setEditing(contractId)}
              >
                Completează luna
              </Button>
            ) : null}
          </li>
        ))}
      </ul>
      {months
        .filter(({ contractId }) => contractId === editing)
        .map(({ contractId, name, terms, draft, medical, benefits, issues }) => (
          <EntryForm
            key={contractId}
            title={`${name} · contractul ${terms.number} · ${formatMonth(month)}`}
            draft={typed.current?.contractId === contractId ? typed.current.draft : draft}
            absences={medical}
            benefits={benefits}
            issues={issues}
            onCancel={closeForm}
            onTyped={(draft) => {
              typed.current = { contractId, draft };
              keepUnsent();
            }}
            onKeep={(kept) => {
              setDrafts((all) => ({
                ...all,
                [contractId]: { draft: kept, termsSeq: terms.seq },
              }));
              setProblem('');
              sentAt.current = -Infinity;
              closeForm();
            }}
          />
        ))}
      {can('payroll.runs.prepare') && !editing ? (
        <form
          ref={correction}
          className="acc-activity-form"
          aria-label="Calculul statului de plată"
          onSubmit={(event: FormEvent) => {
            event.preventDefault();
            // The second press of a double click, which the first one's answer may come before.
            if (event.timeStamp - sentAt.current < doubleClick) return;
            void compute(event.timeStamp);
          }}
        >
          {booked ? (
            <div className="acc-activity-fields">
              <Choice
                label="Motivul corecției"
                options={reasons}
                value={reason}
                onChange={setReason}
                isRequired
                className="acc-activity-wide"
              />
              <EvidenceField choice={document} label="Documentul corecției" />
            </div>
          ) : null}
          {problem ? (
            <p role="alert" className="acc-error acc-engine-message">
              {problem}
            </p>
          ) : null}
          <div className="acc-form-actions">
            <Button
              type="submit"
              variant={current ? 'secondary' : 'primary'}
              isDisabled={busy || !answers.current || !listsRead}
            >
              {booked
                ? 'Calculează corecția'
                : current
                  ? 'Calculează din nou'
                  : 'Calculează salariile'}
            </Button>
          </div>
        </form>
      ) : null}
      {current ? (
        <>
          <h4 ref={result} tabIndex={-1} className="acc-opened-heading">
            {current.corrects
              ? `Rezultatul calculului, ${roundName(current.round)}`
              : 'Rezultatul calculului'}
          </h4>
          <RunLines run={current} previous={state.previous} />
          <RunIssues
            run={current}
            step={(line, issue) => {
              const own = months.find(({ contractId }) => contractId === line.contractId);
              const step = issueStep(
                issue.code,
                !!own?.medical.some(({ kind }) => kind === 'medical'),
              );
              if (step === 'rates')
                return <SectionLink section="documents">Importă cursurile BNR</SectionLink>;
              if (step === 'absences' && can('questions.answer'))
                return (
                  <Button size="small" onPress={() => setAsking((times) => times + 1)}>
                    Deschide răspunsul despre absențe
                  </Button>
                );
              if (step === 'profile')
                return <SectionLink section="settings">Completează datele companiei</SectionLink>;
              if (!own) return null;
              if (step === 'entry' && can('payroll.runs.prepare'))
                return (
                  <Button
                    size="small"
                    aria-label={`Completează luna: ${line.name}`}
                    onPress={() => setEditing(line.contractId)}
                  >
                    Completează luna
                  </Button>
                );
              if (step === 'contract' && can('payroll.contracts.record'))
                return (
                  <Button
                    size="small"
                    aria-label={`Modifică contractul: ${line.name}`}
                    onPress={() => openContract(own.terms, line.contractId)}
                  >
                    Modifică contractul
                  </Button>
                );
              return null;
            }}
          />
          <Booking
            key={current.id}
            month={month}
            run={current}
            state={state}
            available={listsRead}
          />
        </>
      ) : null}
      {state.booked.length ? (
        <p>
          Salariile nete se plătesc din <SectionLink section="bank">Bancă</SectionLink>, iar
          contribuțiile și impozitul se declară prin{' '}
          <SectionLink section="deadlines" filters={{ return: `D112|${month}` }}>
            D112
          </SectionLink>
          .
        </p>
      ) : null}
    </section>
  );

  function openContract({ employeeId }: Terms, contractId: string) {
    const employee = employees.find(({ id }) => id === employeeId);
    const contract = contracts.find((one) => one.contractId === contractId);
    if (employee && contract) onOpenPerson({ kind: 'contract', employee, contract });
  }
}

/** Where the month stands: booked, booked and computed again since, or not booked. */
function MonthStanding({ month, state }: { month: string; state: MonthState }) {
  const { current, booked, settled, orphan } = state;
  return (
    <>
      {booked.map(({ entry, round }) => (
        <p key={entry.id}>
          {round > 1 ? `Corecția nr. ${round - 1} a lunii` : 'Salariile lunii'} {formatMonth(month)}{' '}
          {round > 1 ? 'este înregistrată' : 'sunt înregistrate'} prin{' '}
          <EntryLink entry={entry}>
            înregistrarea {entry.number} din {formatDate(entry.date)}
          </EntryLink>
          .
        </p>
      ))}
      {booked.length && current && !settled && !orphan ? (
        <p className="acc-notice">
          După înregistrare s-a făcut un calcul nou, neînregistrat. În contabilitate vor intra numai
          diferențele față de calculul deja înregistrat.
        </p>
      ) : null}
      {orphan ? (
        <p className="acc-notice">
          Înregistrarea corectată de acest calcul a fost stornată. Calculați din nou salariile
          lunii.
        </p>
      ) : null}
    </>
  );
}

/** Where the computation in force differs from the contracts and the answers of now. */
function Differences({
  run,
  booked,
  children,
}: {
  run: Run;
  booked: boolean;
  /** The step that settles a booked month. */
  children: ReactNode;
}) {
  const wrong = (run.mismatches ?? []).filter(({ severity }) => severity === 'block');
  // What a person confirmed when they approved the booking is not asked again.
  const doubtful = booked
    ? []
    : (run.mismatches ?? []).filter(({ severity }) => severity === 'ack');
  if (!wrong.length && !doubtful.length) return null;
  return (
    <section
      className="acc-payroll-differences"
      aria-label={
        booked ? 'Diferențe față de salariile înregistrate' : 'Diferențe față de statul de plată'
      }
    >
      <p>
        <strong>
          {!wrong.length
            ? 'Verificați datele din statul de plată înainte de aprobare.'
            : booked
              ? 'Salariile înregistrate nu mai corespund contractelor sau celor declarate despre lună. Verificați datele și calculați o corecție.'
              : 'Statul de plată nu corespunde contractelor sau celor declarate despre lună. Verificați datele și calculați din nou.'}
        </strong>
      </p>
      <ul>
        {[...wrong, ...doubtful].map(({ message }, index) => (
          <li key={index}>{message}</li>
        ))}
      </ul>
      {wrong.length ? children : null}
    </section>
  );
}

function Answered<Row extends object>({
  said,
  none,
  open,
  row,
}: {
  said: Said<Row>;
  none: string;
  open: string;
  row: (row: Row) => string;
}) {
  return (
    <>
      {said.rows.length ? (
        <ul className="acc-payroll-answers">
          {said.rows.map((answered) => (
            <li key={rowKey(answered)}>{row(answered)}</li>
          ))}
        </ul>
      ) : null}
      {!said.complete ? (
        <p className="acc-hint">{open}</p>
      ) : !said.rows.length ? (
        <p>{none}</p>
      ) : null}
    </>
  );
}

/** The booking of a computation: the proposal that waits, the one it left behind, or the form
 * that prepares one. */
function Booking({
  month,
  run,
  state,
  available,
}: {
  month: string;
  run: Run;
  state: MonthState;
  available: boolean;
}) {
  const { can } = useWorkspace();
  const [left] = state.outdated;
  if (state.settled) return null;
  // The engine refuses to book it: the month is computed again first.
  const differs = (run.mismatches ?? []).some(({ severity }) => severity === 'block');
  const mayPropose = can('payroll.recognize.propose') && can('proposals.preview');
  return (
    <>
      <h4>Înregistrarea în contabilitate</h4>
      {state.open.map((proposal) => (
        <ProposalCard
          key={`${proposal.id}:${proposal.version}:${proposal.effectHash}`}
          proposal={proposal}
          // One the engine has not marked stale yet is not decided on either.
          available={available && (!differs || proposal.status === 'stale')}
          titled={false}
        />
      ))}
      {left && !state.open.length ? (
        <p className="acc-notice">
          Propunerea pregătită pentru calculul precedent nu mai poate fi înregistrată: calculul a
          fost înlocuit.
        </p>
      ) : null}
      {run.issues ? (
        <p className="acc-hint">
          Statul de plată se poate înregistra după rezolvarea problemelor de mai sus.
        </p>
      ) : differs ? (
        <p className="acc-hint">Statul de plată se poate înregistra după un calcul nou.</p>
      ) : !state.open.length && !state.orphan && mayPropose ? (
        <BookingForm month={month} run={run} replaced={left ?? null} />
      ) : null}
    </>
  );
}

function BookingForm({
  month,
  run,
  replaced,
}: {
  month: string;
  run: Run;
  /** The proposal of the computation this one replaced: it takes this one's numbers. */
  replaced: ProposalRead | null;
}) {
  const { can, invoke, act } = useWorkspace();
  const { parties, error } = useParties();
  const none = useEvidenceChoice();
  const { busy, refusals, clear, changed, prepare } = usePreparation('payroll.recognize');
  const [chosen, setChosen] = useState<string | null>(null);
  const [date, setDate] = useState<string | null>(todayInRomania());
  const [adding, setAdding] = useState(false);
  const [updating, setUpdating] = useState(false);
  const [problem, setProblem] = useState('');
  const fields = useFieldProblems<'authorityId'>();
  const institutions = (parties ?? []).filter(({ kind }) => kind === 'ro_public_institution');
  const before =
    typeof replaced?.input?.authorityId === 'string' ? replaced.input.authorityId : null;
  const authorityId = chosen ?? before ?? taxAuthorityOf(institutions);
  const chooseAuthority = (id: string | null) => {
    setChosen(id);
    fields.changed('authorityId');
    changed('authorityId');
  };
  const input = {
    runId: run.id,
    month,
    round: run.round,
    authorityId,
    ...(run.corrects ? { corrects: run.corrects, date } : {}),
  };
  const sameSubject = replaced?.subject === `payroll:${month}:${run.round}`;
  const submit = async () => {
    clear();
    setProblem('');
    if (!fields.check({ authorityId: !authorityId && 'Alegeți organul fiscal.' })) return;
    if (replaced && sameSubject) {
      setUpdating(true);
      await act(
        () =>
          invoke('proposals.revise', {
            proposalId: replaced.id,
            version: replaced.version,
            input,
          }),
        'Propunerea a fost actualizată după noul calcul.',
        (cause) => setProblem(failure(cause, 'Propunerea nu a putut fi actualizată.')),
      );
      setUpdating(false);
      return;
    }
    await prepare(none, () => input);
  };
  const resend = useCurrent(() => {
    if (busy) return;
    keepFocus(fields.form.current);
    void submit();
  });
  const step = bookingStep(refusals.map(({ code }) => code));
  // The new computation gives what is booked already: the engine says so, and there is no booking.
  if (refusals.some(({ code }) => code === 'CORRECTION_EMPTY'))
    return <Refusals refusals={refusals} onAnswered={resend} />;
  return (
    <>
      <form
        ref={fields.form}
        tabIndex={-1}
        className="acc-activity-form"
        aria-label="Înregistrarea statului de plată"
        onSubmit={(event: FormEvent) => {
          event.preventDefault();
          void submit();
        }}
      >
        <div className="acc-activity-fields">
          <div>
            <Choice
              label="Organul fiscal"
              options={institutions.map((party) => ({ id: party.id, label: party.name }))}
              value={authorityId}
              onChange={chooseAuthority}
              {...fields.of('authorityId')}
            />
            {parties && !institutions.length && can('parties.create') ? (
              <Button size="small" variant="quiet" onPress={() => setAdding(true)}>
                Adaugă ANAF ca partener
              </Button>
            ) : null}
          </div>
          {run.corrects ? (
            <Day
              label="Data înregistrării"
              value={date}
              onChange={(day) => {
                setDate(day);
                changed('date');
              }}
              isRequired
            />
          ) : null}
        </div>
        {error || problem ? (
          <div role="alert">
            <FindingText message={error || problem} blocks />
          </div>
        ) : null}
        <div className="acc-form-actions">
          {/* The authority is offered once the partners are read: not asked for before. */}
          <Button
            type="submit"
            variant="primary"
            isDisabled={busy || updating || (!parties && !error)}
          >
            {sameSubject ? 'Actualizează propunerea' : 'Pregătește înregistrarea'}
          </Button>
        </div>
      </form>
      <Refusals refusals={refusals} onAnswered={resend} />
      {step === 'profile' ? (
        <SectionLink section="settings">Completează datele companiei</SectionLink>
      ) : step === 'compute' ? (
        <p className="acc-hint">Calculați din nou salariile lunii, apoi pregătiți înregistrarea.</p>
      ) : null}
      {adding ? (
        <PartyDialog
          kind="ro_public_institution"
          onClose={() => setAdding(false)}
          onChosen={(partyId) => {
            chooseAuthority(partyId);
            setAdding(false);
          }}
        />
      ) : null}
    </>
  );
}
