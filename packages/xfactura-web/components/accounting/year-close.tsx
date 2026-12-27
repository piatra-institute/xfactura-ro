'use client';

import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import type { ActionView, ProposalView } from 'xfactura-api/contracts';
import { questionKind } from 'xfactura-core/questions/kinds';
import { ApiError } from './api';
import type { ProposalRead } from './effect-view';
import { EvidenceField, useEvidenceChoice } from './evidence-field';
import { FindingText } from './finding-text';
import {
  formatCount,
  formatDate,
  formatMoney,
  formatMonth,
  formatMonths,
  todayInRomania,
} from './format';
import { InventoryList } from './inventory-list';
import {
  followLink,
  SectionLink,
  sectionLabels,
  useAccountingNavigation,
  useStillShown,
} from './navigation';
import { isIndividual, isStatedKind } from './pfa-model';
import { isOpen } from './posting-model';
import { keepFocus, Refusals, useCurrent, useFieldProblems, usePreparation } from './preparation';
import { AccountingTime, useFormFocus } from './presentation';
import { AskInPlace } from './question-answer';
import type { Question } from './questions';
import { useSubjectName } from './record-names';
import { failure } from './register-common';
import { FactAnswer } from './register-items';
import { ProposalCard } from './review';
import { Button, Chip, LinkButton, MoneyField, Select, TextField } from './ui';
import { readPages, useAccountingData } from './use-data';
import { treatmentLabels, type WorkItem } from './work-model';
import { useWorkspace, type Year } from './workspace';
import {
  beyondReview,
  inventoryChoices,
  citesDocument,
  followingYear,
  isOutdated,
  isProposalOf,
  isRefused,
  offersReserve,
  previewOf,
  waitingAction,
  yearAction,
  yearSteps,
  type InventoryChoices,
  type NamedEntry,
  type YearFinding,
  type YearReview,
  type YearStep,
} from './year-close-model';

/** The days the engine writes in its messages, as the interface shows them. */
const withDates = (message: string) =>
  message.replace(/\b\d{4}-\d{2}-\d{2}\b/g, (day) => formatDate(day));
const isMonth = (item: string) => /^\d{4}-\d{2}$/.test(item);
const SeverityChip = ({ severity }: { severity: 'block' | 'warn' }) => (
  <Chip tone={severity === 'block' ? 'danger' : 'warning'}>
    {severity === 'block' ? 'Blochează' : 'Atenționare'}
  </Chip>
);

/** The proposals that wait for a person or for their posting, read again with the workspace. */
function useOpenProposals(enabled: boolean) {
  const { invoke, version } = useWorkspace();
  const [read, setRead] = useState<{
    version: number;
    proposals: ProposalRead[];
    error: string;
  } | null>(null);
  useEffect(() => {
    if (!enabled) return;
    let active = true;
    Promise.all(
      (['proposed', 'approved', 'stale', 'blocked'] as const).map((status) =>
        readPages<ProposalRead>(invoke, 'proposals.list', { status, withInput: true, limit: 200 }),
      ),
    ).then(
      (pages) => active && setRead({ version, proposals: pages.flat().filter(isOpen), error: '' }),
      (reason: unknown) =>
        active &&
        setRead((known) => ({
          version,
          proposals: known?.proposals ?? [],
          error: failure(reason, 'Propunerile nu au putut fi citite.'),
        })),
    );
    return () => {
      active = false;
    };
  }, [enabled, invoke, version]);
  return {
    proposals: read?.proposals ?? [],
    ready: !enabled || (read?.version === version && !read.error),
    error: read?.error ?? '',
  };
}
type OpenProposals = ReturnType<typeof useOpenProposals>;

/** Keeps a person's place: when what they were in leaves the section with the data read again, the
 * focus goes to its heading instead of the page. */
function useKeptFocus(
  section: { current: HTMLElement | null },
  heading: { current: HTMLElement | null },
  data: unknown,
) {
  const inside = useRef(false);
  useEffect(() => {
    const entered = ({ target }: Event) => {
      inside.current = target instanceof Node && !!section.current?.contains(target);
    };
    // A press on the page's text leaves the section on purpose.
    const pressed = ({ target }: Event) => {
      if (!(target instanceof Element && target.closest('a, button, input, select, label')))
        inside.current = false;
    };
    document.addEventListener('focusin', entered);
    document.addEventListener('pointerdown', pressed);
    return () => {
      document.removeEventListener('focusin', entered);
      document.removeEventListener('pointerdown', pressed);
    };
  }, [section]);
  useEffect(() => {
    if (inside.current && (document.activeElement ?? document.body) === document.body)
      heading.current?.focus();
  }, [heading, data]);
}

/**
 * „Închiderea exercițiului”: what the engine's review still asks of the year, each item with what
 * a person does about it, then the reviewed close, the next year and the reviewed reopening.
 */
export function YearClose({
  year,
  lastClosed,
}: {
  year: Year;
  /** The last month closed, of any year; none when no month is. */
  lastClosed: string | undefined;
}) {
  const { can, invoke, refresh, form, version } = useWorkspace();
  const mayRequest = can('years.close.request');
  const lastMonthClosed = !!lastClosed && lastClosed >= year.to.slice(0, 7);
  // Only the last month closed reopens, and with its year locked, none does.
  const reopened =
    lastClosed && year.from.slice(0, 7) <= lastClosed && lastClosed <= year.to.slice(0, 7)
      ? lastClosed
      : null;
  const focusHeading = () => heading.current?.focus();
  const review = useAccountingData<YearReview>(
    'yearend.review',
    { financialYearId: year.id },
    can('yearend.review'),
  );
  const closed = review.data?.closed === true;
  const work = useAccountingData<WorkItem[]>(
    'work.list',
    { kinds: ['yearend.review'], limit: 200 },
    review.data?.closed === false && can('work.list'),
    true,
  );
  const requests = useAccountingData<ActionView[]>(
    'actions.list',
    { kind: 'years.close', limit: 200 },
    review.data?.closed === false && can('actions.list'),
    true,
  );
  const double = form === 'srl';
  const proposals = useOpenProposals(double && !closed && can('proposals.list'));
  // A refused close says what stood at that moment: any change to the books since makes it old.
  const [refused, setRefused] = useState<{ request: ActionView; version: number } | null>(null);
  const [checking, setChecking] = useState(false);
  const [problem, setProblem] = useState('');
  // The request whose approval was refused because the books had changed.
  const [stale, setStale] = useState('');
  const heading = useRef<HTMLHeadingElement>(null);
  const section = useRef<HTMLElement>(null);
  useKeptFocus(section, heading, review.data);
  const outcome = useRef<HTMLDivElement>(null);
  const asked = useRef(false);
  const waiting = waitingAction(requests.data ?? [], { financialYearId: year.id });
  const refusal = refused?.version === version ? refused.request : null;
  // The answer to a request takes the focus once it is on the screen.
  useEffect(() => {
    if (!asked.current || checking || requests.loading) return;
    asked.current = false;
    outcome.current?.focus();
  }, [checking, requests.loading, refusal, waiting?.id]);
  if (!can('yearend.review') || !form) return null;

  const steps = yearSteps(review.data?.items ?? [], work.data ?? [], year.to);
  const ended = todayInRomania() > year.to;
  const ready = !review.loading && !review.error && !requests.loading;
  const inventory = steps.find((step) => yearAction(step, steps)?.kind === 'inventory');
  const outdated = !!waiting && isOutdated(waiting, { stale, monthsOpen: !lastMonthClosed, steps });
  const later = !!lastClosed && lastClosed > year.to.slice(0, 7) ? lastClosed : null;
  const check = async () => {
    setChecking(true);
    setProblem('');
    setRefused(null);
    asked.current = true;
    try {
      const request = await invoke<ActionView>('years.close.request', { financialYearId: year.id });
      if (isRefused(request)) setRefused({ request, version });
      else refresh();
    } catch (reason) {
      asked.current = false;
      setProblem(failure(reason, 'Verificarea exercițiului nu a reușit.'));
    }
    setChecking(false);
  };
  return (
    <section
      ref={section}
      className="acc-year-close"
      aria-labelledby="year-close"
      aria-busy={review.loading || work.loading || requests.loading}
    >
      <div className="acc-close-head">
        <h2 id="year-close" ref={heading} tabIndex={-1}>
          Închiderea exercițiului {year.label}
        </h2>
        {review.data ? (
          <Chip tone={closed ? 'success' : 'neutral'}>{closed ? 'închis' : 'deschis'}</Chip>
        ) : null}
      </div>
      {[review.error, work.error, requests.error, proposals.error, problem]
        .filter((text, index, all) => text && all.indexOf(text) === index)
        .map((text) => (
          <p key={text} role="alert" className="acc-error">
            {text}
          </p>
        ))}
      {!review.data && !review.error ? <p className="acc-hint">Se verifică exercițiul…</p> : null}
      {review.data && !closed ? (
        <>
          {ended ? null : (
            <p className="acc-hint">
              Exercițiul se încheie la {formatDate(year.to)}. Inventarierea și închiderea se fac
              după această dată.
            </p>
          )}
          {steps.length ? (
            <ol className="acc-year-steps" aria-label="Constatări la sfârșitul exercițiului">
              {steps.map((step) => (
                <li key={step.id} data-check={step.check}>
                  <SeverityChip severity={step.severity} />
                  <div className="acc-year-step">
                    <StepMessage step={step} />
                    <StepAction
                      step={step}
                      steps={steps}
                      year={year}
                      proposals={proposals}
                      inventory={step.id === inventory?.id}
                    />
                  </div>
                </li>
              ))}
            </ol>
          ) : (
            <p className="acc-close-clear">Nicio constatare la sfârșitul exercițiului.</p>
          )}
          {double ? <StatedProvisions year={year} /> : null}
          {double && ended && !lastMonthClosed && offersReserve(review.data) ? (
            <LegalReserve year={year} proposals={proposals} />
          ) : null}
          {refusal ? (
            <div
              ref={outcome}
              tabIndex={-1}
              className="acc-close acc-year-outcome"
              role="group"
              aria-label="Rezultatul verificării"
            >
              <p>
                <strong>Exercițiul nu poate fi închis încă.</strong>
                {steps.some(({ severity }) => severity === 'block')
                  ? ' Rezolvați constatările de mai sus care blochează.'
                  : null}
              </p>
              <Findings findings={beyondReview(refusal)} />
            </div>
          ) : waiting && outdated ? (
            <div
              ref={outcome}
              tabIndex={-1}
              className="acc-close acc-year-outcome"
              role="group"
              aria-label="Cererea de închidere"
            >
              <p>
                <strong>Cererea de închidere nu mai este actuală.</strong> Registrele s-au schimbat
                după verificare.
              </p>
            </div>
          ) : waiting ? (
            <div ref={outcome} tabIndex={-1} className="acc-year-outcome">
              <ActionDecision
                request={waiting}
                title={`Ce face închiderea exercițiului ${year.label}`}
                approve="Aprobă închiderea"
                approved="Închiderea a fost aprobată."
                execute="Închide exercițiul"
                executed={`Exercițiul ${year.label} a fost închis.`}
                available={ready}
                onStale={() => setStale(waiting.id)}
                onDone={focusHeading}
              >
                <p>
                  După închidere nu se mai fac înregistrări cu dată din {year.label}, iar lunile
                  acestuia se pot redeschide numai după redeschiderea exercițiului.
                </p>
                <Snapshot request={waiting} />
                <Findings findings={beyondReview(waiting)} />
              </ActionDecision>
            </div>
          ) : null}
          {ended && !lastMonthClosed && !refusal ? (
            <p className="acc-hint">
              {steps.length ? 'Întâi se rezolvă constatările, apoi se închid ' : 'Întâi se închid '}
              <a href="#periods-months">lunile exercițiului</a>, apoi exercițiul.
            </p>
          ) : null}
          {ended && mayRequest ? (
            <div className="acc-form-actions">
              <Button
                variant={
                  outdated
                    ? 'primary'
                    : waiting
                      ? 'quiet'
                      : lastMonthClosed
                        ? 'primary'
                        : 'secondary'
                }
                isDisabled={checking || !ready}
                onPress={() => void check()}
              >
                {waiting ? 'Verifică din nou exercițiul' : 'Verifică exercițiul pentru închidere'}
              </Button>
            </div>
          ) : null}
          {later ? (
            <p className="acc-hint">
              Luna {formatMonth(later)} este închisă. Pentru o înregistrare cu dată din {year.label}{' '}
              se redeschid întâi lunile închise de după acest exercițiu, apoi lunile lui, de la
              ultima.
            </p>
          ) : null}
          {reopened ? (
            <Reopen
              key={reopened}
              operation="periods.reopen"
              about={{ month: reopened }}
              title={`Redeschiderea lunii ${formatMonth(reopened)}`}
              opener={`Redeschide luna ${formatMonth(reopened)}`}
              approve="Aprobă redeschiderea"
              effect="În luna redeschisă se pot face din nou înregistrări, până când se închide iar."
              executed={`Luna ${formatMonth(reopened)} a fost redeschisă.`}
              onDone={focusHeading}
            />
          ) : null}
        </>
      ) : null}
      {closed || ended ? <NextYear year={year} closed={closed} onDone={focusHeading} /> : null}
      {closed ? <Reopening year={year} onDone={focusHeading} /> : null}
      {isIndividual(form) ? <YearRegisters year={year} /> : null}
    </section>
  );
}

/** The engine's message, with a partner it names by id shown by name. */
function StepMessage({ step }: { step: YearStep }) {
  const { partyId } = step.details;
  const message = withDates(step.message);
  return typeof partyId === 'string' && message.includes(partyId) ? (
    <PartnerMessage message={message} partyId={partyId} />
  ) : (
    <FindingText message={message} />
  );
}
function PartnerMessage({ message, partyId }: { message: string; partyId: string }) {
  const { name } = useSubjectName({ kind: 'party', id: partyId });
  return <FindingText message={message.replaceAll(partyId, name)} />;
}

function StepAction({
  step,
  steps,
  year,
  proposals,
  inventory,
}: {
  step: YearStep;
  steps: readonly YearStep[];
  year: Year;
  proposals: OpenProposals;
  /** The one item that carries the form of the year's inventory list. */
  inventory: boolean;
}) {
  const { can } = useWorkspace();
  const action = yearAction(step, steps);
  // What the list says is corrected where it is found, whatever else moves the finding on.
  const correction = step.check.startsWith('inventory.') ? (
    <InventoryList year={year} correcting />
  ) : null;
  if (!action) return correction;
  switch (action.kind) {
    case 'inventory':
      return inventory ? <InventoryList year={year} /> : null;
    case 'question':
      return isStatedKind(action.question.kind) ? (
        <FactAnswer question={action.question} />
      ) : (
        <>
          {action.question.kind === 'provisions.review' ? (
            <p>
              {questionKind(action.question.kind)?.prompt(
                action.question.subject,
                action.question.params as never,
              )}
            </p>
          ) : null}
          <AskInPlace question={action.question} />
          {action.question.kind === 'provisions.review' && can('questions.answer') ? (
            <p className="acc-hint">
              Obligațiile existente nu au încă un formular în această interfață și se înregistrează
              printr-un agent.
            </p>
          ) : null}
        </>
      );
    case 'proposal':
      return (
        <>
          <YearProposal
            treatment={action.treatment}
            input={action.input}
            proposals={proposals}
            choices={
              action.treatment === 'inventory.differences' ? inventoryChoices(steps) : undefined
            }
          />
          {correction}
        </>
      );
    case 'link':
      return (
        <>
          <p>
            <SectionLink section={action.section} filters={action.filters}>
              Deschide {sectionLabels[action.section]}
            </SectionLink>
          </p>
          {correction}
        </>
      );
    case 'reversal':
      return (
        <>
          <Reversals entries={action.entries} />
          {correction}
        </>
      );
    case 'waits':
      return (
        <p className="acc-hint">
          Se face ultima, după ce sunt rezolvate celelalte constatări care blochează.
        </p>
      );
    case 'missing':
      return (
        <>
          <p className="acc-hint">
            {action.label}: pasul nu are încă un formular în această interfață și se pregătește
            printr-un agent.
          </p>
          {correction}
        </>
      );
  }
}

/** The entries to reverse, in the engine's order: each is reversed on its own sheet. */
function Reversals({ entries }: { entries: readonly NamedEntry[] }) {
  return (
    <ol className="acc-year-reversals" aria-label="Note de stornat">
      {entries.map(({ entryId, number, date }) => (
        <li key={entryId}>
          <SectionLink
            section="registers"
            filters={{ registerEntry: entryId, registerEntryDate: date, reversalOf: entryId }}
          >
            Nota nr. {number} din {formatDate(date)}
          </SectionLink>
        </li>
      ))}
    </ol>
  );
}

/** What was answered about the year's obligations, and where it is corrected. */
function StatedProvisions({ year }: { year: Year }) {
  const { can } = useWorkspace();
  const questions = useAccountingData<Question[]>(
    'questions.list',
    { kind: 'provisions.review', status: 'answered', limit: 200 },
    can('questions.list'),
    true,
  );
  const asked = questions.data?.findLast(
    ({ params }) => params.year === Number(year.to.slice(0, 4)),
  );
  const value = asked?.answer?.value as
    { obligations?: { reference: string; amount: string }[] } | undefined;
  if (!asked?.answer || !value) return null;
  return (
    <p>
      Obligații pentru provizioane la {formatDate(year.to)}:{' '}
      {value.obligations?.length
        ? value.obligations
            .map(({ reference, amount }) => `${reference}, ${formatMoney(amount)}`)
            .join('; ')
        : 'nu există'}{' '}
      (răspuns din <AccountingTime instant={asked.answer.at} />
      ).{' '}
      <SectionLink section="questions" filters={{ question: asked.id }}>
        Corectează răspunsul
      </SectionLink>
    </p>
  );
}

/** Findings that have no step of their own among the review's items. */
function Findings({ findings }: { findings: readonly YearFinding[] }) {
  const { years } = useWorkspace();
  const { href } = useAccountingNavigation();
  if (!findings.length) return null;
  return (
    <ul className="acc-year-steps" aria-label="Constatări la închidere">
      {findings.map((finding, index) => {
        const months = (finding.items ?? []).filter(isMonth);
        // The year that is closed or reopened before this one.
        const earlier = years.find(({ id }) => finding.items?.includes(id));
        return (
          <li key={`${finding.code}-${index}`} data-finding={finding.code}>
            <SeverityChip severity={finding.severity} />
            <div className="acc-year-step">
              <p>
                {withDates(finding.message)}{' '}
                {months.length ? <Chip>{formatMonths(months)}</Chip> : null}
              </p>
              {finding.code === 'MONTHS_OPEN' ? (
                <p>
                  <a href="#periods-months">Lunile exercițiului</a>
                </p>
              ) : null}
              {earlier ? (
                <p>
                  <a href={href('periods', { year: earlier.id })} onClick={followLink}>
                    Exercițiul {earlier.label}
                  </a>
                </p>
              ) : null}
            </div>
          </li>
        );
      })}
    </ul>
  );
}

/** What the close records of the year's last day, as the engine counted it. */
function Snapshot({ request }: { request: ActionView }) {
  const { form } = useWorkspace();
  const { snapshot } = previewOf(request);
  if (!snapshot) return null;
  return (
    <dl className="acc-year-snapshot">
      {/* Single-entry books show no accounts to their holder. */}
      {isIndividual(form) ? null : (
        <div>
          <dt>Conturi cu sold</dt>
          <dd>{formatCount(snapshot.accounts)}</dd>
        </div>
      )}
      <div>
        <dt>Creanțe și datorii nestinse</dt>
        <dd>{formatCount(snapshot.items)}</dd>
      </div>
      <div>
        <dt>Mijloace fixe în folosință</dt>
        <dd>{formatCount(snapshot.assets)}</dd>
      </div>
    </dl>
  );
}

/** A reviewed action that waits: its exact preview, the approval of it and its execution. */
export function ActionDecision({
  request,
  title,
  approve,
  approved,
  execute,
  executed,
  available,
  onStale,
  onDone,
  children,
}: {
  request: ActionView;
  title: string;
  approve: string;
  approved: string;
  execute: string;
  executed: string;
  /** Whether the request shown is the one last read. */
  available: boolean;
  /** After it was refused because the books are no longer those of the preview. */
  onStale?: () => void;
  /** After it was carried out: this preview leaves the screen. */
  onDone: () => void;
  children: ReactNode;
}) {
  const { can, invoke, act } = useWorkspace();
  const [busy, setBusy] = useState(false);
  const decided = request.status === 'approved';
  const run = async (operation: string, input: unknown, notice: string) => {
    setBusy(true);
    const done = await act(async () => {
      try {
        await invoke(operation, input);
      } catch (reason) {
        if (reason instanceof ApiError && reason.code === 'STALE') onStale?.();
        throw reason;
      }
    }, notice);
    setBusy(false);
    return done;
  };
  return (
    <section className="acc-close" aria-label={title}>
      <div className="acc-close-head">
        <h3>{title}</h3>
        <Chip tone={decided ? 'info' : 'warning'}>{decided ? 'Aprobată' : 'De aprobat'}</Chip>
      </div>
      {children}
      <div className="acc-form-actions">
        {!decided && can('actions.approve') ? (
          <Button
            variant="primary"
            isDisabled={busy || !available}
            onPress={() =>
              run('actions.approve', { id: request.id, previewHash: request.previewHash }, approved)
            }
          >
            {approve}
          </Button>
        ) : null}
        {decided && can('actions.execute') ? (
          <Button
            variant="primary"
            isDisabled={busy || !available}
            onPress={async () => {
              if (await run('actions.execute', { id: request.id }, executed)) onDone();
            }}
          >
            {execute}
          </Button>
        ) : null}
      </div>
    </section>
  );
}

/** A reasoned reopening, of a year or of its last closed month: asked for, approved, carried out. */
export function Reopen({
  operation,
  about,
  title,
  opener,
  approve,
  effect,
  executed,
  onDone,
}: {
  operation: 'years.reopen' | 'periods.reopen';
  /** What is reopened, as the operation's input names it. */
  about: Record<string, string>;
  title: string;
  opener: string;
  approve: string;
  effect: string;
  executed: string;
  onDone: () => void;
}) {
  const { can, invoke, act, version } = useWorkspace();
  const request = `${operation}.request`;
  const requests = useAccountingData<ActionView[]>(
    'actions.list',
    { kind: operation, limit: 200 },
    can('actions.list'),
    true,
  );
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState<{ request: ActionView; version: number } | null>(null);
  const area = useFormFocus(open);
  const { form, of, check, changed } = useFieldProblems<'reason'>();
  const waiting = waitingAction(requests.data ?? [], about);
  if (waiting)
    return (
      <ActionDecision
        request={waiting}
        title={title}
        approve={approve}
        approved="Redeschiderea a fost aprobată."
        execute={opener}
        executed={executed}
        available={!requests.loading && !requests.error}
        onDone={onDone}
      >
        <p>{effect}</p>
        <p>Motiv: {previewOf(waiting).reason}</p>
      </ActionDecision>
    );
  if (!can(request)) return null;
  const submit = async () => {
    if (
      !check({
        reason:
          reason.trim().length < 10 && 'Scrieți motivul redeschiderii, în cel puțin 10 caractere.',
      })
    )
      return;
    setBusy(true);
    const answer: { request?: ActionView } = {};
    const done = await act(async () => {
      answer.request = await invoke<ActionView>(request, { ...about, reason: reason.trim() });
    }, '');
    setBusy(false);
    // The action read the workspace again: the refusal is about its next version.
    if (done && answer.request && isRefused(answer.request))
      setRefused({ request: answer.request, version: version + 1 });
    else if (done) setOpen(false);
  };
  return (
    <section ref={area} className="acc-year-reopen" aria-label={title}>
      {open ? (
        <form
          ref={form}
          className="acc-activity-form"
          aria-label={title}
          onSubmit={(event: FormEvent) => {
            event.preventDefault();
            void submit();
          }}
        >
          <TextField
            label="Motivul redeschiderii"
            value={reason}
            onChange={(text) => {
              setReason(text);
              changed('reason');
            }}
            maxLength={1000}
            {...of('reason')}
          />
          {refused?.version === version ? (
            <div role="alert">
              <Findings findings={previewOf(refused.request).findings ?? []} />
            </div>
          ) : null}
          <div className="acc-form-actions">
            <Button type="submit" variant="primary" isDisabled={busy}>
              Cere redeschiderea
            </Button>
            <Button variant="quiet" onPress={() => setOpen(false)}>
              Renunță
            </Button>
          </div>
        </form>
      ) : (
        <Button size="small" variant="quiet" data-opener onPress={() => setOpen(true)}>
          {opener}
        </Button>
      )}
    </section>
  );
}

const Reopening = ({ year, onDone }: { year: Year; onDone: () => void }) => (
  <Reopen
    operation="years.reopen"
    about={{ financialYearId: year.id }}
    title={`Redeschiderea exercițiului ${year.label}`}
    opener="Redeschide exercițiul"
    approve="Aprobă redeschiderea"
    effect="Lunile rămân închise și se redeschid separat, de la ultima. După corectură, exercițiul se închide din nou."
    executed={`Exercițiul ${year.label} a fost redeschis.`}
    onDone={onDone}
  />
);

type Opening = { matches: boolean | null; differences: unknown[]; openings: string[] };
/** The year after: opened here, then its opening against this year's close. */
function NextYear({ year, closed, onDone }: { year: Year; closed: boolean; onDone: () => void }) {
  const { can, invoke, act, years } = useWorkspace();
  const { href, replace } = useAccountingNavigation();
  const stillShown = useStillShown();
  const [busy, setBusy] = useState(false);
  const next = years.find((other) => other.kind === 'financial' && other.from > year.to);
  const opening = useAccountingData<Opening>(
    'years.opening',
    { financialYearId: next?.id },
    closed && !!next && can('years.opening'),
  );
  const following = followingYear(year);
  if (!next)
    return can('years.create') ? (
      <div className="acc-form-actions">
        <Button
          variant={closed ? 'primary' : 'secondary'}
          isDisabled={busy}
          onPress={async () => {
            setBusy(true);
            const here = stillShown();
            const done = await act(async () => {
              await invoke('years.create', following);
              // Without a year in the address the newest one is shown: this one stays on screen.
              if (here()) replace({ year: year.id });
            }, `Exercițiul ${following.label} a fost deschis.`);
            setBusy(false);
            if (done) onDone();
          }}
        >
          Deschide exercițiul {following.label}
        </Button>
      </div>
    ) : null;
  const link = (
    <a href={href('periods', { year: next.id })} onClick={followLink}>
      Exercițiul {next.label}
    </a>
  );
  if (!closed) return null;
  const { data } = opening;
  return (
    <div className="acc-year-next">
      {opening.error ? (
        <p role="alert" className="acc-error">
          {opening.error}
        </p>
      ) : null}
      {data?.matches === false ? (
        <p role="alert">
          {link} nu pornește de la închiderea exercițiului {year.label}: {data.differences.length}{' '}
          {data.differences.length === 1 ? 'poziție diferită' : 'poziții diferite'},{' '}
          {data.openings.length}{' '}
          {data.openings.length === 1 ? 'notă de deschidere' : 'note de deschidere'} în plus.
        </p>
      ) : (
        <p>
          {link}
          {data?.matches ? (
            <> este deschis, cu soldurile de la închiderea exercițiului {year.label}.</>
          ) : (
            ' este deschis.'
          )}
        </p>
      )}
    </div>
  );
}

/** What the year of a PFA, an II or an IF is told by, beside its close. */
function YearRegisters({ year }: { year: Year }) {
  const { can } = useWorkspace();
  const { href } = useAccountingNavigation();
  const links = [
    { needs: 'pfa.inventory', label: 'Registrul-inventar', register: 'inventar-pfa' },
    { needs: 'pfa.fiscalRegister', label: 'Registrul de evidență fiscală', register: 'fiscal' },
  ].filter(({ needs }) => can(needs));
  return (
    <nav className="acc-form-actions" aria-label={`Registrele și declarația anului ${year.label}`}>
      {links.map(({ label, register }) => (
        <LinkButton
          key={register}
          size="small"
          href={href('registers', { register, year: year.id })}
        >
          {label}
        </LinkButton>
      ))}
      <LinkButton
        size="small"
        href={href('deadlines', {
          return: `D212|${year.to.slice(0, 4)}`,
          month: null,
          declarationStatus: null,
          year: year.id,
        })}
      >
        Declarația unică
      </LinkButton>
    </nav>
  );
}

/** The share of the closed profit set aside, which the review does not ask for: offered while the
 * year's last month can still hold it. The engine refuses it without a profit on 121. */
function LegalReserve({ year, proposals }: { year: Year; proposals: OpenProposals }) {
  return (
    <YearProposal
      treatment="year.legalReserve"
      input={{ yearEnd: year.to }}
      proposals={proposals}
      hint="Se constituie din profitul închis în contul 121, înainte de închiderea ultimei luni."
      amount="Suma rezervei"
    />
  );
}

/** The transfer of an ended year's result, asked for where the next year's month close names it. */
export function ResultTransfer({ yearEnd, onPosted }: { yearEnd: string; onPosted: () => void }) {
  const { can, invoke } = useWorkspace();
  const proposals = useOpenProposals(can('proposals.list'));
  const input = { yearEnd };
  const waiting = proposals.proposals.find(
    ({ subject, treatment }) =>
      treatment === 'year.transferResult' && isProposalOf(subject, treatment, input),
  )?.id;
  const known = useRef<string | undefined>(undefined);
  const posted = useCurrent(onPosted);
  useEffect(() => {
    if (!proposals.ready) return;
    const left = known.current;
    known.current = waiting;
    if (!left || waiting) return;
    // It no longer waits: booked, the month is checked again; withdrawn, it can be prepared anew.
    void invoke<ProposalView>('proposals.get', { id: left }).then(
      ({ status }) => {
        if (status === 'posted') posted();
      },
      () => undefined,
    );
    // `posted` reads the latest request each time it is called.
  }, [proposals.ready, waiting, invoke]);
  return <YearProposal treatment="year.transferResult" input={input} proposals={proposals} />;
}

const shortages = [
  { id: 'company', label: 'Neimputabilă, trecută pe cheltuieli (contul 6588)' },
  {
    id: 'person',
    label: 'Imputată persoanei vinovate (contul 4282 pentru un salariat, 461 pentru altă persoană)',
  },
];

/** A year-end treatment whose input the engine's step already gives: what the person adds is the
 * document it cites, and an amount where the choice is theirs. */
function YearProposal({
  treatment,
  input,
  proposals,
  hint,
  amount: amountLabel,
  choices,
}: {
  treatment: string;
  input: Record<string, unknown>;
  proposals: OpenProposals;
  hint?: string;
  amount?: string;
  /** What only the administrator decides about the inventory's differences, never by default: who
   * bears missing cash, and which assets are a surplus rather than a purchase not yet booked. */
  choices?: InventoryChoices | undefined;
}) {
  const { can } = useWorkspace();
  const document = useEvidenceChoice();
  const { busy, refusals, clear, changed, prepare } = usePreparation(treatment);
  const fields = useFieldProblems<'evidenceId' | 'amount' | 'shortage' | 'surplus'>();
  const [open, setOpen] = useState(false);
  const [amount, setAmount] = useState<string | null>(null);
  const [borne, setBorne] = useState<string | null>(null);
  const [named, setNamed] = useState<string[]>([]);
  const shortage = choices?.shortage === true;
  const candidates = choices?.surplus ?? [];
  const surplus = candidates.filter(({ assetId }) => named.includes(assetId));
  const area = useFormFocus(open);
  const title = treatmentLabels[treatment] ?? 'Propunere';
  const cites = citesDocument(treatment);
  const waiting = proposals.proposals.filter(
    (proposal) =>
      proposal.treatment === treatment && isProposalOf(proposal.subject, treatment, input),
  );
  const submit = async () => {
    clear();
    const complete = fields.check({
      amount: !!amountLabel && !amount && 'Completați suma.',
      shortage:
        shortage &&
        (!borne
          ? 'Alegeți cine suportă lipsa.'
          : borne === 'person' &&
            'Imputarea lipsei nu are încă un formular în această interfață și se pregătește printr-un agent.'),
      surplus:
        choices?.only === true && !surplus.length && 'Bifați mijloacele fixe constatate în plus.',
      evidenceId: cites && !document.chosen && 'Alegeți documentul justificativ.',
    });
    if (!complete) return;
    const done = await prepare(document, (evidenceId) => ({
      ...input,
      ...(amountLabel ? { amount } : {}),
      ...(surplus.length
        ? { surplus: surplus.map(({ number, assetId }) => ({ number, assetId })) }
        : {}),
      ...(cites ? { evidenceId } : {}),
    }));
    if (done) setOpen(false);
  };
  const resend = useCurrent(() => {
    if (busy) return;
    keepFocus(fields.form.current);
    void submit();
  });
  if (waiting.length)
    return waiting.map((proposal) => (
      <ProposalCard
        key={`${proposal.id}:${proposal.version}:${proposal.effectHash}`}
        proposal={proposal}
        available={proposals.ready}
      />
    ));
  if (!can(`${treatment}.propose`) || !can('proposals.preview')) return null;
  return (
    <section ref={area} aria-label={title}>
      {open || !(cites || amountLabel) ? null : (
        <Button
          size="small"
          data-opener
          isDisabled={!proposals.ready}
          onPress={() => setOpen(true)}
        >
          {title}
        </Button>
      )}
      {cites || amountLabel ? null : (
        <Button size="small" isDisabled={busy || !proposals.ready} onPress={() => void submit()}>
          Pregătește: {title}
        </Button>
      )}
      {open ? (
        <form
          ref={fields.form}
          tabIndex={-1}
          className="acc-activity-form"
          aria-label={title}
          onSubmit={(event: FormEvent) => {
            event.preventDefault();
            void submit();
          }}
        >
          <div className="acc-activity-fields">
            {amountLabel ? (
              <MoneyField
                label={amountLabel}
                className="acc-activity-wide"
                value={amount}
                onChange={(value) => {
                  setAmount(value);
                  fields.changed('amount');
                  changed('amount');
                }}
                isInvalid={fields.of('amount').isInvalid}
                errorMessage={fields.of('amount').errorMessage}
              />
            ) : null}
            {shortage ? (
              <Select
                label="Lipsa de casă"
                className="acc-activity-wide"
                options={shortages}
                value={borne}
                onChange={(id) => {
                  setBorne(id);
                  fields.changed('shortage');
                }}
                {...fields.of('shortage')}
              />
            ) : null}
            <EvidenceField
              choice={document}
              label="Document justificativ"
              placeholder="Alegeți documentul"
              problem={fields.of('evidenceId')}
              onChange={() => {
                fields.changed('evidenceId');
                changed('evidenceId');
              }}
            />
          </div>
          {candidates.length ? (
            <fieldset className="acc-checklist">
              <legend>Plusuri de inventar</legend>
              {candidates.map(({ assetId, number }) => (
                <label key={assetId}>
                  <input
                    type="checkbox"
                    checked={named.includes(assetId)}
                    onChange={(event) => {
                      const { checked } = event.target;
                      setNamed((now) =>
                        checked ? [...now, assetId] : now.filter((id) => id !== assetId),
                      );
                      fields.changed('surplus');
                      changed('surplus');
                    }}
                  />
                  <span>{number} este plus de inventar, nu o achiziție</span>
                </label>
              ))}
              {fields.of('surplus').isInvalid ? (
                <p role="alert" className="acc-error">
                  {fields.of('surplus').errorMessage}
                </p>
              ) : null}
            </fieldset>
          ) : null}
          <div className="acc-form-actions">
            <Button type="submit" variant="primary" isDisabled={busy}>
              Pregătește propunerea
            </Button>
            <Button variant="quiet" onPress={() => setOpen(false)}>
              Renunță
            </Button>
          </div>
        </form>
      ) : null}
      {hint ? <p className="acc-hint">{hint}</p> : null}
      <Refusals refusals={refusals} onAnswered={resend} />
    </section>
  );
}
