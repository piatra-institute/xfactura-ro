'use client';

import { useEffect, useMemo, useState } from 'react';
import type { ActionView, ProposalView } from 'xfactura-api/contracts';
import { derivedId } from 'xfactura-core/hash';
import { ApiError, companyPath, field } from './api';
import { presentEffect, unrendered, type EffectView, type Fact, type Unshown } from './effect-view';
import { useLoad, useWorkspace } from './workspace';
import { treatmentLabels, type WorkStepView } from './work-model';
export { treatmentLabels } from './work-model';
import { SectionLink } from './navigation';
import { documentLabel, positionName, type OpenItem } from './reference-data';
import { readPages, useAccountingData } from './use-data';
import { WorkDetails } from './work-details';
import { formatDate, formatMoney } from './format';
import {
  Button,
  Cell,
  Chip,
  Column,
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
}: {
  id: string;
  disabled?: boolean;
}) {
  const { can, invoke, act } = useWorkspace();
  const action = useAccountingData<ActionView>('actions.get', { id }, can('actions.get'));
  const [busy, setBusy] = useState(false);
  const [stale, setStale] = useState(false);
  const request = action.data;
  const preview = request?.preview;
  const findings =
    preview && typeof preview === 'object' && !Array.isArray(preview) ? preview.findings : null;
  const blocking = !Array.isArray(findings) || findings.length > 0;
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
          <WorkDetails value={preview} technical={{ previewHash: request.previewHash }} />
          <p className="acc-hint">
            {authorization
              ? 'Autorizarea blochează perioada fiscală pentru acest XML. PDF-ul se semnează și se depune în afara aplicației.'
              : 'Redeschiderea permite corectarea perioadei fiscale. Declarația rectificativă se pregătește și se autorizează separat.'}
          </p>
          {stale ? (
            <p role="alert" className="acc-error">
              Previzualizarea este depășită. Solicită o previzualizare nouă înainte de a continua.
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
                disabled={disabled || busy || stale || action.unavailable || blocking}
                onClick={() => run('actions.approve')}
              >
                {authorization ? 'Aprobă autorizarea acestui XML' : 'Aprobă redeschiderea'}
              </button>
            ) : null}
            {request.status === 'approved' && can('actions.execute') ? (
              <button
                disabled={disabled || busy || stale || action.unavailable || blocking}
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

const statusLabels: Record<ProposalView['status'], string> = {
  blocked: 'Blocată',
  proposed: 'De aprobat',
  approved: 'Aprobată',
  stale: 'Depășită',
  posted: 'Contabilizată',
  withdrawn: 'Retrasă',
};
const statusTones: Record<ProposalView['status'], Tone> = {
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

type Named = { number: string | null; date: string };
/** A name read for a reference the effect makes, or why it could not be read. */
type Read<T> = { value: T } | { error: string };

/** What the effect references beyond itself: every partner, position and document it names. */
type References = {
  parties: Map<string, Read<string>>;
  /** The positions its lines and schedules name and it does not open. */
  items: Map<string, Read<OpenItem>>;
  /** The documents of the positions it opens. */
  documents: Map<string, Read<Named>>;
};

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
 * The partners, positions and documents an effect names, which tell two effects apart where
 * their accounts and amounts do not: the invoice a payment settles, the lender of a loan's
 * schedule. Every one is read; `ready` only once each has been, and none failed.
 */
function useEffectReferences(effect: EffectView | null, enabled: boolean) {
  const { invoke, version } = useWorkspace();
  const opened = effect?.openItems ?? [];
  const created = new Set(opened.map((item) => item.id));
  const wanted = JSON.stringify({
    items: unique(
      [
        ...(effect?.lines ?? []).map((line) => line.openItem),
        ...(effect?.schedules ?? []).map((schedule) => schedule.openItem),
      ].filter((id) => !created.has(id ?? '')),
    ),
    parties: unique([
      ...(effect?.lines ?? []).map((line) => line.partyId),
      ...opened.map((item) => item.partyId),
    ]),
    documents: unique(opened.map((item) => item.documentId)),
  });
  const [read, setRead] = useState<{ key: string; version: number; refs: References } | null>(null);
  useEffect(() => {
    if (!enabled) return;
    let active = true;
    const need = JSON.parse(wanted) as { items: string[]; parties: string[]; documents: string[] };
    (async (): Promise<References> => {
      const items = new Map<string, Read<OpenItem>>();
      if (need.items.length) {
        const missing = { error: 'Nu s-a putut citi poziția.' };
        try {
          const list = await readPages<OpenItem>(invoke, 'openItems.list', { openOnly: false });
          const byId = new Map(list.map((item) => [item.id, item]));
          for (const id of need.items) {
            const item = byId.get(id);
            items.set(id, item ? { value: item } : missing);
          }
        } catch {
          for (const id of need.items) items.set(id, missing);
        }
      }
      // A position's own partner is named too: a schedule may have no line that names it.
      const partyIds = unique([
        ...need.parties,
        ...[...items.values()].map((item) => ('value' in item ? item.value.partyId : null)),
      ]);
      const [parties, documents] = await Promise.all([
        readEach(
          partyIds,
          async (id) => {
            const party = await invoke<{ name?: string }>('parties.get', { partyId: id });
            if (!party.name) throw new Error('unnamed');
            return party.name;
          },
          'Nu s-a putut citi partenerul.',
        ),
        readEach(
          need.documents,
          async (id) => {
            const document = await invoke<Named>('documents.get', { id });
            return { number: document.number, date: document.date };
          },
          'Nu s-a putut citi documentul.',
        ),
      ]);
      return { parties, items, documents };
    })().then((refs) => {
      if (active) setRead({ key: wanted, version, refs });
    });
    return () => {
      active = false;
    };
  }, [invoke, wanted, version, enabled]);
  const current = read?.key === wanted && read.version === version ? read : null;
  const refs = read?.key === wanted ? read.refs : null;
  const failed =
    !!refs &&
    [...refs.parties.values(), ...refs.items.values(), ...refs.documents.values()].some(
      (entry) => 'error' in entry,
    );
  return { refs, ready: !!current && !failed, failed };
}

/** The references a person typed for the positions an effect opens, by the id the engine derives
 * from each (`derivedId(proposal, 'openItem', ref)`), from the proposal's input when it is read. */
function typedReferences(proposal: ProposalView) {
  const typed = new Map<string, string>();
  const visit = (value: unknown, key: string) => {
    if (typeof value === 'string') {
      if (key === 'ref' || key === 'newItem')
        typed.set(derivedId(proposal.id, 'openItem', value), value);
    } else if (Array.isArray(value)) for (const item of value) visit(item, '');
    else if (value && typeof value === 'object')
      for (const [name, item] of Object.entries(value)) visit(item, name);
  };
  visit(proposal.input ?? null, '');
  return typed;
}

/** What a read says: the value, or why it could not be read; nothing while it is read. */
const said = <T,>(read: Read<T> | undefined, show: (value: T) => string) =>
  !read ? '' : 'value' in read ? show(read.value) : read.error;

const dueOn = (date: string | null | undefined) => (date ? `scadentă ${formatDate(date)}` : null);

/**
 * A position as a person tells it apart. One the effect opens: the reference typed for it, its
 * document's number and date, its due date; its engine id stays under „Detalii tehnice”. One that
 * exists: its document's number and date, else its reference, and its due date.
 */
function positionLabel(
  id: string,
  effect: EffectView,
  refs: References | null,
  typed: ReadonlyMap<string, string>,
) {
  const opened = effect.openItems?.find((item) => item.id === id);
  if (opened) {
    const reference = (opened as { ref?: string }).ref ?? typed.get(id);
    const document = opened.documentId ? refs?.documents.get(opened.documentId) : undefined;
    return [
      reference ? `Poziție nouă ${reference}` : 'Poziție nouă',
      document ? said(document, documentLabel) : null,
      dueOn(opened.dueDate),
    ]
      .filter(Boolean)
      .join(' · ');
  }
  return said(refs?.items.get(id), (item) =>
    [positionName(item), dueOn(item.dueDate)].filter(Boolean).join(' · '),
  );
}

/** The partner of a position: the one it was opened for, or the one an existing position has. */
function positionPartner(id: string, effect: EffectView, refs: References | null) {
  const opened = effect.openItems?.find((item) => item.id === id);
  const read = opened ? undefined : refs?.items.get(id);
  const partyId = opened?.partyId ?? (read && 'value' in read ? read.value.partyId : null);
  return partyId ? said(refs?.parties.get(partyId), (name) => name) : '';
}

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

/**
 * A proposal's review: the retained evidence beside the exact effect, the warnings a person
 * confirms, and the decision on this exact version (approve, or post once approved) or its
 * withdrawal. The effect is shown whole: its named sections, then under „Detalii tehnice” every
 * field they do not show, with the hashes and rule keys. No decision is offered until the read of
 * the proposal is current (`available`) and every partner, position and document the effect names
 * has been read.
 */
export function ProposalCard({
  proposal,
  steps,
  available = true,
}: {
  proposal: ProposalView;
  steps?: WorkStepView[];
  /** Whether the proposal shown is the one last read: false while it is read again, or when the
   * read failed. */
  available?: boolean;
}) {
  const { can, invoke, act, refresh } = useWorkspace();
  const [acknowledged, setAcknowledged] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [withdrawing, setWithdrawing] = useState(false);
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
  const open = proposal.status !== 'posted' && proposal.status !== 'withdrawn';
  const named = useEffectReferences(effect, !!effect && !proposal.redacted);
  const typed = useMemo(() => typedReferences(proposal), [proposal]);
  const presented = useMemo(() => (effect ? presentEffect(effect) : null), [effect]);
  const technical = effect && presented ? unrendered(effect, presented.shown) : undefined;
  // A decision waits until the card shows everything that tells this effect from another, as
  // last read.
  const decidable = available && (!effect || !!proposal.redacted || named.ready);
  const positions = (presented?.lines ?? []).some((line) => line.openItem || line.settlement);
  const partner = (partyId: string | null) =>
    partyId ? said(named.refs?.parties.get(partyId), (name) => name) : '';
  return (
    <article
      className="acc-review acc-proposal"
      aria-label={effect?.description ?? proposal.subject}
    >
      <div className="acc-review-heading">
        <div>
          <h4 className="acc-proposal-title">
            {treatmentLabels[proposal.treatment] ?? 'Propunere contabilă'}
          </h4>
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
            <li
              key={`${issue.code}:${issue.path ?? ''}`}
              className={issue.severity === 'block' ? 'acc-error' : undefined}
            >
              {issue.message}
            </li>
          ))}
        </ul>
      ) : null}
      {proposal.status === 'stale' ? (
        <p className="acc-hint">
          Registrele s-au schimbat de la evaluarea acestei versiuni: revizuiește propunerea înainte
          de aprobare.
        </p>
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
                      <Cell>{partner(line.partyId)}</Cell>
                      {positions ? (
                        <Cell>
                          {line.openItem ? (
                            <span className="acc-effect-position">
                              {positionLabel(line.openItem, effect, named.refs, typed)}
                            </span>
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
              {presented.created.length ? (
                <dl className="acc-review-meta acc-review-positions" aria-label="Poziții noi">
                  {presented.created.map((item) => (
                    <div key={item.id}>
                      <dt>
                        {[positionLabel(item.id, effect, named.refs, typed), partner(item.partyId)]
                          .filter(Boolean)
                          .join(' · ')}
                      </dt>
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
                const currency =
                  effect.openItems?.find((item) => item.id === schedule.openItem)?.currency ??
                  (() => {
                    const read = named.refs?.items.get(schedule.openItem);
                    return read && 'value' in read ? read.value.currency : 'RON';
                  })();
                return (
                  <div key={index} className="acc-review-schedule">
                    <p className="acc-review-schedule-title">
                      {[
                        'Scadențe',
                        positionLabel(schedule.openItem, effect, named.refs, typed),
                        positionPartner(schedule.openItem, effect, named.refs),
                      ]
                        .filter(Boolean)
                        .join(' · ')}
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
                            <td className="acc-numeric">{formatMoney(row.amount, currency)}</td>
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
              <span>{issue.message}</span>
            </label>
          ))}
        </fieldset>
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
          {named.failed && effect && !proposal.redacted ? (
            <p className="acc-hint acc-review-blocked">
              Decizia așteaptă detaliile care nu s-au putut citi.{' '}
              <Button size="small" variant="quiet" onPress={refresh}>
                Reîncearcă
              </Button>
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
              isDisabled={
                busy ||
                !decidable ||
                warnings.some((warning) => !acknowledged.includes(warning.code))
              }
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

function ProposalEvidence({ proposal }: { proposal: ProposalView }) {
  const input = proposal.input ?? {};
  const documents = [
    ...new Set(
      ['documentId', 'originalDocumentId'].flatMap((key) =>
        typeof input[key] === 'string' ? [input[key]] : [],
      ),
    ),
  ];
  const evidenceId = typeof input.evidenceId === 'string' ? input.evidenceId : null;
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
