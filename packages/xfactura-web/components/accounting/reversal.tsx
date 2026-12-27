'use client';

import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { ProposalRead } from './effect-view';
import { EvidenceField, useEvidenceChoice } from './evidence-field';
import { formatDate, todayInRomania } from './format';
import { isOpen, reversalSubject, type BookedEntry, type LinkedEntry } from './posting-model';
import { keepFocus, Refusals, useCurrent, useFieldProblems, usePreparation } from './preparation';
import { useFormFocus } from './presentation';
import { EntryLink } from './register-common';
import { ProposalCard } from './review';
import { Button, DateField, Select, TextField } from './ui';
import { useAccountingData } from './use-data';
import { useWorkspace } from './workspace';

/** The engine's two methods, and its default: the company's recorded accounting policy. */
const methods = [
  { id: 'policy', label: 'Conform politicii contabile' },
  { id: 'red', label: 'Stornare în roșu' },
  { id: 'black', label: 'Stornare în negru' },
] as const;

const LinkTo = ({ entry }: { entry: LinkedEntry }) => (
  <EntryLink entry={{ id: entry.entryId, date: entry.date }}>
    înregistrarea {entry.number} din {formatDate(entry.date)}
  </EntryLink>
);

/**
 * „Stornare” on a posted entry's sheet: the entry it reverses or the one that reversed it, the
 * reversal that waits for a person, or the form that prepares one.
 */
export function EntryReversal({
  entryId,
  date = null,
}: {
  entryId: string;
  /** The storno's date, where what asks for it says one; today otherwise. */
  date?: string | null;
}) {
  const { can } = useWorkspace();
  const mayPropose = can('ledger.reverse.propose') && can('proposals.preview');
  const booked = useAccountingData<BookedEntry>('ledger.entry', { entryId }, can('ledger.entry'));
  const proposals = useAccountingData<ProposalRead[]>(
    'proposals.list',
    { subject: reversalSubject(entryId), withInput: true, limit: 200 },
    can('proposals.list'),
    true,
  );
  const [open, setOpen] = useState(false);
  const area = useFormFocus(open);
  const heading = useRef<HTMLHeadingElement>(null);
  const made = useRef(false);
  const loading = booked.loading || proposals.loading;
  // The proposal just prepared takes the form's place: the focus goes to its heading.
  useEffect(() => {
    if (!made.current || loading) return;
    made.current = false;
    heading.current?.focus();
  }, [loading]);
  if (!can('ledger.entry')) return null;
  const entry = booked.data;
  const linked = !!entry && (!!entry.reverses || entry.reversedBy.length > 0);
  const waiting = linked ? [] : (proposals.data ?? []).filter(isOpen);
  const error = booked.error || proposals.error;
  const offered =
    !!entry &&
    !linked &&
    !waiting.length &&
    mayPropose &&
    (!!proposals.data || !can('proposals.list'));
  if (!error && !linked && !waiting.length && !offered) return null;
  return (
    <section ref={area} aria-label="Stornare" aria-busy={loading}>
      <h3 ref={heading} tabIndex={-1} className="acc-opened-heading">
        Stornare
      </h3>
      {error ? (
        <p role="alert" className="acc-error">
          {error}
        </p>
      ) : null}
      {entry?.reverses ? (
        <p>
          Aceasta este o stornare: anulează <LinkTo entry={entry.reverses} />.
        </p>
      ) : null}
      {entry?.reversedBy.map((storno) => (
        <p key={storno.entryId}>
          Înregistrarea a fost stornată prin <LinkTo entry={storno} />.
        </p>
      ))}
      {waiting.map((proposal) => (
        <ProposalCard
          key={`${proposal.id}:${proposal.version}:${proposal.effectHash}`}
          proposal={proposal}
          available={!loading && !error}
          titled={false}
        />
      ))}
      {!offered ? null : open ? (
        <ReversalForm
          entryId={entryId}
          day={date}
          onCancel={() => setOpen(false)}
          onPrepared={() => {
            made.current = true;
            heading.current?.focus();
            setOpen(false);
          }}
        />
      ) : (
        <Button data-opener isDisabled={loading} onPress={() => setOpen(true)}>
          Stornează înregistrarea
        </Button>
      )}
    </section>
  );
}

function ReversalForm({
  entryId,
  day,
  onCancel,
  onPrepared,
}: {
  entryId: string;
  day: string | null;
  onCancel: () => void;
  onPrepared: () => void;
}) {
  const document = useEvidenceChoice();
  const { busy, refusals, clear, changed, prepare } = usePreparation('ledger.reverse');
  const [date, setDate] = useState<string | null>(() => day ?? todayInRomania());
  const [method, setMethod] = useState<string>('policy');
  const [reason, setReason] = useState('');
  const fields = useFieldProblems<'reason' | 'evidenceId'>();
  const submit = async () => {
    clear();
    const complete = fields.check({
      reason: reason.trim().length < 10 && 'Scrieți motivul stornării, în cel puțin 10 caractere.',
      evidenceId: !document.chosen && 'Alegeți documentul justificativ.',
    });
    if (!complete) return;
    const prepared = await prepare(document, (evidenceId) => ({
      entryId,
      date,
      reason: reason.trim(),
      evidenceId,
      ...(method === 'policy' ? {} : { method }),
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
        aria-label="Stornare"
        onSubmit={(event: FormEvent) => {
          event.preventDefault();
          void submit();
        }}
      >
        <p className="acc-hint">
          Înregistrarea se stornează integral. În roșu: aceeași formulă contabilă, cu sumele cu
          minus. În negru: formula contabilă inversă.
        </p>
        <div className="acc-activity-fields">
          <DateField
            label="Data stornării"
            value={date}
            onChange={(day) => {
              setDate(day);
              changed('date');
            }}
            isRequired
          />
          <Select
            label="Metoda de stornare"
            options={methods}
            value={method}
            onChange={(chosen) => {
              if (chosen) setMethod(chosen);
              changed('method');
            }}
          />
          <TextField
            label="Motivul stornării"
            className="acc-activity-wide"
            value={reason}
            onChange={(text) => {
              setReason(text);
              fields.changed('reason');
            }}
            {...fields.of('reason')}
            maxLength={1000}
          />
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
        <div className="acc-form-actions">
          <Button type="submit" variant="primary" isDisabled={busy}>
            Pregătește stornarea
          </Button>
          <Button variant="quiet" onPress={onCancel}>
            Renunță
          </Button>
        </div>
      </form>
      <Refusals refusals={refusals} onAnswered={resend} />
    </>
  );
}
