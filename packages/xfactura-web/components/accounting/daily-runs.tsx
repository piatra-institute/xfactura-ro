'use client';

import { useState } from 'react';
import { formatDateTime } from './format';
import { SectionLink } from './navigation';
import { ActorName, RecordNames } from './record-names';
import { failure } from './register-common';
import { useAccountingData } from './use-data';
import { Button, Chip, type Tone } from './ui';
import { useWorkspace } from './workspace';

type Schedule = {
  kind: string;
  enabled: boolean;
  by: string | null;
  nextRunAt: string | null;
  paused: boolean;
  running: boolean;
  lastSuccess: { at: string } | null;
  lastFailure: { at: string; error: string } | null;
  failing: boolean;
};
const names: Record<string, string> = {
  'spv.sync': 'Mesajele SPV',
  'fx.importBnr': 'Cursurile BNR',
};
function stateOf(run: Schedule): { label: string; tone: Tone } {
  if (!run.enabled) return { label: 'Oprită', tone: 'neutral' };
  if (run.running) return { label: 'În lucru', tone: 'accent' };
  if (run.paused) return { label: 'Suspendată', tone: 'warning' };
  return run.failing
    ? { label: 'Nereușită', tone: 'danger' }
    : { label: 'Pornită', tone: 'success' };
}

/** Preluări zilnice: each run the engine makes every day, whether it is on and how it went. */
export default function DailyRuns() {
  const { can } = useWorkspace();
  const read = useAccountingData<Schedule[]>(
    'automation.schedules.list',
    {},
    can('automation.schedules.list'),
    true,
  );
  return (
    <RecordNames>
      {read.error ? (
        <p role="alert" className="acc-error">
          {read.error}
        </p>
      ) : !read.data ? (
        <p className="acc-loading" aria-busy="true">
          Se încarcă…
        </p>
      ) : null}
      <div className="acc-activity">
        {(read.data ?? []).map((run) => (
          <Run key={run.kind} run={run} unavailable={read.unavailable} />
        ))}
      </div>
    </RecordNames>
  );
}

function Run({ run, unavailable }: { run: Schedule; unavailable: boolean }) {
  const { can, invoke, act } = useWorkspace();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const name = names[run.kind] ?? run.kind;
  const state = stateOf(run);
  const operation = `automation.schedules.${run.enabled ? 'disable' : 'enable'}`;
  const change = async () => {
    setBusy(true);
    setProblem('');
    await act(
      () => invoke(operation, { kind: run.kind }),
      run.enabled ? 'Preluarea zilnică a fost oprită.' : 'Preluarea zilnică a fost pornită.',
      (reason) => setProblem(failure(reason, 'Preluarea nu a putut fi schimbată.')),
    );
    setBusy(false);
  };
  return (
    <section className="acc-activity-part" aria-labelledby={`run-${run.kind}`} data-run={run.kind}>
      <div className="acc-activity-head">
        <h2 id={`run-${run.kind}`}>{name}</h2>
        <Chip tone={state.tone}>{state.label}</Chip>
        {can(operation) ? (
          <Button
            size="small"
            isDisabled={busy || unavailable}
            aria-label={`${run.enabled ? 'Oprește' : 'Pornește'}: ${name}`}
            onPress={change}
          >
            {run.enabled ? 'Oprește' : 'Pornește'}
          </Button>
        ) : null}
      </div>
      {problem ? (
        <p role="alert" className="acc-error">
          {problem}
        </p>
      ) : null}
      <dl className="acc-work-details">
        <div>
          <dt>Ultima reușită</dt>
          <dd>{run.lastSuccess ? formatDateTime(run.lastSuccess.at) : 'Niciuna'}</dd>
        </div>
        {run.lastFailure ? (
          <div>
            <dt>Ultima nereușită</dt>
            <dd>
              {formatDateTime(run.lastFailure.at)}: {run.lastFailure.error}
            </dd>
          </div>
        ) : null}
        {run.enabled && run.nextRunAt ? (
          <div>
            <dt>Următoarea</dt>
            <dd>{formatDateTime(run.nextRunAt)}</dd>
          </div>
        ) : null}
        {run.by ? (
          <div>
            <dt>Pornită de</dt>
            <dd>
              <ActorName person={run.by} />
            </dd>
          </div>
        ) : null}
      </dl>
      {run.failing ? <SectionLink section="review">De verificat</SectionLink> : null}
      {run.kind === 'spv.sync' ? <Pending /> : null}
    </section>
  );
}

type Message = { id: string; createdAt: number; outcome: string; detail: string | null };
/** The SPV messages that contradict the books or that ANAF sent as errors. */
function Pending() {
  const { can } = useWorkspace();
  const read = useAccountingData<Message[]>('spv.messages', {}, can('spv.messages'), true);
  const waiting = (read.data ?? []).filter((message) =>
    ['error', 'differs'].includes(message.outcome),
  );
  if (!waiting.length) return null;
  return (
    <>
      <h3>De verificat</h3>
      <ul className="acc-register-issues">
        {waiting.map((message) => (
          <li key={message.id}>
            <p>
              {formatDateTime(new Date(message.createdAt).toISOString())}
              {message.detail ? `: ${message.detail}` : ''}
            </p>
          </li>
        ))}
      </ul>
    </>
  );
}
