'use client';

import { useEffect, useId, useMemo, useState } from 'react';
import type { ActionView } from 'xfactura-api/contracts';
import { reasonLabels } from 'xfactura-core/bank/reasons';
import { ApiError, companyPath, field } from './api';
import {
  presentEffect,
  unrendered,
  type Fact,
  type PresentedLine,
  type ProposalRead,
  type Unshown,
} from './effect-view';
import { useLoad, useWorkspace } from './workspace';
import { treatmentLabels, type WorkStepView } from './work-model';
export { treatmentLabels } from './work-model';
import { SectionLink } from './navigation';
import { isStatedKind, previewNotices, questionInPlace } from './pfa-model';
import { plainMessage } from './finding-blocks';
import { FindingText } from './finding-text';
import { AskInPlace } from './question-answer';
import { FactAnswer } from './register-items';
import { TaxDistribution } from './tax-distribution';
import { useAccountingData } from './use-data';
import { WorkDetails } from './work-details';
import { formatAmount, formatDate, formatMoney } from './format';
import {
  Button,
  Cell,
  Chip,
  Column,
  DateField,
  Row,
  Table,
  TableBody,
  TableHeader,
  TextField,
  type Tone,
} from './ui';

/** A person's decision is bound to the preview actually displayed. Execution remains a
 * separate action, which the engine re-evaluates against the same hash. */
export function ReviewedDeclarationAction({
  id,
  disabled = false,
  onRenew,
}: {
  id: string;
  disabled?: boolean;
  /** Asks for a new preview, which takes this one's place; false when it could not be made. */
  onRenew?: () => Promise<boolean>;
}) {
  const { can, invoke, act } = useWorkspace();
  const action = useAccountingData<ActionView>('actions.get', { id }, can('actions.get'));
  const [busy, setBusy] = useState(false);
  const [stale, setStale] = useState(false);
  // An answer to a notice changes what the preview says: the one shown can no longer be approved.
  const [renewal, setRenewal] = useState<'asked' | 'failed' | null>(null);
  const renew = async () => {
    setRenewal('asked');
    if (!(await onRenew?.())) setRenewal('failed');
  };
  const request = action.data;
  const preview = request?.preview;
  const findings =
    preview && typeof preview === 'object' && !Array.isArray(preview) ? preview.findings : null;
  const blocking = !Array.isArray(findings) || findings.length > 0;
  /** What the return was prepared from changed: no preview of it can be approved. */
  const outdated =
    Array.isArray(findings) &&
    findings.some(
      (finding) =>
        !!finding &&
        typeof finding === 'object' &&
        !Array.isArray(finding) &&
        finding.code === 'STALE',
    );
  // What the engine says before the approval and stops nothing, each with the way to answer it.
  const { notices, rest } = previewNotices(preview);
  const authorization = request?.operation === 'declarations.authorize';
  const run = async (operation: 'actions.approve' | 'actions.execute') => {
    if (!request) return;
    setBusy(true);
    await act(
      async () => {
        try {
          await invoke(operation, {
            id,
            ...(operation === 'actions.approve' ? { previewHash: request.previewHash } : {}),
          });
        } catch (reason) {
          if (reason instanceof ApiError && reason.code === 'STALE') setStale(true);
          throw reason;
        }
      },
      operation === 'actions.approve'
        ? 'Previzualizarea exactă a fost aprobată.'
        : authorization
          ? 'Declarația a fost autorizată pe XML-ul verificat.'
          : 'Perioada fiscală a fost redeschisă.',
    );
    setBusy(false);
  };
  return (
    <section
      className="acc-review"
      aria-label={authorization ? 'Revizuirea autorizării' : 'Revizuirea redeschiderii'}
    >
      <h5>{authorization ? 'Autorizează XML-ul verificat' : 'Redeschide perioada fiscală'}</h5>
      {action.loading ? (
        <p className="acc-hint" aria-busy="true">
          Se încarcă previzualizarea…
        </p>
      ) : null}
      {action.error ? (
        <p role="alert" className="acc-error">
          {action.error}
        </p>
      ) : null}
      {request ? (
        <>
          {notices.length ? (
            <ul className="acc-register-issues" aria-label="De știut înainte de autorizare">
              {notices.map(({ message, question }, index) => (
                <li key={index} className="acc-notice">
                  <FindingText message={message} />
                  {!question ? null : isStatedKind(question.kind) ? (
                    <FactAnswer question={question} onStated={() => void renew()} />
                  ) : (
                    <AskInPlace question={question} onAnswered={() => void renew()} />
                  )}
                </li>
              ))}
            </ul>
          ) : null}
          <WorkDetails value={rest} technical={{ previewHash: request.previewHash }} />
          <p className="acc-hint">
            {authorization
              ? 'Autorizarea blochează perioada fiscală pentru acest XML. PDF-ul se semnează și se depune în afara aplicației.'
              : 'Redeschiderea permite corectarea perioadei fiscale. Declarația rectificativă se pregătește și se autorizează separat.'}
          </p>
          {renewal === 'asked' ? (
            <p className="acc-hint" aria-live="polite" aria-busy="true">
              Răspunsul a schimbat previzualizarea. Se pregătește una nouă; până apare, nu puteți
              aproba.
            </p>
          ) : renewal === 'failed' ? (
            <div role="alert">
              <p className="acc-error">
                Răspunsul a schimbat previzualizarea, iar cea nouă nu a putut fi pregătită. Fără ea
                nu puteți aproba.
              </p>
              <Button size="small" isDisabled={disabled} onPress={() => void renew()}>
                Cereți din nou previzualizarea
              </Button>
            </div>
          ) : null}
          {outdated && authorization ? (
            <p role="alert" className="acc-error">
              Declarația nu mai corespunde datelor înregistrate. Pregătiți o versiune nouă, apoi
              autorizați-o pe aceea.
            </p>
          ) : null}
          {stale ? (
            <p role="alert" className="acc-error">
              Previzualizarea este depășită. Solicitați o previzualizare nouă înainte de a continua.
            </p>
          ) : null}
          {request.status === 'rejected' ? (
            <p>Cererea a fost respinsă.</p>
          ) : request.status === 'executed' ? (
            <p>Acțiunea a fost executată.</p>
          ) : null}
          <div className="acc-actions">
            {request.status === 'requested' && can('actions.approve') ? (
              <button
                disabled={disabled || busy || stale || !!renewal || action.unavailable || blocking}
                onClick={() => run('actions.approve')}
              >
                {authorization ? 'Aprobă autorizarea acestui XML' : 'Aprobă redeschiderea'}
              </button>
            ) : null}
            {request.status === 'approved' && can('actions.execute') ? (
              <button
                disabled={disabled || busy || stale || !!renewal || action.unavailable || blocking}
                onClick={() => run('actions.execute')}
              >
                {authorization ? 'Autorizează declarația' : 'Redeschide perioada'}
              </button>
            ) : null}
          </div>
        </>
      ) : null}
    </section>
  );
}

const statusLabels: Record<ProposalRead['status'], string> = {
  blocked: 'Blocată',
  proposed: 'De aprobat',
  approved: 'Aprobată',
  stale: 'Depășită',
  posted: 'Contabilizată',
  withdrawn: 'Retrasă',
};
const statusTones: Record<ProposalRead['status'], Tone> = {
  blocked: 'danger',
  proposed: 'accent',
  approved: 'info',
  stale: 'warning',
  posted: 'success',
  withdrawn: 'neutral',
};

/** An account's name from the company's chart, beside its code. */
function AccountName({ code }: { code: string }) {
  const { can } = useWorkspace();
  const { data } = useLoad<{ items: { code: string; name: string }[] }>(
    'accounts.list',
    { prefix: code, limit: 1 },
    can('accounts.list'),
  );
  return <>{data?.items?.find((account) => account.code === code)?.name ?? ''}</>;
}

/** A name read for a reference the effect makes, or why it could not be read. */
type Read<T> = { value: T } | { error: string };

const unique = (values: (string | null | undefined)[]) =>
  [...new Set(values.filter((value): value is string => !!value))].sort();

/** Reads each reference on its own, so one that cannot be read leaves the others named. */
async function readEach<T>(ids: string[], read: (id: string) => Promise<T>, failure: string) {
  const results = await Promise.allSettled(ids.map(read));
  return new Map<string, Read<T>>(
    ids.map((id, index) => {
      const result = results[index]!;
      return [id, result.status === 'fulfilled' ? { value: result.value } : { error: failure }];
    }),
  );
}

/**
 * The names of the partners the effect's lines name where the proposal does not: the partner of a
 * line that names no position of that partner (a position's partner comes with the proposal, in
 * `effect.positions`). Every one is read; `ready` only once each has been, at the workspace's
 * current version, and none failed.
 */
function useLinePartners(lines: readonly PresentedLine[], enabled: boolean) {
  const { invoke, version } = useWorkspace();
  const wanted = JSON.stringify(
    unique(lines.map((line) => (line.partner === null ? line.partyId : null))),
  );
  const [read, setRead] = useState<{
    key: string;
    version: number;
    names: Map<string, Read<string>>;
  } | null>(null);
  useEffect(() => {
    const need = JSON.parse(wanted) as string[];
    if (!enabled || !need.length) return;
    let active = true;
    void readEach(
      need,
      async (id) => {
        const party = await invoke<{ name?: string }>('parties.get', { partyId: id });
        if (!party.name) throw new Error('unnamed');
        return party.name;
      },
      'Nu s-a putut citi partenerul.',
    ).then((names) => {
      if (active) setRead({ key: wanted, version, names });
    });
    return () => {
      active = false;
    };
  }, [invoke, wanted, version, enabled]);
  const none = wanted === '[]';
  const names = !none && read?.key === wanted ? read.names : null;
  const current = none || (read?.key === wanted && read.version === version);
  const failed = !!names && [...names.values()].some((entry) => 'error' in entry);
  return { names, ready: current && !failed, failed };
}

/** What a read says: the value, or why it could not be read; nothing while it is read. */
const said = <T,>(read: Read<T> | undefined, show: (value: T) => string) =>
  !read ? '' : 'value' in read ? show(read.value) : read.error;

const technicalLabels: Record<string, string> = {
  lines: 'Linii',
  openItems: 'Poziții noi',
  taxEntries: 'Înregistrări de TVA',
  schedules: 'Scadențare',
  rows: 'Rânduri',
  stockLayers: 'Loturi de stoc',
  stockMoves: 'Mișcări de stoc',
  explanation: 'Explicație',
  summary: 'Rezumat',
  details: 'Detalii',
  journalClass: 'Clasa jurnalului',
  journalCode: 'Jurnal',
  partyId: 'Partener',
  openItem: 'Poziție',
  rateId: 'Curs',
  analytics: 'Analitice',
  costCenter: 'Centru de cost',
  project: 'Proiect',
  item: 'Articol',
  id: 'Identificator',
  documentId: 'Document',
  normalSide: 'Sold normal',
  mayReverse: 'Poate trece pe sold invers',
  key: 'Cheie',
  attributes: 'Atribute',
  warehouse: 'Gestiune',
  layer: 'Lot',
  mayGoNegative: 'Poate scădea sub zero',
  kind: 'Tip',
  currency: 'Monedă',
  positions: 'Poziții',
  controlAccount: 'Cont',
  party: 'Partener',
  name: 'Denumire',
  taxId: 'Cod fiscal',
  document: 'Document',
  origin: 'Înregistrarea care a deschis-o',
  entryId: 'Înregistrare',
  journal: 'Jurnal',
  number: 'Număr',
  date: 'Data',
  reference: 'Referință',
};
/** How an entry of a list is named under its list: `Linia 2`, `Rândul 1`. */
const technicalEntries: Record<string, string> = {
  lines: 'Linia',
  openItems: 'Poziția',
  taxEntries: 'Înregistrarea',
  schedules: 'Scadențarul',
  rows: 'Rândul',
  stockLayers: 'Lotul',
  stockMoves: 'Mișcarea',
};

/** What the named sections of the card do not show, verbatim, under its fields' names. */
function TechnicalTree({ value, parent = '' }: { value: Unshown; parent?: string }) {
  if (value === null || typeof value !== 'object')
    return <code>{value === null ? '—' : String(value)}</code>;
  return (
    <dl className="acc-work-details">
      {Object.entries(value).map(([key, item]) => (
        <div key={key}>
          <dt>
            {/^\d+$/.test(key)
              ? `${technicalEntries[parent] ?? 'Nr.'} ${Number(key) + 1}`
              : (technicalLabels[key] ?? <code>{key}</code>)}
          </dt>
          <dd>
            <TechnicalTree value={item} parent={key} />
          </dd>
        </div>
      ))}
    </dl>
  );
}

/** A section's facts, each with its label. */
const factsText = (facts: Fact[]) => facts.map((fact) => `${fact.label} ${fact.value}`).join(' · ');

type ProposalIssue = ProposalRead['issues'][number];

/** The proposal's input with the day its invoice was received, for `proposals.revise`; null when
 * this reader is not given the input, which then cannot be sent back whole. */
export const heldDateRevision = (
  proposal: ProposalRead,
  heldOn: string,
): { proposalId: string; version: number; input: Record<string, unknown> } | null =>
  proposal.input && !proposal.redacted
    ? {
        proposalId: proposal.id,
        version: proposal.version,
        input: { ...proposal.input, heldOn },
      }
    : null;

/** The proposal's input saying the credit note corrects an invoice wrong from the start
 * (`CREDIT_CAUSE`), for `proposals.revise`; null when this reader is not given the input whole. */
export const creditErrorRevision = (
  proposal: ProposalRead,
): { proposalId: string; version: number; input: Record<string, unknown> } | null =>
  proposal.input && !proposal.redacted
    ? {
        proposalId: proposal.id,
        version: proposal.version,
        input: { ...proposal.input, cause: 'error' },
      }
    : null;

/** The day the invoice was received, stated where the engine assumed it (`HELD_DATE_ASSUMED`):
 * at most the day its file was added. */
function HeldDateForm({
  issue,
  disabled,
  onState,
}: {
  issue: ProposalIssue;
  disabled: boolean;
  onState: (heldOn: string) => void;
}) {
  const recordedOn = (issue.details as { recordedOn?: unknown } | undefined)?.recordedOn;
  return (
    <form
      className="acc-checklist-date"
      aria-label="Data primirii facturii"
      onSubmit={(event) => {
        event.preventDefault();
        const heldOn = field(new FormData(event.currentTarget), 'heldOn');
        if (heldOn) onState(heldOn);
      }}
    >
      <DateField
        label="Data primirii facturii"
        name="heldOn"
        isRequired
        {...(typeof recordedOn === 'string' ? { maxValue: recordedOn } : {})}
      />
      <Button type="submit" isDisabled={disabled}>
        Folosește această dată
      </Button>
    </form>
  );
}

/**
 * A proposal's review: the retained evidence beside the exact effect, the warnings a person
 * confirms, and the decision on this exact version (approve, or post once approved) or its
 * withdrawal. The effect is shown whole: its named sections, then under „Detalii tehnice” every
 * field they do not show, with the hashes and rule keys. Positions and their partners are named as
 * the proposal names them (`effect.positions`); only the partner of a line that names no position
 * of that partner is read, with `parties.get`. No decision is offered until the read of the
 * proposal is current (`available`), the proposal names every position the effect names, and
 * every partner read has been.
 */
export function ProposalCard({
  proposal,
  steps,
  available = true,
  titled = true,
}: {
  proposal: ProposalRead;
  steps?: WorkStepView[];
  /** Whether the proposal shown is the one last read: false while it is read again, or when the
   * read failed. */
  available?: boolean;
  /** False where the heading above the card already names the treatment. */
  titled?: boolean;
}) {
  const { can, invoke, act, refresh } = useWorkspace();
  const [acknowledged, setAcknowledged] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [withdrawing, setWithdrawing] = useState(false);
  const blocked = useId();
  const effect = proposal.effect;
  const permitted = (operation: string) =>
    can(operation) &&
    !proposal.redacted &&
    (steps?.find((step) => step.operation === operation)?.allowed ?? true);
  const warnings = proposal.issues.filter((issue) => issue.severity === 'ack');
  const notes = proposal.issues.filter((issue) => issue.severity !== 'ack');
  const unreviewed = proposal.rules.used.filter((rule) => rule.status !== 'signed');
  const review = {
    proposalId: proposal.id,
    version: proposal.version,
    effectHash: proposal.effectHash,
  };
  const run = async (action: () => Promise<unknown>, success: string) => {
    setBusy(true);
    const done = await act(action, success);
    setBusy(false);
    return done;
  };
  const unconfirmed = warnings.filter((warning) => !acknowledged.includes(warning.code));
  const asked = notes.map((issue) => questionInPlace(issue.details)).find((found) => !!found);
  const assumed = warnings.find((issue) => issue.code === 'HELD_DATE_ASSUMED');
  const open = proposal.status !== 'posted' && proposal.status !== 'withdrawn';
  const presented = useMemo(() => (effect ? presentEffect(effect) : null), [effect]);
  const partners = useLinePartners(presented?.lines ?? [], !!effect && !proposal.redacted);
  const technical = effect && presented ? unrendered(effect, presented.shown) : undefined;
  // A decision waits until the card shows everything that tells this effect from another, as
  // last read.
  const decidable =
    available && (!effect || !!proposal.redacted || (partners.ready && !presented?.unavailable));
  // Whether the card offers a decision, which then says why it waits: for a partner whose read
  // failed, until it is read again; for a position the proposal does not name for this reader,
  // which no read brings, for good.
  const decision =
    (proposal.status === 'proposed' && permitted('proposals.approve')) ||
    (proposal.status === 'approved' && permitted('ledger.post'));
  const positions = (presented?.lines ?? []).some((line) => line.openItem || line.settlement);
  const partner = (line: PresentedLine) =>
    line.partner ?? (line.partyId ? said(partners.names?.get(line.partyId), (name) => name) : '');
  return (
    <article
      className="acc-review acc-proposal"
      aria-label={effect?.description ?? proposal.subject}
    >
      <div className="acc-review-heading">
        <div>
          {titled ? (
            <h4 className="acc-proposal-title">
              {treatmentLabels[proposal.treatment] ?? 'Propunere contabilă'}
            </h4>
          ) : null}
          <p>
            {effect ? `${effect.description} · ${formatDate(effect.date)}` : proposal.subject} ·
            versiunea {proposal.version}
          </p>
        </div>
        <Chip tone={statusTones[proposal.status]}>{statusLabels[proposal.status]}</Chip>
      </div>
      {notes.length ? (
        <ul className="acc-review-notes">
          {notes.map((issue) => (
            <li key={`${issue.code}:${issue.path ?? ''}`}>
              <FindingText message={issue.message} blocks={issue.severity === 'block'} />
            </li>
          ))}
        </ul>
      ) : null}
      {asked && open && !proposal.redacted ? (
        <AskInPlace
          key={`${proposal.version}:${asked.kind}`}
          question={asked}
          onAnswered={() => {
            if (proposal.input && permitted('proposals.revise'))
              void run(
                () =>
                  invoke('proposals.revise', {
                    proposalId: proposal.id,
                    version: proposal.version,
                    input: proposal.input,
                  }),
                'Propunerea a fost evaluată din nou, cu răspunsul dat.',
              );
          }}
        />
      ) : null}
      {proposal.status === 'stale' ? (
        <p className="acc-hint">
          Propunerea nu mai corespunde evaluării actuale. Retrageți-o și pregătiți-o din nou.
        </p>
      ) : null}
      {proposal.basis?.reasons?.length ? (
        <div>
          <p className="acc-hint">Propusă automat de xFactura, pentru că:</p>
          <ul className="acc-review-notes">
            {proposal.basis.reasons.map((reason) => (
              <li key={reason}>{reasonLabels[reason] ?? 'Motiv nespecificat.'}</li>
            ))}
          </ul>
        </div>
      ) : null}
      {unreviewed.length ? (
        <p className="acc-hint">
          {unreviewed.length === 1
            ? 'Calculul folosește un parametru fiscal neverificat de expertul contabil.'
            : `Calculul folosește ${unreviewed.length} parametri fiscali neverificați de expertul contabil.`}
        </p>
      ) : null}
      <div className="acc-review-columns">
        <ProposalEvidence proposal={proposal} />
        <section className="acc-review-effect" aria-label="Efectul exact">
          <h5>Efectul exact</h5>
          {effect && presented ? (
            <>
              <Table aria-label="Efectul exact">
                <TableHeader>
                  <Column isRowHeader>Cont</Column>
                  <Column>Denumire</Column>
                  <Column numeric>Debit</Column>
                  <Column numeric>Credit</Column>
                  <Column>Partener</Column>
                  {positions ? <Column>Poziție</Column> : null}
                </TableHeader>
                <TableBody>
                  {presented.lines.map((line, index) => (
                    <Row key={index} id={index}>
                      <Cell>{line.account}</Cell>
                      <Cell>
                        <span className="acc-effect-name">
                          <AccountName code={line.account} />
                        </span>
                        {line.memo ? <span className="acc-effect-memo">{line.memo}</span> : null}
                        {line.includes ? (
                          <span className="acc-effect-memo">{line.includes}</span>
                        ) : null}
                      </Cell>
                      <Cell numeric>
                        {line.debit}
                        {line.debit && line.currency ? (
                          <span className="acc-effect-currency">{line.currency}</span>
                        ) : null}
                      </Cell>
                      <Cell numeric>
                        {line.credit}
                        {line.credit && line.currency ? (
                          <span className="acc-effect-currency">{line.currency}</span>
                        ) : null}
                      </Cell>
                      <Cell>{partner(line)}</Cell>
                      {positions ? (
                        <Cell>
                          {line.position ? (
                            <span className="acc-effect-position">{line.position}</span>
                          ) : null}
                          {line.settlement ? (
                            <span className="acc-effect-position">{line.settlement}</span>
                          ) : null}
                        </Cell>
                      ) : null}
                    </Row>
                  ))}
                </TableBody>
              </Table>
              {presented.distribution ? (
                <TaxDistribution distribution={presented.distribution} />
              ) : null}
              {presented.created.length ? (
                <dl className="acc-review-meta acc-review-positions" aria-label="Poziții noi">
                  {presented.created.map((item) => (
                    <div key={item.id}>
                      <dt>{[item.label, item.partner].filter(Boolean).join(' · ')}</dt>
                      <dd>{factsText(item.facts)}</dd>
                    </div>
                  ))}
                </dl>
              ) : null}
              {presented.taxes.length ? (
                <dl className="acc-review-meta acc-review-tax" aria-label="TVA">
                  {presented.taxes.map((entry, index) => (
                    <div key={index}>
                      <dt>{entry.title}</dt>
                      <dd>{factsText(entry.facts)}</dd>
                    </div>
                  ))}
                </dl>
              ) : null}
              {presented.schedules.map((schedule, index) => {
                // Without the position, its currency is unknown: the amounts are shown bare.
                const amount = (value: string) =>
                  schedule.currency ? formatMoney(value, schedule.currency) : formatAmount(value);
                return (
                  <div key={index} className="acc-review-schedule">
                    <p className="acc-review-schedule-title">
                      {['Scadențe', schedule.label, schedule.partner].filter(Boolean).join(' · ')}
                    </p>
                    <p className="acc-review-schedule-facts">{factsText(schedule.facts)}</p>
                    <table className="acc-review-rows">
                      <thead>
                        <tr>
                          <th scope="col">Perioadă</th>
                          <th scope="col">Scadență</th>
                          <th scope="col" className="acc-numeric">
                            Sumă
                          </th>
                          <th scope="col">Cont</th>
                        </tr>
                      </thead>
                      <tbody>
                        {schedule.rows.map((row, rowIndex) => (
                          <tr key={rowIndex}>
                            <td>{row.key}</td>
                            <td>{row.due}</td>
                            <td className="acc-numeric">{amount(row.amount)}</td>
                            <td>{row.counterAccount}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                );
              })}
              {presented.layers.length || presented.moves.length ? (
                <dl className="acc-review-meta acc-review-stock" aria-label="Stocuri">
                  {presented.layers.map((facts, index) => (
                    <div key={`layer${index}`}>
                      <dt>Lot nou</dt>
                      <dd>{factsText(facts)}</dd>
                    </div>
                  ))}
                  {presented.moves.map((facts, index) => (
                    <div key={`move${index}`}>
                      <dt>Mișcare de stoc</dt>
                      <dd>{factsText(facts)}</dd>
                    </div>
                  ))}
                </dl>
              ) : null}
            </>
          ) : null}
        </section>
      </div>
      {warnings.length && proposal.status === 'proposed' ? (
        <fieldset className="acc-checklist">
          <legend>De confirmat</legend>
          {warnings.map((issue) => (
            <label key={`${issue.code}:${issue.path ?? ''}`}>
              <input
                type="checkbox"
                checked={acknowledged.includes(issue.code)}
                onChange={(event) =>
                  setAcknowledged((current) =>
                    event.target.checked
                      ? [...current, issue.code]
                      : current.filter((code) => code !== issue.code),
                  )
                }
              />
              <span>{plainMessage(issue.message)}</span>
            </label>
          ))}
        </fieldset>
      ) : null}
      {assumed &&
      proposal.status === 'proposed' &&
      permitted('proposals.revise') &&
      proposal.input ? (
        <HeldDateForm
          issue={assumed}
          disabled={busy || !available}
          onState={(heldOn) => {
            const revision = heldDateRevision(proposal, heldOn);
            if (revision)
              void run(
                () => invoke('proposals.revise', revision),
                'Data primirii a fost înregistrată: verificați noua versiune.',
              );
          }}
        />
      ) : null}
      {warnings.some((issue) => issue.code === 'CREDIT_CAUSE') &&
      proposal.status === 'proposed' &&
      permitted('proposals.revise') &&
      creditErrorRevision(proposal) ? (
        <div className="acc-form-actions">
          <Button
            variant="quiet"
            isDisabled={busy || !available}
            onPress={() =>
              void run(
                () => invoke('proposals.revise', creditErrorRevision(proposal)!),
                'Nota de credit corectează o eroare: verificați noua versiune.',
              )
            }
          >
            Factura era greșită: corectează eroarea
          </Button>
        </div>
      ) : null}
      {withdrawing ? (
        <form
          className="acc-review-withdraw"
          onSubmit={(event) => {
            event.preventDefault();
            const reason = field(new FormData(event.currentTarget), 'reason');
            void run(
              () => invoke('proposals.withdraw', { proposalId: proposal.id, reason }),
              'Propunerea a fost retrasă.',
            );
          }}
        >
          <TextField label="Motivul retragerii" name="reason" isRequired minLength={10} />
          <div className="acc-form-actions">
            <Button type="submit" variant="danger" isDisabled={busy || !available}>
              Retrage propunerea
            </Button>
            <Button variant="quiet" onPress={() => setWithdrawing(false)}>
              Renunță
            </Button>
          </div>
        </form>
      ) : (
        <div className="acc-actions">
          {decision && partners.failed ? (
            <p className="acc-hint acc-review-blocked">
              Decizia așteaptă detaliile care nu s-au putut citi.{' '}
              <Button size="small" variant="quiet" onPress={refresh}>
                Reîncearcă
              </Button>
            </p>
          ) : null}
          {decision && presented?.unavailable ? (
            <p className="acc-hint acc-review-blocked">
              Nu aveți acces la una dintre pozițiile acestei propuneri.
            </p>
          ) : null}
          {proposal.status === 'proposed' &&
          permitted('proposals.approve') &&
          decidable &&
          unconfirmed.length ? (
            <p id={blocked} className="acc-hint acc-review-blocked">
              {unconfirmed.length === 1
                ? 'Înainte de aprobare, bifați avertismentul de la „De confirmat”.'
                : 'Înainte de aprobare, bifați avertismentele de la „De confirmat”.'}
            </p>
          ) : null}
          {open && permitted('proposals.withdraw') ? (
            <Button
              variant="quiet"
              isDisabled={busy || !available}
              onPress={() => setWithdrawing(true)}
            >
              Retrage
            </Button>
          ) : null}
          {proposal.status === 'proposed' && permitted('proposals.approve') ? (
            <Button
              variant="primary"
              isDisabled={busy || !decidable || unconfirmed.length > 0}
              aria-describedby={unconfirmed.length ? blocked : undefined}
              onPress={() =>
                run(
                  () => invoke('proposals.approve', { ...review, acknowledge: acknowledged }),
                  'Versiunea a fost aprobată.',
                )
              }
            >
              Aprobă această versiune
            </Button>
          ) : null}
          {proposal.status === 'approved' && permitted('ledger.post') ? (
            <Button
              variant="primary"
              isDisabled={busy || !decidable}
              onPress={() =>
                run(() => invoke('ledger.post', review), 'Înregistrarea a fost contabilizată.')
              }
            >
              Contabilizează
            </Button>
          ) : null}
        </div>
      )}
      <details className="acc-disclosure acc-technical">
        <summary>Detalii tehnice</summary>
        <dl className="acc-work-details">
          <div>
            <dt>Amprenta efectului</dt>
            <dd>
              <code>{proposal.effectHash}</code>
            </dd>
          </div>
          {unreviewed.length ? (
            <div>
              <dt>Parametri neverificați</dt>
              <dd>{unreviewed.map((rule) => rule.id).join(', ')}</dd>
            </div>
          ) : null}
          {technical !== undefined ? (
            <div>
              <dt>Efectul, în afara celor de mai sus</dt>
              <dd>
                <TechnicalTree value={technical} />
              </dd>
            </div>
          ) : null}
        </dl>
      </details>
    </article>
  );
}

function EvidenceLink({ id }: { id: string }) {
  const { company, evidence } = useWorkspace();
  const file = evidence.find((candidate) => candidate.id === id);
  return (
    <a
      href={`${companyPath(company.id)}/evidence/${encodeURIComponent(id)}`}
      target="_blank"
      rel="noreferrer"
    >
      {file?.filename ?? 'Deschide documentul justificativ'}
    </a>
  );
}

function DocumentEvidence({ id }: { id: string }) {
  const { data, error } = useLoad<{
    number: string | null;
    date: string;
    evidenceId: string | null;
    currency: string | null;
    totals: { net: string; tax: string; gross: string } | null;
  }>('documents.get', { id });
  if (error) return <p className="acc-error">{error}</p>;
  if (!data) return <p className="acc-hint">Se încarcă documentul…</p>;
  return (
    <div>
      <p>
        {data.number ?? 'Document fără număr'} · {formatDate(data.date)}
      </p>
      {data.totals ? <p>{formatMoney(data.totals.gross, data.currency ?? 'RON')}</p> : null}
      {data.evidenceId ? (
        <EvidenceLink id={data.evidenceId} />
      ) : (
        <p className="acc-hint">Documentul nu indică un fișier original.</p>
      )}
    </div>
  );
}

function MovementEvidence({ id }: { id: string }) {
  const { data, error } = useLoad<{
    items: {
      id: string;
      bookingDate: string;
      amount: string | null;
      currency: string;
      reference: string | null;
      counterparty: string | null;
    }[];
  }>('bank.movements', {});
  const movement = data?.items.find((item) => item.id === id);
  return (
    <div>
      {error ? (
        <p className="acc-error">{error}</p>
      ) : !data ? (
        <p className="acc-hint">Se încarcă mișcarea bancară…</p>
      ) : movement ? (
        <>
          <p>
            {formatDate(movement.bookingDate)}
            {movement.counterparty ? ` · ${movement.counterparty}` : ''}
          </p>
          <p>
            {movement.amount === null
              ? 'Sumă cu acces restricționat'
              : formatMoney(movement.amount, movement.currency)}
          </p>
          <p>{movement.reference}</p>
        </>
      ) : (
        <p className="acc-hint">Mișcarea nu este disponibilă.</p>
      )}
      <SectionLink section="bank">Deschide Bancă</SectionLink>
    </div>
  );
}

function ProposalEvidence({ proposal }: { proposal: ProposalRead }) {
  const input = proposal.input ?? {};
  const documents = [
    ...new Set(
      ['documentId', 'originalDocumentId'].flatMap((key) =>
        typeof input[key] === 'string' ? [input[key]] : [],
      ),
    ),
  ];
  // A distribution cites ANAF's statement of the account beside the sums it shows.
  const { evidenceId: stated } = (input.statement ?? {}) as { evidenceId?: unknown };
  const cited = input.evidenceId ?? stated;
  const evidenceId = typeof cited === 'string' ? cited : null;
  const movementId = typeof input.movementId === 'string' ? input.movementId : null;
  return (
    <aside className="acc-review-source" aria-label="Documente justificative">
      <h5>Documente justificative</h5>
      {proposal.redacted ? (
        <p className="acc-hint">Documentele necesită acces la datele acestei propuneri.</p>
      ) : (
        <>
          {documents.map((id) => (
            <DocumentEvidence key={id} id={id} />
          ))}
          {evidenceId ? <EvidenceLink id={evidenceId} /> : null}
          {movementId ? <MovementEvidence id={movementId} /> : null}
          {!documents.length && !evidenceId && !movementId ? (
            <p className="acc-hint">Datele propunerii nu indică un document justificativ.</p>
          ) : null}
        </>
      )}
    </aside>
  );
}
