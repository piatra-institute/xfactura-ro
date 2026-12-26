'use client';

import { useEffect, useRef, useState, type FormEvent } from 'react';
import {
  agentAccess,
  agentPresets,
  endOfDay,
  latestExpiryDay,
  presetScopes,
  type AgentPreset,
} from 'xfactura-core/kernel';
import { addDays, parseLocalDate } from 'xfactura-core/time';
import { field } from './api';
import {
  accessLabels,
  mcpAddress,
  mcpConfiguration,
  operationGroups,
  presetHints,
  privacyNote,
  type AgentGrant,
} from './agent-model';
import { CopyField } from './copy-field';
import { formatCount, formatDate, formatDateTime, todayInRomania } from './format';
import { ActorName, RecordNames } from './record-names';
import { useAccountingData } from './use-data';
import { Button, Chip, DateField, Dialog, EmptyState, Select, TextField, type Tone } from './ui';
import { useWorkspace } from './workspace';

const statuses: Record<AgentGrant['status'], { label: string; tone: Tone }> = {
  active: { label: 'Activ', tone: 'success' },
  expired: { label: 'Expirat', tone: 'neutral' },
  revoked: { label: 'Revocat', tone: 'neutral' },
  ended: { label: 'Încetat', tone: 'neutral' },
};
/** A credential as it was issued, held only while this screen shows it. */
type Issued = { id: string; name: string; token: string };

const reasonText = (reason: unknown, fallback: string) =>
  reason instanceof Error ? reason.message : fallback;

/** Agenți: who else works on the books, what each may do, issuing an access and revoking it. */
export default function Agents() {
  const { can, capabilities, loadError, refresh } = useWorkspace();
  if (!capabilities.length)
    return loadError ? (
      <EmptyState
        message="Permisiunile tale nu au putut fi citite."
        action={{ label: 'Reîncearcă', onPress: refresh }}
      />
    ) : (
      <Loading />
    );
  if (!can('agents.list'))
    return (
      <EmptyState message="Accesul agenților este administrat de proprietar și de revizori." />
    );
  return (
    <RecordNames>
      <AgentList />
    </RecordNames>
  );
}

function Loading() {
  return (
    <p className="acc-loading" aria-busy="true">
      Se încarcă agenții…
    </p>
  );
}

function AgentList() {
  const { can } = useWorkspace();
  const { data, error, loading } = useAccountingData<AgentGrant[]>('agents.list', {}, true, true);
  const [revoking, setRevoking] = useState<AgentGrant | null>(null);
  const [problem, setProblem] = useState('');
  const [issued, setIssued] = useState<Issued | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const [revoked, setRevoked] = useState<string | null>(null);
  const active = (data ?? []).filter((grant) => grant.status === 'active');
  const past = (data ?? []).filter((grant) => grant.status !== 'active');
  // The button that opened a finished revocation goes with its row: focus moves to the list it was
  // in, unless the person has opened another dialog since.
  const gone =
    revoked !== null && !revoking && !!data && !active.some((grant) => grant.id === revoked);
  useEffect(() => {
    if (!gone) return;
    const frame = requestAnimationFrame(() => {
      setRevoked(null);
      const held = document.activeElement;
      if (!held || held === document.body) heading.current?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [gone]);
  // The engine lists every grant to who manages the company, and to anyone else their own.
  const all = can('company.revoke');
  const row = (grant: AgentGrant) => (
    <AgentRow
      key={grant.id}
      grant={grant}
      onRevoke={can('agents.revoke') ? () => setRevoking(grant) : undefined}
    />
  );
  return (
    <div className="acc-agents">
      {error || problem ? (
        <p role="alert" className="acc-error">
          {problem || error}
        </p>
      ) : null}
      {data ? (
        <section aria-busy={loading || undefined} aria-labelledby="agents-heading">
          <h2 id="agents-heading" ref={heading} tabIndex={-1}>
            Agenți activi
          </h2>
          {all ? null : (
            <p className="acc-hint">
              Vezi numai agenții cărora le-ai emis tu accesul. Proprietarul îi vede pe toți.
            </p>
          )}
          {active.length ? (
            <ul className="acc-agent-list" aria-labelledby="agents-heading">
              {active.map(row)}
            </ul>
          ) : (
            <p className="acc-hint">
              {all ? 'Niciun agent activ.' : 'Niciun agent activ cu acces emis de tine.'}
            </p>
          )}
          {past.length ? (
            <details className="acc-agent-past">
              <summary>Agenți fără acces ({formatCount(past.length)})</summary>
              <ul className="acc-agent-list" aria-label="Agenți fără acces">
                {past.map(row)}
              </ul>
            </details>
          ) : null}
        </section>
      ) : error ? null : (
        <Loading />
      )}
      {can('agents.issue') ? <Issue issued={issued} onIssued={setIssued} /> : null}
      {revoking ? (
        <RevokeDialog
          key={revoking.id}
          grant={revoking}
          onOpen={() => setProblem('')}
          onClose={() => setRevoking(null)}
          onRevoked={(id) => {
            setIssued((shown) => (shown?.id === id ? null : shown));
            setRevoking((open) => (open?.id === id ? null : open));
            setRevoked(id);
          }}
          onLateProblem={setProblem}
        />
      ) : null}
    </div>
  );
}

/** Asks before an access ends. Closed while the engine still answers, it leaves whatever opened
 * since alone; a refusal that comes then is shown above the list. */
function RevokeDialog({
  grant,
  onOpen,
  onClose,
  onRevoked,
  onLateProblem,
}: {
  grant: AgentGrant;
  onOpen: () => void;
  onClose: () => void;
  onRevoked: (id: string) => void;
  onLateProblem: (problem: string) => void;
}) {
  const { invoke, act } = useWorkspace();
  const [problem, setProblem] = useState('');
  const [busy, setBusy] = useState(false);
  const shown = useRef(false);
  const opened = useRef(onOpen);
  useEffect(() => {
    shown.current = true;
    opened.current();
    return () => {
      shown.current = false;
    };
  }, []);
  const revoke = async () => {
    setBusy(true);
    setProblem('');
    const done = await act(
      () => invoke('agents.revoke', { id: grant.id }),
      `Accesul agentului ${grant.name} a fost revocat.`,
      (reason) => {
        const text = reasonText(reason, 'Încearcă din nou.');
        if (shown.current) setProblem(text);
        else onLateProblem(`Accesul agentului ${grant.name} nu a fost revocat. ${text}`);
      },
    );
    setBusy(false);
    if (done) onRevoked(grant.id);
  };
  return (
    <Dialog
      title="Revocă accesul agentului"
      isOpen
      onOpenChange={(open) => !open && onClose()}
      footer={
        <>
          <Button variant="quiet" onPress={onClose}>
            Renunță
          </Button>
          <Button variant="danger" isDisabled={busy} onPress={revoke}>
            Revocă
          </Button>
        </>
      }
    >
      <p>
        {grant.name} pierde accesul imediat și definitiv. Propunerile pregătite până acum rămân.
      </p>
      {problem ? (
        <p role="alert" className="acc-field-error">
          {problem}
        </p>
      ) : null}
    </Dialog>
  );
}

function AgentRow({ grant, onRevoke }: { grant: AgentGrant; onRevoke?: () => void }) {
  const { capabilities } = useWorkspace();
  const access = agentAccess(grant.scopes, capabilities);
  const status = statuses[grant.status];
  return (
    <li className="acc-agent" data-agent={grant.id}>
      <div className="acc-agent-head">
        <h3>{grant.name}</h3>
        <Chip tone={status.tone}>{status.label}</Chip>
        {onRevoke && grant.status === 'active' ? (
          <Button
            size="small"
            variant="quiet"
            aria-label={`Revocă accesul agentului ${grant.name}`}
            onPress={onRevoke}
          >
            Revocă
          </Button>
        ) : null}
      </div>
      <dl className="acc-agent-facts">
        <div>
          <dt>Acces</dt>
          <dd>{accessLabels[access.level]}</dd>
        </div>
        <div>
          <dt>{grant.status === 'expired' ? 'A expirat la' : 'Expiră la'}</dt>
          <dd>{formatDateTime(grant.expiresAt)}</dd>
        </div>
        <div>
          <dt>Ultima operațiune înregistrată</dt>
          <dd>
            {grant.lastCommandAt
              ? formatDateTime(grant.lastCommandAt)
              : 'Niciuna; citirile nu se înregistrează'}
          </dd>
        </div>
        <div>
          <dt>Emis de</dt>
          <dd>
            <ActorName person={grant.createdBy} />
          </dd>
        </div>
      </dl>
      <details className="acc-agent-operations">
        <summary>Permisiuni ({formatCount(grant.scopes.length)})</summary>
        <p>{privacyNote(access)}</p>
        {operationGroups(grant.scopes, capabilities).map((group) => (
          <details key={group.label}>
            <summary>
              {group.label} ({formatCount(group.operations.length)})
            </summary>
            <ul>
              {group.operations.map((operation) => (
                <li key={operation.id}>{operation.description}</li>
              ))}
            </ul>
          </details>
        ))}
      </details>
    </li>
  );
}

/** How long an access lasts unless the person says otherwise. */
const usualDays = 30;

/** The form that issues an access; the credential it creates is shown once, below it. */
function Issue({
  issued,
  onIssued,
}: {
  issued: Issued | null;
  onIssued: (issued: Issued | null) => void;
}) {
  const { invoke, act, capabilities, summary } = useWorkspace();
  const [preset, setPreset] = useState<AgentPreset>('read');
  const [problem, setProblem] = useState('');
  const [busy, setBusy] = useState(false);
  // The engine's day; should the browser's clock tell another, that day's start.
  const today = parseLocalDate(summary.data?.date ?? todayInRomania());
  const latest = latestExpiryDay(
    todayInRomania() === today ? Date.now() : Date.parse(endOfDay(addDays(today, -1))) + 1,
  );
  const scopes = presetScopes(preset, capabilities);
  // A preset names toolsets whole; what it opens is read from the operations they hold.
  const held = capabilities.filter(
    (operation) =>
      scopes.includes(operation.id) ||
      (scopes.includes(`toolset:${operation.toolset}`) &&
        operation.agent &&
        !operation.dataClasses.includes('health')),
  );
  const note = privacyNote(
    agentAccess(
      held.map((operation) => operation.id),
      capabilities,
    ),
  );
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    const name = field(data, 'name');
    const until = field(data, 'until');
    if (!until) return;
    setProblem('');
    setBusy(true);
    await act(
      async () => {
        const grant = await invoke<Issued>('agents.issue', {
          name,
          scopes,
          expiresAt: endOfDay(parseLocalDate(until)),
        });
        onIssued({ id: grant.id, name: grant.name, token: grant.token });
        form.reset();
      },
      `Accesul pentru ${name} a fost emis.`,
      (reason) => setProblem(reasonText(reason, 'Accesul nu a putut fi emis.')),
    );
    setBusy(false);
  };
  return (
    <section className="acc-agent-issue" aria-labelledby="agent-issue-heading">
      <h2 id="agent-issue-heading">Agent nou</h2>
      <form className="acc-agent-form" onSubmit={submit}>
        <TextField
          label="Nume"
          name="name"
          autoComplete="off"
          minLength={2}
          maxLength={100}
          isRequired
        />
        <DateField
          label="Valabil până la"
          name="until"
          defaultValue={addDays(today, usualDays)}
          minValue={today}
          maxValue={latest}
          description={`Cel târziu ${formatDate(latest)}`}
          isRequired
        />
        <Select
          label="Acces"
          className="acc-agent-access"
          options={agentPresets.map((id) => ({ id, label: accessLabels[id] }))}
          value={preset}
          onChange={(value) => value && setPreset(value as AgentPreset)}
          description={
            <>
              <span className="acc-agent-does">{presetHints[preset]}</span>
              <span className="acc-agent-does">{note}</span>
            </>
          }
        />
        {problem ? (
          <p role="alert" className="acc-field-error">
            {problem}
          </p>
        ) : null}
        <div className="acc-form-actions">
          <Button type="submit" variant="primary" isDisabled={busy}>
            Emite accesul
          </Button>
        </div>
      </form>
      {issued ? <Credential key={issued.id} issued={issued} onDone={() => onIssued(null)} /> : null}
    </section>
  );
}

/**
 * What the agent's program needs to connect. The credential lives in this screen's memory alone:
 * it is not stored or logged, and leaving the screen drops it.
 */
function Credential({ issued, onDone }: { issued: Issued; onDone: () => void }) {
  const { company } = useWorkspace();
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => heading.current?.focus(), []);
  const address = mcpAddress(window.location.origin, company.id);
  return (
    <section className="acc-credential" aria-labelledby="agent-credential-heading">
      <h3 id="agent-credential-heading" ref={heading} tabIndex={-1}>
        Conectarea agentului {issued.name}
      </h3>
      <p className="acc-credential-once">
        Copiază credențiala acum: nu mai poate fi afișată după ce părăsești pagina sau emiți alt
        acces. Oricine o are poate lucra în numele tău, cu permisiunile alese.
      </p>
      <CopyField label="Credențială" value={issued.token} action="Copiază credențiala" />
      <CopyField label="Adresă MCP" value={address} action="Copiază adresa" />
      <CopyField
        label="Configurație MCP, cu credențiala inclusă"
        value={mcpConfiguration(address, company.cui, issued.token)}
        action="Copiază configurația"
        rows={11}
      />
      <div className="acc-form-actions">
        <Button onPress={onDone}>Am copiat, ascunde credențiala</Button>
      </div>
    </section>
  );
}
