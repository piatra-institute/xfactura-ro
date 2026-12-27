'use client';

import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { ProposalRead } from './effect-view';
import { EvidenceField, useEvidenceChoice } from './evidence-field';
import { formatDate, formatPeriod, todayInRomania } from './format';
import { PartyDialog } from './journal-entry';
import {
  hasVatLeft,
  laterRound,
  settlementDay,
  settlementState,
  settlementSubject,
  taxAuthorityOf,
  type BookedEntry,
  type PreviewRead,
  type SettlementState,
} from './posting-model';
import { keepFocus, Refusals, useCurrent, useFieldProblems, usePreparation } from './preparation';
import { useFormFocus } from './presentation';
import { useOpenItems, useParties } from './reference-data';
import { EntryLink } from './register-common';
import { ProposalCard } from './review';
import { Button, DateField, Select } from './ui';
import { readPages } from './use-data';
import { useWorkspace, type Workspace } from './workspace';

type Read = SettlementState & {
  /** Whether the period still holds VAT beside its settlements; null when that is not known. */
  left: boolean | null;
};

async function readSettlement(
  invoke: Workspace['invoke'],
  period: string,
  mayPropose: boolean,
): Promise<Read> {
  const proposals = await readPages<ProposalRead>(invoke, 'proposals.list', {
    subject: settlementSubject(period),
    withInput: true,
    limit: 200,
  });
  const entries = await Promise.all(
    proposals.flatMap(({ entry }) =>
      entry ? [invoke<BookedEntry>('ledger.entry', { entryId: entry.id })] : [],
    ),
  );
  const state = settlementState(proposals, entries);
  const next = mayPropose && !state.open.length ? laterRound(state) : null;
  const left = next
    ? hasVatLeft(
        await invoke<PreviewRead>('proposals.preview', { treatment: 'vat.settle', input: next }),
      )
    : null;
  return { ...state, left };
}

/** Where the period's VAT stands, kept on screen while the workspace refreshes. */
function useSettlement(period: string, enabled: boolean, mayPropose: boolean) {
  const { invoke, version } = useWorkspace();
  const [result, setResult] = useState<{
    period: string;
    version: number;
    read: Read | null;
    error: string;
  } | null>(null);
  useEffect(() => {
    if (!enabled) return;
    let active = true;
    readSettlement(invoke, period, mayPropose)
      .then((read) => {
        if (active) setResult({ period, version, read, error: '' });
      })
      .catch((reason: unknown) => {
        if (active)
          setResult((previous) => ({
            period,
            version,
            read: previous?.period === period ? previous.read : null,
            error:
              reason instanceof Error ? reason.message : 'Regularizarea TVA nu a putut fi citită.',
          }));
      });
    return () => {
      active = false;
    };
  }, [invoke, period, version, enabled, mayPropose]);
  const current = result?.period === period ? result : null;
  return {
    read: current?.read ?? null,
    error: current?.error ?? '',
    loading: current?.version !== version,
  };
}

/**
 * „Regularizare TVA” of a period, on its D300's card: whether it is done and by which entry, the
 * proposal that waits for a person, or the form that prepares one. The one place it is started.
 */
export function VatSettlement({
  period,
  end,
  returnEvidenceId,
}: {
  period: string;
  /** The period's last day. */
  end: string;
  /** The XML of the period's prepared D300, offered as the supporting document. */
  returnEvidenceId: string | null;
}) {
  const { can } = useWorkspace();
  const readable = can('proposals.list') && can('ledger.entry');
  const mayPropose = can('vat.settle.propose') && can('proposals.preview');
  const { read, error, loading } = useSettlement(period, readable, mayPropose);
  const [open, setOpen] = useState(false);
  const area = useFormFocus(open);
  const heading = useRef<HTMLHeadingElement>(null);
  const made = useRef(false);
  // The proposal just prepared takes the form's place: the focus goes to its heading.
  useEffect(() => {
    if (!made.current || loading) return;
    made.current = false;
    heading.current?.focus();
  }, [loading]);
  if (!readable) return null;
  const name = formatPeriod(period);
  const more = !!read?.standing.length && read.left === true;
  const offered = !!read && mayPropose && !read.open.length && (!read.standing.length || more);
  return (
    <section
      ref={area}
      className="acc-return-life"
      aria-label={`Regularizare TVA · ${name}`}
      aria-busy={loading}
    >
      <h4 ref={heading} tabIndex={-1} className="acc-opened-heading">
        Regularizare TVA
      </h4>
      {error ? (
        <p role="alert" className="acc-error">
          {error}
        </p>
      ) : null}
      {!read && !error ? (
        <p className="acc-hint" aria-busy="true">
          Se verifică regularizarea TVA…
        </p>
      ) : null}
      {read?.standing.map(({ proposal, entry }) => (
        <p key={proposal.id}>
          TVA pentru {name} este regularizată prin{' '}
          <EntryLink entry={entry}>
            înregistrarea {entry.number} din {formatDate(entry.date)}
          </EntryLink>
          .
        </p>
      ))}
      {more ? (
        <p>
          În această perioadă a rămas TVA neregularizată. Mai este necesară o regularizare, numai
          pentru aceasta.
        </p>
      ) : null}
      {read?.standing.length && !read.open.length && read.left === null ? (
        <p className="acc-hint">
          Nu s-a putut verifica dacă au rămas operațiuni cu TVA neregularizate.
        </p>
      ) : null}
      {read && !read.standing.length && !read.open.length ? (
        <p className="acc-hint">Nu există o regularizare a TVA pentru {name}.</p>
      ) : null}
      {read?.open.map((proposal) => (
        <ProposalCard
          key={`${proposal.id}:${proposal.version}:${proposal.effectHash}`}
          proposal={proposal}
          available={!loading && !error}
          titled={false}
        />
      ))}
      {!offered ? null : open ? (
        <SettlementForm
          key={returnEvidenceId}
          period={period}
          end={end}
          round={read.round}
          previous={read.standing.at(-1)?.proposal.input ?? null}
          returnEvidenceId={returnEvidenceId}
          onCancel={() => setOpen(false)}
          onPrepared={() => {
            made.current = true;
            heading.current?.focus();
            setOpen(false);
          }}
        />
      ) : (
        <Button data-opener isDisabled={loading} onPress={() => setOpen(true)}>
          Regularizează TVA
        </Button>
      )}
    </section>
  );
}

function SettlementForm({
  period,
  end,
  round,
  previous,
  returnEvidenceId,
  onCancel,
  onPrepared,
}: {
  period: string;
  end: string;
  round: number;
  /** The input of the settlement before this one. */
  previous: Record<string, unknown> | null;
  returnEvidenceId: string | null;
  onCancel: () => void;
  onPrepared: () => void;
}) {
  const { can } = useWorkspace();
  const { parties, error } = useParties();
  const { items, error: itemsError } = useOpenItems();
  const document = useEvidenceChoice(returnEvidenceId);
  const { busy, refusals, clear, changed, prepare } = usePreparation('vat.settle');
  const [date, setDate] = useState<string | null>(() => settlementDay(end, todayInRomania()));
  const [chosen, setChosen] = useState<string | null>(null);
  const [offset, setOffset] = useState(false);
  const [adding, setAdding] = useState(false);
  const fields = useFieldProblems<'authorityId' | 'evidenceId'>();
  const institutions = (parties ?? []).filter(({ kind }) => kind === 'ro_public_institution');
  const before = typeof previous?.authorityId === 'string' ? previous.authorityId : null;
  const authorityId = chosen ?? before ?? taxAuthorityOf(institutions);
  // The choice is left out only once the books are known to hold no VAT to recover.
  const carried = items === null || items.some(({ account }) => account === '4424');
  const chooseAuthority = (id: string | null) => {
    setChosen(id);
    fields.changed('authorityId');
    changed('authorityId');
  };
  const submit = async () => {
    clear();
    const complete = fields.check({
      authorityId: !authorityId && 'Alegeți organul fiscal.',
      evidenceId: !document.chosen && 'Alegeți documentul justificativ.',
    });
    if (!complete) return;
    const prepared = await prepare(document, (evidenceId) => ({
      period,
      date,
      authorityId,
      evidenceId,
      round,
      ...(carried && offset ? { offsetCarried: true } : {}),
    }));
    if (prepared) onPrepared();
  };
  const resend = useCurrent(() => {
    if (busy) return;
    keepFocus(fields.form.current);
    void submit();
  });
  return (
    <>
      <form
        ref={fields.form}
        tabIndex={-1}
        className="acc-activity-form"
        aria-label="Regularizare TVA"
        onSubmit={(event: FormEvent) => {
          event.preventDefault();
          void submit();
        }}
      >
        <div className="acc-activity-fields">
          <DateField
            label="Data înregistrării"
            value={date}
            onChange={(day) => {
              setDate(day);
              changed('date');
            }}
            isRequired
          />
          <div>
            <Select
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
          <EvidenceField
            choice={document}
            label="Document justificativ"
            placeholder="Decontul sau situația TVA"
            problem={fields.of('evidenceId')}
            onChange={() => {
              fields.changed('evidenceId');
              changed('evidenceId');
            }}
          />
        </div>
        {carried ? (
          <label>
            <input
              type="checkbox"
              checked={offset}
              onChange={(event) => {
                setOffset(event.target.checked);
                changed('offsetCarried');
              }}
            />{' '}
            <span>Compensează TVA de recuperat din perioadele precedente (contul 4424)</span>
          </label>
        ) : null}
        {error || itemsError ? (
          <p role="alert" className="acc-error">
            {error || itemsError}
          </p>
        ) : null}
        <div className="acc-form-actions">
          <Button type="submit" variant="primary" isDisabled={busy}>
            Pregătește regularizarea
          </Button>
          <Button variant="quiet" onPress={onCancel}>
            Renunță
          </Button>
        </div>
      </form>
      <Refusals refusals={refusals} onAnswered={resend} />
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
