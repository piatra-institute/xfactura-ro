'use client';

import { Fragment, useState } from 'react';
import type { ActionView } from 'xfactura-api/contracts';
import { ApiError, companyPath } from './api';
import { SectionLink, useAccountingNavigation } from './navigation';
import { ActorName, RecordNames } from './record-names';
import { ReviewedDeclarationAction } from './review';
import { useAccountingData } from './use-data';
import { EvidenceName, WorkDetails } from './work-details';
import { useWorkspace } from './workspace';
import { AccountingTime, useOpenedHeading } from './presentation';
import { d300BalanceNames } from 'xfactura-core/ro/declarations/d300';
import { D300Summary } from './d300-summary';
import {
  D212Figures,
  D212Preparation,
  FiledByHand,
  FiscalRegisterLink,
  versionsOf,
  type D212Person,
} from './d212';
import { clausesInWords } from './citation';
import { formatDate, formatInterval, formatMonth, formatPeriod } from './format';
import { obligationGap, returnPhrase, returnTitle, startingScreen } from './work-model';
import {
  activityLabel,
  askingNotices,
  d212Summary,
  memberName,
  problemQuestions,
} from './pfa-model';
import { FindingText } from './finding-text';
import { AskInPlace } from './question-answer';
import { useReturnPeople } from './activity';
import { Chip, DateField, MonthField } from './ui';
import { ObligationGapNote } from './obligation-gap';
import { VatSettlement } from './vat-settlement';

type Obligation = {
  kind: string;
  period: string;
  deadline: string;
  start: string;
  end: string;
  due: string | null;
  nominal: string | null;
  status: string;
  artifactId: string | null;
  versions: string[];
  gap: string | null;
  conflict: { due: string; nominal: string; clauses: string[]; text: string }[] | null;
  basis: { rule: string; facts: string[]; clauses: string[] };
  blockers: string[];
  waiting: number | null;
  /** An IF's D212: whose each one is, and whether it is filed. */
  members?: { partyId: string; name: string | null; filed: boolean }[];
};
export type Declaration = {
  id: string;
  kind: string;
  period: string;
  format: string;
  state: string;
  evidenceId: string;
  xmlHash: string | null;
  supersedesId: string | null;
  steps: {
    state: string;
    actor: string | null;
    detail: string | null;
    evidenceId: string | null;
    at: string;
  }[];
};
type Parameter = { id: string; citations: { clause: string; source: string; locator: string }[] };
const states: Record<string, string> = {
  due: 'De pregătit',
  overdue: 'Termen depășit',
  blocked: 'Blocată',
  prepared: 'Pregătită',
  validation_failed: 'Validare nereușită',
  validated_official: 'Validată de validatorul ANAF',
  authorized: 'Autorizată pe XML-ul exact',
  exported_for_signing: 'PDF exportat pentru semnare',
  signed_imported: 'PDF semnat și importat',
  submitted: 'Depunere înregistrată',
  filed: 'Depunere înregistrată',
  accepted: 'Acceptată de ANAF',
  rejected: 'Respinsă de ANAF',
  superseded: 'Înlocuită',
};
const keyOf = (item: { kind: string; period: string }) => `${item.kind}|${item.period}`;
const raw = (data: FormData, name: string) => String(data.get(name) ?? '');
/** What stops a D212 and is settled on „Titular și activități”. */
const ofActivity = new Set([
  'D212_AUTHORIZATION',
  'D212_CNP',
  'D212_HOLDER',
  'D212_SEAT',
  'D212_SOURCE',
]);
/** These registered preparations either have fields here or accept an empty options object. */
const preparations = new Set(['D212', 'D300', 'D398', 'D406']);

export default function Deadlines() {
  const { can, year, refresh } = useWorkspace();
  const { params, filter } = useAccountingNavigation();
  const month = params.get('month') ?? '';
  const selected = params.get('return');
  const calendarYear = year;
  const status = params.get('declarationStatus') ?? '';
  const calendar = useAccountingData<Obligation[]>(
    'obligations.calendar',
    {
      from: month || calendarYear?.from.slice(0, 7),
      to: month || calendarYear?.to.slice(0, 7),
    },
    can('obligations.calendar') && !!calendarYear,
    true,
  );
  const declarations = useAccountingData<Declaration[]>(
    'declarations.list',
    {},
    can('declarations.list'),
    true,
  );
  const shown = (calendar.data ?? []).filter(
    (item) =>
      !status ||
      (declarations.data?.find((artifact) => artifact.id === item.artifactId)?.state ??
        item.status) === status ||
      (status === 'submitted' && item.status === 'filed'),
  );
  const unavailable = calendar.unavailable || declarations.unavailable;
  return (
    <RecordNames>
      <div className="acc-section-heading">
        <h2>Termene</h2>
        <button className="acc-secondary" onClick={refresh}>
          Reîncarcă termenele
        </button>
      </div>
      <div className="acc-work-filters">
        <div className="acc-month-filter">
          <MonthField
            label="Luna încheierii perioadei"
            value={month || null}
            placeholder="Toate lunile"
            onChange={(chosen) => filter({ month: chosen, return: null })}
          />
          {month ? (
            <p className="acc-hint">
              Luna selectată: <time dateTime={month}>{formatMonth(month)}</time>
            </p>
          ) : null}
        </div>
        <label>
          Starea declarației
          <select
            value={status}
            onChange={(event) => filter({ declarationStatus: event.target.value })}
          >
            <option value="">Toate</option>
            {Object.entries(states)
              .filter(([key]) => !['filed', 'superseded'].includes(key))
              .map(([key, label]) => (
                <option key={key} value={key}>
                  {label}
                </option>
              ))}
          </select>
        </label>
      </div>
      {month ? (
        <SectionLink section="deadlines" filters={{ month: null }}>
          Toate lunile exercițiului
        </SectionLink>
      ) : calendarYear ? (
        <p className="acc-hint">
          Perioade încheiate între {formatDate(calendarYear.from)} și {formatDate(calendarYear.to)}
        </p>
      ) : null}
      {!can('obligations.calendar') ? (
        <p className="acc-hint">Nu ai acces la calendarul obligațiilor.</p>
      ) : null}
      {calendar.loading || declarations.loading || !calendarYear ? (
        <p className="acc-hint" aria-busy="true">
          Se încarcă termenele și declarațiile…
        </p>
      ) : null}
      {calendar.error || declarations.error ? (
        <p role="alert" className="acc-error">
          {calendar.error || declarations.error} Reîncarcă termenele.
        </p>
      ) : null}
      {!calendar.unavailable && !shown.length ? (
        <p className="acc-empty">
          {status
            ? 'Nicio declarație pentru filtrele alese.'
            : 'Nimic de depus pentru perioadele alese.'}
        </p>
      ) : null}
      {selected && calendar.data && !shown.some((item) => keyOf(item) === selected) ? (
        <p role="status">Declarația selectată nu apare pentru perioadele și starea afișate.</p>
      ) : null}
      {shown.map((item) => (
        <ObligationRow
          key={keyOf(item)}
          item={item}
          artifacts={(declarations.data ?? []).filter(
            (artifact) => keyOf(artifact) === keyOf(item),
          )}
          open={selected === keyOf(item)}
          unavailable={unavailable}
        />
      ))}
    </RecordNames>
  );
}

function ObligationRow({
  item,
  artifacts,
  open,
  unavailable,
}: {
  item: Obligation;
  artifacts: Declaration[];
  open: boolean;
  unavailable: boolean;
}) {
  const { filter } = useAccountingNavigation();
  const heading = useOpenedHeading(open);
  const artifact = artifacts.find((artifact) => artifact.id === item.artifactId);
  return (
    <details className="acc-work-item acc-obligation" open={open} data-return={keyOf(item)}>
      <summary
        onClick={(event) => {
          // Only activation changes navigation; render-driven native toggle events can arrive late.
          event.preventDefault();
          filter({ return: open ? null : keyOf(item) });
        }}
      >
        <h3
          ref={heading}
          tabIndex={-1}
          className="acc-work-message acc-return-heading acc-opened-heading"
        >
          {returnTitle(item.kind)} · {formatPeriod(item.period)}
        </h3>
        <span className="acc-work-meta">
          <span className={item.status === 'overdue' ? 'acc-error' : ''}>
            Termen: {item.due ? formatDate(item.due) : 'necunoscut'}
          </span>
          <span>
            {/* A return filed on ANAF's site stays prepared here, but is filed. */}
            {states[
              item.status === 'filed' && artifact?.state === 'prepared'
                ? 'filed'
                : (artifact?.state ?? item.status)
            ] ?? 'Stare neindicată'}
          </span>
          <span>Perioadă: {formatInterval(item.start, item.end)}</span>
        </span>
      </summary>
      {open ? (
        <div className="acc-work-body">
          <ObligationBasis item={item} />
          {item.kind === 'D300' ? (
            <VatSettlement
              key={item.period}
              period={item.period}
              end={item.end}
              returnEvidenceId={artifact?.evidenceId ?? null}
            />
          ) : null}
          {item.kind === 'D212' ? (
            <PersonalReturns item={item} artifacts={artifacts} unavailable={unavailable} />
          ) : (
            <ReturnLife item={item} artifacts={artifacts} unavailable={unavailable} />
          )}
        </div>
      ) : null}
    </details>
  );
}

/** What a return rests on, in words: its deadline and the places in the law. The rule, the facts
 * and the clauses by their ids are under „Detalii tehnice”. */
function ObligationBasis({ item }: { item: Obligation }) {
  const { can } = useWorkspace();
  const parameters = useAccountingData<Parameter[]>(
    'rules.parameters',
    {},
    can('rules.parameters'),
    true,
  );
  const cited = parameters.data?.filter((parameter) => item.versions.includes(parameter.id)) ?? [];
  const places = clausesInWords(item.basis.clauses);
  const sources = [
    ...new Set(
      cited.flatMap((parameter) =>
        parameter.citations
          .filter((citation) => citation.source && citation.locator)
          .map((citation) => `${citation.source}, ${citation.locator}`),
      ),
    ),
  ];
  return (
    <>
      <dl className="acc-work-details">
        {item.nominal && item.nominal !== item.due ? (
          <div>
            <dt>Termenul din lege</dt>
            <dd>{formatDate(item.nominal)}</dd>
          </div>
        ) : null}
        <div>
          <dt>Termenul de depunere</dt>
          <dd>{item.due ? formatDate(item.due) : 'Necunoscut'}</dd>
        </div>
        {places.length ? (
          <div>
            <dt>De ce se depune</dt>
            <dd>
              <ul>
                {places.map((place) => (
                  <li key={place}>{place}</li>
                ))}
              </ul>
            </dd>
          </div>
        ) : null}
        {sources.length ? (
          <div>
            <dt>De unde vine termenul</dt>
            <dd>
              <ul>
                {sources.map((source) => (
                  <li key={source}>{source}</li>
                ))}
              </ul>
            </dd>
          </div>
        ) : null}
      </dl>
      {!sources.length && item.versions.length ? (
        <p className="acc-hint">
          {parameters.loading
            ? 'Se încarcă actul care stabilește termenul…'
            : 'Actul care stabilește termenul nu este disponibil.'}
        </p>
      ) : null}
      {parameters.error ? <p className="acc-error">{parameters.error}</p> : null}
      {item.conflict?.map((reading, index) => (
        <div className="acc-warning acc-filing-note" key={index}>
          <p>{reading.text}</p>
          <p>
            Termen: {formatDate(reading.due)}
            {reading.nominal !== reading.due
              ? ` · termenul din lege: ${formatDate(reading.nominal)}`
              : ''}
          </p>
          <ul>
            {clausesInWords(reading.clauses).map((place) => (
              <li key={place}>{place}</li>
            ))}
          </ul>
        </div>
      ))}
      <ObligationGapNote gap={item.gap} waiting={item.waiting} />
      <WorkDetails
        value={{}}
        technical={{
          blockers: item.blockers,
          deadline: item.deadline,
          rule: item.basis.rule,
          facts: item.basis.facts,
          clauses: item.basis.clauses,
          versions: item.versions,
          ...(item.conflict ? { conflict: item.conflict.map(({ clauses }) => clauses) } : {}),
        }}
      />
    </>
  );
}

/** The D212 of the holder, or of each member of an IF, and its filing, which the calendar holds
 * once for the year. While ANAF has published no layout for the year nothing is prepared. */
function PersonalReturns({
  item,
  artifacts,
  unavailable,
}: {
  item: Obligation;
  artifacts: Declaration[];
  unavailable: boolean;
}) {
  const { form } = useWorkspace();
  const enterprise = form === 'if';
  const recorded = useReturnPeople(item.period, enterprise && !item.members);
  const { error, loading } = recorded;
  const people: D212Person[] = enterprise
    ? (item.members ?? recorded.people).map(({ partyId, name }, index) => ({
        partyId,
        name: memberName(name, index),
      }))
    : [null];
  const waiting = obligationGap(item.gap).format !== null;
  return (
    <>
      <p>
        <FiscalRegisterLink />
      </p>
      {error ? (
        <p role="alert" className="acc-error">
          {error}
        </p>
      ) : loading ? (
        <p className="acc-hint" aria-busy="true">
          Se încarcă membrii…
        </p>
      ) : !people.length ? (
        <SectionLink section="activity">Înregistrează membrii</SectionLink>
      ) : null}
      {people.map((person) => {
        const own = versionsOf(artifacts, person);
        const filed = item.members?.find((member) => member.partyId === person?.partyId)?.filed;
        // A year with ANAF's validator files its return here, step by step; any other on ANAF's site.
        const official = own.some((artifact) => d212Summary(artifact)?.validator);
        return (
          <Fragment key={person?.partyId ?? 'holder'}>
            {waiting && !own.length ? null : (
              <ReturnLife
                item={
                  person
                    ? {
                        ...item,
                        artifactId:
                          own.findLast((artifact) => artifact.state !== 'superseded')?.id ?? null,
                      }
                    : item
                }
                artifacts={own}
                unavailable={unavailable}
                person={person}
                waiting={waiting}
              />
            )}
            {person && filed !== undefined ? (
              <p>
                <Chip tone={filed ? 'success' : 'neutral'}>
                  {filed ? `Depusă: ${person.name}` : `Nedepusă: ${person.name}`}
                </Chip>
              </p>
            ) : null}
            {!official ? (
              <FiledByHand kind={item.kind} period={item.period} person={person} />
            ) : null}
          </Fragment>
        );
      })}
    </>
  );
}

function ReturnLife({
  item,
  artifacts,
  unavailable,
  person = null,
  waiting = false,
}: {
  item: Obligation;
  artifacts: Declaration[];
  unavailable: boolean;
  /** The member whose D212 this is; null for the holder's and for every other return. */
  person?: D212Person;
  /** No layout is published for the period: a version kept is shown, none is prepared. */
  waiting?: boolean;
}) {
  const { company, can, invoke, upload, act, refresh, form } = useWorkspace();
  const actions = useAccountingData<ActionView[]>(
    'actions.list',
    { limit: 200 },
    can('actions.list'),
    true,
  );
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<{
    code?: string;
    message: string;
    details?: unknown;
  } | null>(null);
  const [requested, setRequested] = useState<ActionView | null>(null);
  const [pdf, setPdf] = useState<{ artifactId: string; evidenceId: string } | null>(null);
  const current =
    artifacts.find((artifact) => artifact.id === item.artifactId) ??
    artifacts.findLast((artifact) => artifact.state !== 'superseded');
  const disabled = busy || unavailable;
  const latest = (kind: string) =>
    (actions.data ?? [])
      .filter(
        (action) =>
          action.operation === kind &&
          action.input &&
          typeof action.input === 'object' &&
          !Array.isArray(action.input) &&
          action.input.artifactId === current?.id,
      )
      .at(-1);
  const currentRequest =
    requested?.input &&
    typeof requested.input === 'object' &&
    !Array.isArray(requested.input) &&
    requested.input.artifactId === current?.id
      ? requested
      : null;
  const authorization =
    currentRequest?.operation === 'declarations.authorize'
      ? currentRequest
      : latest('declarations.authorize');
  const reopening =
    currentRequest?.operation === 'declarations.reopen'
      ? currentRequest
      : latest('declarations.reopen');
  const refused = `Pasul cerut pentru ${returnTitle(item.kind)} · ${formatPeriod(item.period)} nu a reușit. Vedeți mai jos de ce.`;
  const unprepared = `${item.kind === 'D300' ? 'Decontul' : returnPhrase(item.kind)} pentru ${formatPeriod(item.period)} nu s-a putut pregăti. Vedeți mai jos ce lipsește.`;
  /** The refusal is shown here in full; the page's own alert only points to it. */
  const run = async (action: () => Promise<unknown>, success: string, pointer = refused) => {
    setBusy(true);
    setProblem(null);
    const succeeded = await act(async () => {
      try {
        await action();
      } catch (reason) {
        setProblem({
          code: reason instanceof ApiError ? reason.code : undefined,
          message: reason instanceof Error ? reason.message : 'Operațiunea nu a reușit.',
          details: reason instanceof ApiError ? reason.details : undefined,
        });
        // A stale refusal keeps its code: the workspace reads the registers again on it.
        throw reason instanceof ApiError && reason.code === 'STALE'
          ? new ApiError(pointer, reason.status, reason.code)
          : new Error(pointer, { cause: reason });
      }
    }, success);
    if (!succeeded) refresh();
    setBusy(false);
    return succeeded;
  };
  const request = (operation: string, input: Record<string, unknown>) =>
    run(async () => {
      setRequested(await invoke<ActionView>(operation, input));
    }, 'Previzualizarea a fost pregătită pentru verificare.');
  const fileEvidence = async (data: FormData, name: string) => {
    const file = data.get(name);
    if (!(file instanceof File) || !file.size) throw new Error('Alege documentul justificativ.');
    return (await upload(file)).id;
  };
  // The returns ANAF lets nobody rectify: once accepted, neither replaced nor their period reopened.
  const filedOnce = ['D300', 'D398'].includes(item.kind) && current?.state === 'accepted';
  return (
    <section
      className="acc-return-life"
      aria-label={`Parcursul declarației: ${returnTitle(item.kind)} · ${formatPeriod(item.period)}${person ? ` · ${person.name}` : ''}`}
      aria-busy={busy}
    >
      <h4>{person ? person.name : 'Parcursul declarației'}</h4>
      {problem ? (
        <div className="acc-filing-note">
          <div role="alert">
            <FindingText message={problem.message} blocks />
          </div>
          {problemQuestions(problem.details).map((question) => (
            <AskInPlace key={`${question.kind}|${question.subject.id}`} question={question} />
          ))}
          <ProblemScreens details={problem.details} />
          {problem.details || problem.code ? (
            <WorkDetails
              value={problem.details ?? {}}
              technical={problem.code ? { code: problem.code } : undefined}
            />
          ) : null}
          {problem.code && ofActivity.has(problem.code) ? (
            <SectionLink section="activity">{activityLabel(form)}</SectionLink>
          ) : null}
        </div>
      ) : null}
      {current ? (
        <>
          <p className="acc-hint">
            {states[current.state] ?? current.state} · format {current.format}
          </p>
          <p>
            XML-ul pregătit: <EvidenceName id={current.evidenceId} />
          </p>
          {item.kind === 'D212' ? (
            <D212Figures
              current={current}
              earlier={artifacts.find((artifact) => artifact.id === current.supersedesId) ?? null}
            />
          ) : null}
          <DeclarationHistory artifact={current} />
          {['prepared', 'validated_official'].includes(current.state) &&
          !authorization &&
          askingNotices(current).length ? (
            <ul className="acc-register-issues" aria-label="De rezolvat înainte de autorizare">
              {askingNotices(current).map(({ message, question }) => (
                <li key={question.subject.id} className="acc-notice">
                  <FindingText message={message} blocks />
                  <AskInPlace question={question} />
                </li>
              ))}
            </ul>
          ) : null}
        </>
      ) : (
        <p className="acc-hint">
          Nu există o declarație pregătită în motor pentru această perioadă.
        </p>
      )}
      {artifacts
        .filter((artifact) => artifact.id !== current?.id)
        .map((artifact) => (
          <details key={artifact.id} className="acc-disclosure">
            <summary>
              Versiune anterioară ·{' '}
              {artifact.steps[0] ? <AccountingTime instant={artifact.steps[0].at} /> : null} ·{' '}
              {states[artifact.state] ?? artifact.state}
            </summary>
            <p>
              XML: <EvidenceName id={artifact.evidenceId} />
            </p>
            <DeclarationHistory artifact={artifact} />
          </details>
        ))}
      {!preparations.has(item.kind) ? (
        <p className="acc-hint">
          {item.kind.includes('.')
            ? 'Pregătirea acestei declarații'
            : `Pregătirea declarației ${returnTitle(item.kind)}`}{' '}
          necesită detalii pe care această interfață nu le colectează.
        </p>
      ) : null}
      {item.kind === 'D212' && can('declarations.prepare') && !current && !waiting ? (
        <D212Preparation
          period={item.period}
          person={person}
          replaces={false}
          disabled={disabled}
          submit={(options) =>
            run(
              () =>
                invoke('declarations.prepare', { kind: item.kind, period: item.period, options }),
              'Declarația a fost pregătită.',
              unprepared,
            )
          }
        />
      ) : null}
      {item.kind !== 'D212' &&
      preparations.has(item.kind) &&
      can('declarations.prepare') &&
      !current ? (
        <div className="acc-filing-action">
          <p>
            Pregătirea calculează declarația din registre și păstrează XML-ul. Motorul verifică
            formatul și regulile perioadei.
          </p>
          <DeclarationPreparation
            kind={item.kind}
            disabled={disabled}
            regularizations={regularizationsOf(problem?.details)}
            differences={outsideDifferencesOf(problem?.details)}
            unpaid={unpaidAskedOf(problem?.details)}
            balance={balanceDifferenceOf(problem?.details)}
            paidAhead={keptAheadAskedOf(problem?.details)}
            decisionsPaid={decisionsPaidOf(problem?.details)}
            submit={(options) =>
              run(
                () =>
                  invoke('declarations.prepare', { kind: item.kind, period: item.period, options }),
                'Declarația a fost pregătită.',
                unprepared,
              )
            }
          />
        </div>
      ) : null}
      {current?.state === 'prepared' &&
      can('declarations.validate') &&
      (item.kind !== 'D212' || d212Summary(current)?.validator) ? (
        <div className="acc-filing-action">
          <p>Validarea rulează validatorul oficial ANAF pe XML-ul pregătit.</p>
          <button
            disabled={disabled}
            onClick={() =>
              run(
                () => invoke('declarations.validate', { artifactId: current.id }),
                'Rezultatul validării a fost păstrat.',
              )
            }
          >
            Validează cu validatorul ANAF
          </button>
        </div>
      ) : null}
      {current?.state === 'validated_official' && can('declarations.authorize.request') ? (
        <div className="acc-filing-action">
          <p>Verifică exact XML-ul care va fi autorizat și blocajele raportate de motor.</p>
          <button
            className="acc-secondary"
            disabled={disabled}
            onClick={() => request('declarations.authorize.request', { artifactId: current.id })}
          >
            Cere previzualizarea autorizării
          </button>
        </div>
      ) : null}
      {authorization &&
      current &&
      ['validated_official', 'prepared', 'validation_failed'].includes(current.state) ? (
        <ReviewedDeclarationAction
          key={authorization.id}
          id={authorization.id}
          disabled={disabled}
          onRenew={() => request('declarations.authorize.request', { artifactId: current.id })}
        />
      ) : null}
      {current &&
      ['authorized', 'exported_for_signing'].includes(current.state) &&
      can('declarations.pdf') ? (
        <div className="acc-filing-action">
          <p>
            Motorul produce PDF-ul din XML-ul autorizat, prin instrumentul ANAF. Descarcă-l pentru
            semnare în afara aplicației.
          </p>
          <button
            disabled={disabled}
            onClick={() =>
              run(async () => {
                const artifact = await invoke<Declaration>('declarations.pdf', {
                  artifactId: current.id,
                });
                const evidenceId = artifact.steps.findLast(
                  (step) => step.state === 'exported_for_signing',
                )?.evidenceId;
                if (!evidenceId) throw new Error('Motorul nu a indicat PDF-ul exportat.');
                setPdf({ artifactId: artifact.id, evidenceId });
                const response = await fetch(
                  `${companyPath(company.id)}/evidence/${encodeURIComponent(evidenceId)}`,
                  { credentials: 'same-origin', cache: 'no-store' },
                );
                if (!response.ok)
                  throw new Error(
                    'PDF-ul a fost produs, dar descărcarea nu a reușit. Folosește documentul din parcursul declarației.',
                  );
                const url = URL.createObjectURL(await response.blob());
                const link = document.createElement('a');
                link.href = url;
                link.download = `${artifact.kind}-${artifact.period}.pdf`;
                link.click();
                setTimeout(() => URL.revokeObjectURL(url), 1000);
              }, 'PDF-ul a fost exportat pentru semnare.')
            }
          >
            Descarcă PDF-ul pentru semnare
          </button>
        </div>
      ) : null}
      {pdf && pdf.artifactId === current?.id ? (
        <p>
          PDF exportat: <EvidenceName id={pdf.evidenceId} />
        </p>
      ) : null}
      {current?.state === 'exported_for_signing' &&
      can('declarations.importSigned') &&
      can('evidence.record') ? (
        <form
          className="acc-form acc-filing-action"
          onSubmit={(event) => {
            event.preventDefault();
            const data = new FormData(event.currentTarget);
            void run(async () => {
              const evidenceId = await fileEvidence(data, 'signed');
              await invoke('declarations.importSigned', { artifactId: current.id, evidenceId });
            }, 'PDF-ul semnat a fost păstrat și importat.');
          }}
        >
          <p>
            PDF-ul semnat se păstrează ca document justificativ. Motorul verifică prezența
            semnăturii și a XML-ului autorizat atașat.
          </p>
          <label>
            PDF semnat
            <input type="file" name="signed" accept="application/pdf,.pdf" required />
          </label>
          <button disabled={disabled}>Păstrează și importă PDF-ul semnat</button>
        </form>
      ) : null}
      {current?.state === 'signed_imported' &&
      can('declarations.recordSubmission') &&
      can('evidence.record') ? (
        <form
          className="acc-form acc-filing-action"
          onSubmit={(event) => {
            event.preventDefault();
            const data = new FormData(event.currentTarget);
            void run(async () => {
              const receiptEvidenceId = await fileEvidence(data, 'receipt');
              await invoke('declarations.recordSubmission', {
                artifactId: current.id,
                registrationNumber: raw(data, 'registrationNumber'),
                submittedOn: raw(data, 'submittedOn'),
                receiptEvidenceId,
              });
            }, 'Depunerea și recipisa au fost înregistrate.');
          }}
        >
          <p>
            Înregistrează o depunere făcută în afara aplicației, pe baza recipisei. Această acțiune
            nu trimite declarația la ANAF.
          </p>
          <label>
            Număr de înregistrare
            <input name="registrationNumber" required maxLength={60} />
          </label>
          <DateField label="Data depunerii" name="submittedOn" isRequired />
          <label>
            Recipisa depunerii
            <input name="receipt" type="file" required />
          </label>
          <button disabled={disabled}>Înregistrează depunerea și recipisa</button>
        </form>
      ) : null}
      {current?.state === 'submitted' &&
      can('declarations.recordOutcome') &&
      can('evidence.record') ? (
        <form
          className="acc-form acc-filing-action"
          onSubmit={(event) => {
            event.preventDefault();
            const data = new FormData(event.currentTarget);
            void run(async () => {
              const evidenceId = await fileEvidence(data, 'outcomeReceipt');
              await invoke('declarations.recordOutcome', {
                artifactId: current.id,
                outcome: raw(data, 'outcome'),
                evidenceId,
                ...(raw(data, 'detail') ? { detail: raw(data, 'detail') } : {}),
              });
            }, 'Răspunsul ANAF și documentul lui au fost înregistrate.');
          }}
        >
          <p>
            Înregistrează răspunsul primit de la ANAF și păstrează documentul care îl dovedește.
          </p>
          <label>
            Răspuns ANAF
            <select name="outcome" required defaultValue="">
              <option value="">Alege</option>
              <option value="accepted">Acceptată</option>
              <option value="rejected">Respinsă</option>
            </select>
          </label>
          <label>
            Documentul răspunsului ANAF
            <input type="file" name="outcomeReceipt" required />
          </label>
          <label>
            Mesajul ANAF (opțional)
            <textarea name="detail" maxLength={4000} />
          </label>
          <button disabled={disabled}>Înregistrează răspunsul ANAF</button>
        </form>
      ) : null}
      {current &&
      ['authorized', 'exported_for_signing', 'signed_imported', 'accepted', 'rejected'].includes(
        current.state,
      ) &&
      !filedOnce &&
      can('declarations.reopen.request') ? (
        <details className="acc-disclosure">
          <summary>Redeschide perioada pentru corectare</summary>
          <form
            className="acc-form"
            onSubmit={(event) => {
              event.preventDefault();
              const data = new FormData(event.currentTarget);
              void request('declarations.reopen.request', {
                artifactId: current.id,
                reason: raw(data, 'reason'),
              });
            }}
          >
            <p>Solicită o decizie revizuită pentru deblocarea perioadei fiscale a declarației.</p>
            <label>
              Motivul redeschiderii
              <input name="reason" required minLength={10} maxLength={1000} />
            </label>
            <button className="acc-secondary" disabled={disabled}>
              Cere previzualizarea redeschiderii
            </button>
          </form>
        </details>
      ) : null}
      {reopening ? (
        <ReviewedDeclarationAction key={reopening.id} id={reopening.id} disabled={disabled} />
      ) : null}
      {actions.error ? (
        <p role="alert" className="acc-error">
          {actions.error} Cererile de aprobare nu au putut fi încărcate.
        </p>
      ) : null}
      {filedOnce ? (
        <p className="acc-hint">
          {item.kind === 'D300'
            ? 'Pentru o perioadă cu decont de TVA depus nu se mai depune altul. Ce lipsește sau este greșit se înregistrează la data operațiunii, iar TVA intră în primul decont nedepus, la rândurile de regularizări; erorile materiale le îndreaptă ANAF, la cerere.'
            : 'Declarația 398 nu admite declarații rectificative: corecțiile unui trimestru declarat se trec în declarația unui trimestru ulterior.'}
        </p>
      ) : preparations.has(item.kind) &&
        !waiting &&
        current &&
        [
          'prepared',
          'validation_failed',
          'validated_official',
          'authorized',
          'exported_for_signing',
          'signed_imported',
          'accepted',
          'rejected',
        ].includes(current.state) &&
        can('declarations.prepare') ? (
        <details className="acc-disclosure">
          <summary>Pregătește o versiune nouă</summary>
          {item.kind === 'D212' ? (
            <D212Preparation
              period={item.period}
              person={person}
              replaces
              disabled={disabled}
              submit={(options) =>
                run(
                  () =>
                    invoke('declarations.prepare', {
                      kind: item.kind,
                      period: item.period,
                      supersedesId: current.id,
                      options,
                    }),
                  'Noua versiune a declarației a fost pregătită.',
                  unprepared,
                )
              }
            />
          ) : (
            <div className="acc-filing-action">
              <p>
                Motorul recalculează din registre și leagă noua versiune de declarația înlocuită.
                Noua versiune are propriul parcurs de validare și autorizare.
              </p>
              <DeclarationPreparation
                kind={item.kind}
                disabled={disabled}
                replacement
                regularizations={regularizationsOf(problem?.details)}
                differences={outsideDifferencesOf(problem?.details)}
                unpaid={unpaidAskedOf(problem?.details)}
                balance={balanceDifferenceOf(problem?.details)}
                paidAhead={keptAheadAskedOf(problem?.details)}
                decisionsPaid={decisionsPaidOf(problem?.details)}
                submit={(options) =>
                  run(
                    async () => {
                      await invoke('declarations.prepare', {
                        kind: item.kind,
                        period: item.period,
                        supersedesId: current.id,
                        options,
                      });
                      setRequested(null);
                      setPdf(null);
                    },
                    'Noua versiune a declarației a fost pregătită.',
                    unprepared,
                  )
                }
              />
            </div>
          )}
        </details>
      ) : null}
    </section>
  );
}

/** The screens where what a refused return names is done: a period's VAT settled, an entry
 * reversed; each once. */
export function problemScreens(details: unknown) {
  const problems = (details as { problems?: unknown } | null | undefined)?.problems;
  if (!Array.isArray(problems)) return [];
  const found = new Map<string, NonNullable<ReturnType<typeof startingScreen>>>();
  for (const problem of problems as { details?: { treatment?: unknown; input?: unknown } }[]) {
    const screen = startingScreen(problem?.details?.treatment, problem?.details?.input);
    if (screen) found.set(JSON.stringify(screen.filters), screen);
  }
  return [...found.values()];
}

function ProblemScreens({ details }: { details: unknown }) {
  return problemScreens(details).map(({ section, filters }) => (
    <p key={JSON.stringify(filters)}>
      <SectionLink section={section} filters={{ month: null, declarationStatus: null, ...filters }}>
        {filters.return
          ? `Regularizare TVA · ${formatPeriod(filters.return.split('|')[1]!)}`
          : 'Deschide înregistrarea de stornat'}
      </SectionLink>
    </p>
  ));
}

/** The entries of periods already declared that the engine asks the person to confirm before it
 * prepares the return (`VAT_REGULARIZATIONS`); none for any other problem. */
export function regularizationsOf(details: unknown): string[] {
  const problems = (details as { problems?: unknown } | null | undefined)?.problems;
  if (!Array.isArray(problems)) return [];
  const found = problems.find(
    (item): item is { details?: { entries?: string[] } } => item?.code === 'VAT_REGULARIZATIONS',
  );
  return found?.details?.entries ?? [];
}

/** The returns filed outside xFactura that differ from the books, each with its difference as the
 * engine states it (`OUTSIDE_VAT_DIFFERS`), which the person may confirm with a reason. */
export function outsideDifferencesOf(details: unknown): { period: string; difference: string }[] {
  const problems = (details as { problems?: unknown } | null | undefined)?.problems;
  if (!Array.isArray(problems)) return [];
  const found = problems.find(
    (item): item is { details?: { differences?: { period: string; difference: string }[] } } =>
      item?.code === 'OUTSIDE_VAT_DIFFERS',
  );
  return (found?.details?.differences ?? []).map(({ period, difference }) => ({
    period,
    difference,
  }));
}

/** The previous return whose unpaid balance only a person can state, with its payable
 * (`PREVIOUS_BY_HAND`); null for any other problem. */
export function unpaidAskedOf(details: unknown): { period: string; declared: number } | null {
  const problems = (details as { problems?: unknown } | null | undefined)?.problems;
  if (!Array.isArray(problems)) return null;
  const found = problems.find(
    (item): item is { details?: { period: string; declared: number } } =>
      item?.code === 'PREVIOUS_BY_HAND',
  );
  return found?.details ?? null;
}

/** How far the return's balance stands from the accounts' VAT, as the engine states it
 * (`VAT_BALANCE_DIFFERS`), which the person may confirm with a reason; null for any other problem. */
export function balanceDifferenceOf(details: unknown): string | null {
  const problems = (details as { problems?: unknown } | null | undefined)?.problems;
  if (!Array.isArray(problems)) return null;
  const found = problems.find(
    (item): item is { details?: { difference?: string } } => item?.code === 'VAT_BALANCE_DIFFERS',
  );
  return found?.details?.difference ?? null;
}

/** The VAT paid ahead beside a debt it may not have paid, as the engine states it
 * (`VAT_PAYMENT_UNPLACED`), which the person may leave paid ahead with a reason; null for any other
 * problem. */
export function keptAheadAskedOf(details: unknown): string | null {
  const problems = (details as { problems?: unknown } | null | undefined)?.problems;
  if (!Array.isArray(problems)) return null;
  const found = problems.find(
    (item): item is { details?: { amount?: string } } => item?.code === 'VAT_PAYMENT_UNPLACED',
  );
  return found?.details?.amount ?? null;
}

/** The decisions not outstanding that the books put payments on, with the sums, as the engine states
 * them (`VAT_DECISION_PAID`): the person may confirm that ANAF's records show the same. */
export function decisionsPaidOf(
  details: unknown,
): { documentId: string; amount: string; number: string | null }[] {
  const problems = (details as { problems?: unknown } | null | undefined)?.problems;
  if (!Array.isArray(problems)) return [];
  return problems.flatMap((item) => {
    const found = item?.code === 'VAT_DECISION_PAID' ? item.details : null;
    return found
      ? [
          {
            documentId: found.documentId,
            amount: found.amount,
            number: found.question?.params?.number ?? null,
          },
        ]
      : [];
  });
}

/** Required identity options belong to D300; D398 and D406 accept empty options. */
function DeclarationPreparation({
  kind,
  disabled,
  replacement = false,
  regularizations,
  differences,
  unpaid,
  balance,
  paidAhead,
  decisionsPaid,
  submit,
}: {
  kind: string;
  disabled: boolean;
  replacement?: boolean;
  regularizations: string[];
  differences: { period: string; difference: string }[];
  unpaid: { period: string; declared: number } | null;
  balance: string | null;
  paidAhead: string | null;
  decisionsPaid: ReturnType<typeof decisionsPaidOf>;
  submit: (options: Record<string, unknown>) => Promise<unknown>;
}) {
  if (!preparations.has(kind)) return null;
  return (
    <form
      className="acc-form"
      onSubmit={(event) => {
        event.preventDefault();
        const data = new FormData(event.currentTarget);
        const options: Record<string, unknown> = {};
        if (kind === 'D300') {
          options.declarant = {
            lastName: raw(data, 'lastName'),
            firstName: raw(data, 'firstName'),
            role: raw(data, 'role'),
          };
          for (const field of ['caen', 'bank', 'account', 'phone', 'email', 'proRata'])
            if (raw(data, field)) options[field] = raw(data, field);
          if (raw(data, 'refundRequested'))
            options.refundRequested = raw(data, 'refundRequested') === 'true';
          if (regularizations.length && data.get('confirmRegularizations'))
            options.confirmedRegularizations = regularizations;
          const confirmedOutside = differences.flatMap((item) => {
            const reason = raw(data, `outsideReason:${item.period}`);
            return reason ? [{ ...item, reason }] : [];
          });
          if (confirmedOutside.length) options.confirmedOutside = confirmedOutside;
          if (unpaid && raw(data, 'unpaidReason'))
            options.statedUnpaid = {
              period: unpaid.period,
              unpaid: Number(raw(data, 'unpaidLei')),
              reason: raw(data, 'unpaidReason'),
            };
          if (balance && raw(data, 'balanceReason'))
            options.confirmedBalance = { difference: balance, reason: raw(data, 'balanceReason') };
          if (paidAhead && raw(data, 'paidAheadReason'))
            options.keptAhead = { amount: paidAhead, reason: raw(data, 'paidAheadReason') };
          const decisionPaid = decisionsPaid.flatMap(({ documentId, amount }) => {
            const reason = raw(data, `decisionPaidReason:${documentId}`);
            return reason ? [{ documentId, amount, reason }] : [];
          });
          if (decisionPaid.length) options.decisionPaid = decisionPaid;
        }
        void submit(options);
      }}
    >
      {kind === 'D300' ? (
        <fieldset disabled={disabled} className="acc-preparation-fields">
          <legend>Identificarea declarantului D300</legend>
          <div className="acc-form-grid">
            <label>
              Nume declarant
              <input name="lastName" required maxLength={75} />
            </label>
            <label>
              Prenume declarant
              <input name="firstName" required maxLength={75} />
            </label>
            <label>
              Funcția declarantului
              <input name="role" required maxLength={50} />
            </label>
            <label>
              Cod CAEN
              <input name="caen" inputMode="numeric" required pattern="[0-9]{4}" />
            </label>
            <label>
              Bancă
              <input name="bank" required maxLength={50} />
            </label>
            <label>
              Cont bancar
              <input name="account" required maxLength={50} />
            </label>
            <label>
              Telefon (opțional)
              <input name="phone" type="tel" maxLength={15} />
            </label>
            <label>
              Email (opțional)
              <input name="email" type="email" maxLength={200} />
            </label>
            <label>
              Prorată (%) (opțional)
              <input name="proRata" inputMode="decimal" className="acc-decimal-input" />
            </label>
            <label>
              Sold negativ (opțional)
              <select name="refundRequested" defaultValue="">
                <option value="">Folosește răspunsul păstrat în motor</option>
                <option value="true">Solicit rambursarea</option>
                <option value="false">Reportez soldul</option>
              </select>
            </label>
          </div>
          {regularizations.length ? (
            <label>
              <input type="checkbox" name="confirmRegularizations" required />
              <span>
                Am verificat operațiunile din perioade deja declarate și confirm că se declară în
                acest decont.
              </span>
            </label>
          ) : null}
          {differences.map((item) => (
            <label key={item.period}>
              Motivul pentru care diferența de {item.difference} lei față de decontul depus pentru{' '}
              {item.period} este corectă (opțional)
              <input name={`outsideReason:${item.period}`} minLength={10} maxLength={500} />
            </label>
          ))}
          {balance ? (
            <label>
              Motivul pentru care decontul este corect, deși diferă cu {balance} lei de TVA din
              conturi (opțional)
              <input name="balanceReason" minLength={10} maxLength={500} />
            </label>
          ) : null}
          {paidAhead ? (
            <label>
              Motivul pentru care suma de {paidAhead} lei rămâne plătită în avans, fără să stingă
              datoria (opțional)
              <input name="paidAheadReason" minLength={10} maxLength={500} />
            </label>
          ) : null}
          {decisionsPaid.map(({ documentId, amount, number }) => (
            <label key={documentId}>
              De unde știți că ANAF a stins {amount} lei din decizia{number ? ` nr. ${number}` : ''}
              , deși suma nu era restantă (opțional)
              <input name={`decisionPaidReason:${documentId}`} minLength={10} maxLength={500} />
            </label>
          ))}
          {unpaid ? (
            <div className="acc-form-grid">
              <label>
                Suma rămasă neachitată din {d300BalanceNames(unpaid.period).payable}, decontul
                pentru {unpaid.period}, în lei
                <input
                  name="unpaidLei"
                  type="number"
                  step={1}
                  min={0}
                  max={unpaid.declared}
                  required
                />
              </label>
              <label>
                Cum ați stabilit suma neachitată
                <input name="unpaidReason" required minLength={10} maxLength={500} />
              </label>
            </div>
          ) : null}
        </fieldset>
      ) : null}
      <button disabled={disabled}>
        {replacement ? 'Pregătește versiunea care o înlocuiește' : 'Pregătește declarația'}
      </button>
    </form>
  );
}

function DeclarationHistory({ artifact }: { artifact: Declaration }) {
  return (
    <>
      <ol className="acc-declaration-history" aria-label="Etapele declarației">
        {artifact.steps.map((step, index) => (
          <li key={index} data-declaration-state={step.state}>
            <h5>{states[step.state] ?? step.state}</h5>
            <p className="acc-hint">
              <AccountingTime instant={step.at} />
              {/* The engine names nobody for some steps: then only the time stands. */}
              {step.actor ? (
                <>
                  {' · '}
                  {step.state === 'submitted' ? (
                    `Număr de înregistrare: ${step.actor}`
                  ) : ['validation_failed', 'validated_official', 'exported_for_signing'].includes(
                      step.state,
                    ) ? (
                    `Instrument: ${step.actor}`
                  ) : (
                    <ActorName person={step.actor} />
                  )}
                </>
              ) : null}
            </p>
            {step.detail ? (
              step.state === 'prepared' ? (
                <PreparedDetail detail={step.detail} kind={artifact.kind} />
              ) : (
                <p
                  className={
                    step.state === 'validation_failed' || step.state === 'rejected'
                      ? 'acc-error acc-engine-message'
                      : 'acc-engine-message'
                  }
                >
                  {step.detail}
                </p>
              )
            ) : null}
            {step.evidenceId ? (
              <p>
                Document păstrat: <EvidenceName id={step.evidenceId} />
              </p>
            ) : null}
          </li>
        ))}
      </ol>
      <WorkDetails
        value={{}}
        technical={{ steps: artifact.steps.map(({ state, at }) => ({ state, at })) }}
      />
    </>
  );
}
function PreparedDetail({ detail, kind }: { detail: string; kind: string }) {
  // The D212's figures stand above its history, beside the version before it.
  if (kind === 'D212') return null;
  try {
    const value: unknown = JSON.parse(detail);
    return kind === 'D300' &&
      value !== null &&
      typeof value === 'object' &&
      !Array.isArray(value) ? (
      <D300Summary summary={value as Record<string, unknown>} />
    ) : (
      <WorkDetails value={value} />
    );
  } catch {
    return <p className="acc-engine-message">{detail}</p>;
  }
}
