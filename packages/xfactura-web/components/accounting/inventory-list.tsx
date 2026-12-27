'use client';

import { useState, type FormEvent } from 'react';
import { EvidenceField, useEvidenceChoice } from './evidence-field';
import { formatDate } from './format';
import { isIndividual } from './pfa-model';
import { useFieldProblems } from './preparation';
import { useFormFocus } from './presentation';
import { Button, DateField, MoneyField, Select, TextField } from './ui';
import { useAccountingData } from './use-data';
import { useWorkspace, type Year } from './workspace';
import {
  inventoryBody,
  inventoryRows,
  type AssetRow,
  type InventoryBody,
  type InventoryRead,
  type MoneyRow,
} from './year-close-model';

type Kept = { id: string; body: InventoryBody; redacted?: true };
type Treasury = { ledgerAccount: string; currency: string; name: string };

/**
 * The year's signed inventory list, written down from the document: the form opens on what the
 * books hold and no list covers, or on the one list already recorded, which is corrected.
 */
export function InventoryList({ year, correcting = false }: { year: Year; correcting?: boolean }) {
  const { can } = useWorkspace();
  const [open, setOpen] = useState(false);
  const area = useFormFocus(open);
  const compared = useAccountingData<InventoryRead>(
    'inventory.compare',
    { date: year.to },
    can('inventory.compare'),
  );
  const lists = compared.data?.lists ?? [];
  const known = lists.length === 1 ? lists[0]! : null;
  const kept = useAccountingData<Kept>('documents.get', { id: known }, open && !!known);
  // A gap that names neither an asset nor an account is about stock, which has no rows here.
  const stock = compared.data?.gaps.some((gap) => !gap.asset && !gap.account);
  const operation = known ? 'documents.supersede' : 'documents.record';
  if (!compared.data)
    return compared.error ? (
      <p role="alert" className="acc-error">
        {compared.error}
      </p>
    ) : null;
  if (!can(operation) || (correcting && !lists.length)) return null;
  // Several lists cover the year together: which of them is wrong is not this form's to say.
  if (lists.length > 1)
    return (
      <p className="acc-hint">
        La {formatDate(year.to)} sunt înregistrate {lists.length} liste de inventariere. Când sunt
        mai multe, completarea și corectarea lor nu au încă un formular în această interfață și se
        fac printr-un agent.
      </p>
    );
  return (
    <section ref={area} aria-label="Lista de inventariere">
      {!open ? (
        <Button size="small" data-opener onPress={() => setOpen(true)}>
          {known ? 'Corectează lista de inventariere' : 'Înregistrează lista de inventariere'}
        </Button>
      ) : kept.error || kept.data?.redacted ? (
        <p role="alert" className="acc-error">
          {kept.error || 'Lista de inventariere nu poate fi citită în întregime.'}
        </p>
      ) : known && !kept.data ? (
        <p className="acc-hint" aria-busy="true">
          Se încarcă lista…
        </p>
      ) : (
        <ListForm
          year={year}
          inventory={compared.data}
          previous={kept.data}
          onDone={() => setOpen(false)}
        />
      )}
      {stock ? (
        <p className="acc-hint">
          Stocurile din listă nu au încă un formular în această interfață și se înregistrează
          printr-un agent.
        </p>
      ) : null}
    </section>
  );
}

const findings = [
  { id: 'yes', label: 'Găsit' },
  { id: 'no', label: 'Lipsă' },
];

function ListForm({
  year,
  inventory,
  previous,
  onDone,
}: {
  year: Year;
  inventory: InventoryRead;
  previous: Kept | null;
  onDone: () => void;
}) {
  const { can, company, form, invoke, act } = useWorkspace();
  const document = useEvidenceChoice();
  const treasury = useAccountingData<Treasury[]>(
    'treasury.accounts',
    {},
    can('treasury.accounts'),
    true,
  );
  // The rows as they stood when the form opened: a refresh does not take back what was typed.
  const [rows, setRows] = useState(() => inventoryRows(inventory.gaps, previous?.body ?? null));
  const before = previous?.body.commission;
  const [decision, setDecision] = useState(before?.decision ?? '');
  const [decisionDate, setDecisionDate] = useState<string | null>(before?.decisionDate ?? null);
  const [members, setMembers] = useState(before?.members.join(', ') ?? '');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const fields = useFieldProblems<'evidenceId'>();
  const single = isIndividual(form);
  const setAsset = (index: number, change: Partial<AssetRow>) =>
    setRows((now) => ({
      ...now,
      assets: now.assets.map((row, at) => (at === index ? { ...row, ...change } : row)),
    }));
  const accountName = ({ account, currency }: MoneyRow) => {
    const names = (treasury.data ?? []).filter(
      (known) => known.ledgerAccount === account && known.currency === currency,
    );
    return `${names.length === 1 ? names[0]!.name : `Cont ${account}`}, sold la ${formatDate(year.to)}`;
  };
  const submit = async () => {
    setProblem('');
    // A correction of the same document keeps it; a list recorded now cites its own.
    if (
      !fields.check({
        evidenceId: !previous && !document.chosen && 'Alegeți lista semnată.',
      })
    )
      return;
    setBusy(true);
    const done = await act(
      async () => {
        const evidenceId = await document.resolve();
        const body = inventoryBody(
          rows,
          {
            decision: decision.trim(),
            decisionDate: decisionDate ?? '',
            members: members
              .split(',')
              .map((name) => name.trim())
              .filter(Boolean),
          },
          company,
          year.to,
          previous?.body ?? null,
        );
        return previous
          ? invoke('documents.supersede', {
              documentId: previous.id,
              ...(evidenceId ? { evidenceId } : {}),
              body,
            })
          : invoke('documents.record', { evidenceId, kind: 'inventory.list', body });
      },
      previous
        ? 'Lista de inventariere a fost corectată.'
        : 'Lista de inventariere a fost înregistrată.',
      (reason) =>
        setProblem(reason instanceof Error ? reason.message : 'Lista nu a putut fi înregistrată.'),
    );
    setBusy(false);
    if (done) onDone();
  };
  const undecided = rows.assets.filter(({ found }) => found === null).length;
  const money = (section: 'cash' | 'bank') =>
    rows[section].map((row, index) => (
      <MoneyField
        key={`${row.account}/${row.currency}`}
        label={accountName(row)}
        currency={row.currency}
        value={row.amount}
        onChange={(amount) =>
          setRows((now) => ({
            ...now,
            [section]: now[section].map((one, at) => (at === index ? { ...one, amount } : one)),
          }))
        }
        isRequired
      />
    ));
  return (
    <form
      ref={fields.form}
      className="acc-activity-form acc-inventory-form"
      aria-label="Lista de inventariere"
      onSubmit={(event: FormEvent) => {
        event.preventDefault();
        void submit();
      }}
    >
      <div className="acc-activity-fields">
        <EvidenceField
          choice={document}
          label="Lista semnată"
          placeholder={previous ? 'Documentul deja înregistrat' : 'Alegeți documentul'}
          problem={fields.of('evidenceId')}
          onChange={() => fields.changed('evidenceId')}
        />
        <TextField
          label="Decizia de inventariere, număr"
          value={decision}
          onChange={setDecision}
          maxLength={100}
          isRequired
        />
        <DateField
          label="Decizia de inventariere, data"
          value={decisionDate}
          onChange={setDecisionDate}
          isRequired
        />
        <TextField
          label="Cine a făcut inventarierea"
          description="Numele, separate prin virgulă"
          className="acc-activity-wide"
          value={members}
          onChange={setMembers}
          isRequired
        />
      </div>
      {rows.assets.length ? (
        <fieldset className="acc-inventory-rows">
          <legend>Mijloace fixe</legend>
          {undecided > 1 ? (
            <Button
              size="small"
              variant="quiet"
              onPress={() =>
                setRows((now) => ({
                  ...now,
                  assets: now.assets.map((row) => ({ ...row, found: row.found ?? true })),
                }))
              }
            >
              Marchează restul ca găsite
            </Button>
          ) : null}
          <div className="acc-activity-fields">
            {rows.assets.map((asset, index) => (
              <div key={asset.number} className="acc-inventory-asset">
                <Select
                  label={`${asset.number} ${asset.name}`}
                  options={findings}
                  value={asset.found === null ? null : asset.found ? 'yes' : 'no'}
                  onChange={(id) => setAsset(index, { found: id === 'yes' })}
                  isRequired
                />
                {/* Single-entry books hold no allowance for a lower value. */}
                {asset.found && !single ? (
                  <MoneyField
                    label={`${asset.number}: valoarea de inventar, dacă este sub cea contabilă`}
                    value={asset.value}
                    onChange={(value) => setAsset(index, { value })}
                  />
                ) : null}
              </div>
            ))}
          </div>
        </fieldset>
      ) : null}
      {rows.cash.length ? (
        <fieldset className="acc-inventory-rows">
          <legend>Numerar în casierie</legend>
          <div className="acc-activity-fields">{money('cash')}</div>
        </fieldset>
      ) : null}
      {rows.bank.length ? (
        <fieldset className="acc-inventory-rows">
          <legend>Conturi la bancă, după extras</legend>
          <div className="acc-activity-fields">{money('bank')}</div>
        </fieldset>
      ) : null}
      {problem ? (
        <p role="alert" className="acc-error">
          {problem}
        </p>
      ) : null}
      <div className="acc-form-actions">
        <Button type="submit" variant="primary" isDisabled={busy}>
          {previous ? 'Corectează lista' : 'Înregistrează lista'}
        </Button>
        <Button variant="quiet" onPress={onDone}>
          Renunță
        </Button>
      </div>
    </form>
  );
}
