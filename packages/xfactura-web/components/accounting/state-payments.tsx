'use client';

import { useState, type FormEvent } from 'react';
import { useEvidenceChoice } from './evidence-field';

import { PartyDialog } from './journal-entry';
import { taxAuthorityOf, type Refusal } from './posting-model';
import { keepFocus, Refusals, useCurrent, useFieldProblems, usePreparation } from './preparation';
import { MissingFact } from './profile-card';
import { useParties } from './reference-data';
import {
  designatable,
  missingFact,
  overpaidHint,
  paymentInput,
  paymentTargets,
  refundInput,
  repayable,
  taxItemLabel,
  typedAmounts,
  withoutDueDate,
  type TaxItem,
  type TaxPosition,
  type Typed,
} from './tax-model';
import { Button, DateField, MoneyField, Select, TextField } from './ui';
import { useAccountingData } from './use-data';
import { useWorkspace } from './workspace';

/** What stops a payment to the state, with the company fact it waits for recorded beside it. */
export function StateRefusals({
  refusals,
  onAnswered,
}: {
  refusals: readonly Refusal[];
  onAnswered: () => void;
}) {
  const fact = missingFact(refusals);
  return (
    <>
      <Refusals refusals={refusals} onAnswered={onAnswered} />
      {fact ? <MissingFact {...fact} onRecorded={onAnswered} /> : null}
    </>
  );
}

const useTyped = () => {
  const [typed, setTyped] = useState<Typed>({});
  const set = (id: string) => (value: string | null) =>
    setTyped((current) => ({ ...current, [id]: value }));
  return [typed, set] as const;
};

/** An amount beside each obligation or claim named. */
export function TaxAmounts({
  legend,
  hint,
  items,
  amounts,
  onChange,
}: {
  legend: string;
  hint?: string;
  items: readonly TaxItem[];
  /** What was typed: a field shown again shows it, as it is what is sent. */
  amounts: Typed;
  onChange: (openItem: string) => (amount: string | null) => void;
}) {
  return (
    <fieldset className="acc-tax-choices">
      <legend>{legend}</legend>
      {hint ? <p className="acc-hint">{hint}</p> : null}
      <div className="acc-activity-fields">
        {items.map((item) => (
          <MoneyField
            key={item.openItem}
            label={taxItemLabel(item)}
            defaultValue={amounts[item.openItem] ?? undefined}
            onChange={onChange(item.openItem)}
          />
        ))}
      </div>
    </fieldset>
  );
}

/**
 * A bank movement as a payment to the state, or as money received from it: the authority, the
 * account it went to, what the payer named where the law allows it, and the due dates the books
 * do not tell. The engine distributes it; its proposal shows how.
 */
export function StatePayment({
  movement,
  name,
  onMade,
}: {
  movement: { id: string; amount: string };
  name: string;
  /** Receives the proposal made, or the one that already explains the movement. */
  onMade: (proposalId: string) => void;
}) {
  const { can } = useWorkspace();
  const received = !movement.amount.startsWith('-');
  const { parties, error } = useParties();
  const none = useEvidenceChoice();
  const { busy, refusals, clear, prepare } = usePreparation('tax.pay');
  const [chosen, setChosen] = useState<string | null>(null);
  const [to, setTo] = useState<string | null>(null);
  const [amounts, setAmount] = useTyped();
  const [neps, setNep] = useTyped();
  const [dueDates, setDueDate] = useTyped();
  const [adding, setAdding] = useState(false);
  const fields = useFieldProblems<'authorityId' | 'to'>();
  const institutions = (parties ?? []).filter(({ kind }) => kind === 'ro_public_institution');
  const authorityId = chosen ?? taxAuthorityOf(institutions);
  const position = useAccountingData<TaxPosition>(
    'taxaccount.position',
    { authorityId },
    !!authorityId && can('taxaccount.position'),
  );
  const items = position.data?.items ?? [];
  const claims = repayable(items);
  const overpaid = items.some((item) => item.claim && item.type === 'overpaid');
  const nameable = designatable(items, to);
  const undated = withoutDueDate(
    items,
    to,
    new Set(typedAmounts(nameable, amounts).map(({ openItem }) => openItem)),
  );
  const chooseAuthority = (id: string | null) => {
    setChosen(id);
    fields.changed('authorityId');
    clear();
  };
  const submit = async () => {
    clear();
    const complete = fields.check({
      authorityId: !authorityId && 'Alegeți organul fiscal.',
      to: !received && !to && 'Alegeți contul în care s-a plătit.',
    });
    if (!complete || !authorityId) return;
    const given = { movementId: movement.id, authorityId, items, amounts };
    await prepare(
      none,
      () =>
        received
          ? refundInput({ ...given, received: movement.amount })
          : paymentInput({ ...given, to: to!, neps, dueDates }),
      onMade,
    );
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
        aria-label={`${received ? 'Restituire sau rambursare de la buget' : 'Plată la buget'} ${name}`}
        onSubmit={(event: FormEvent) => {
          event.preventDefault();
          void submit();
        }}
      >
        <div className="acc-activity-fields">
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
          {received ? null : (
            <Select
              label="Contul în care s-a plătit"
              options={paymentTargets(items)}
              value={to}
              onChange={(id) => {
                setTo(id);
                fields.changed('to');
                clear();
              }}
              {...fields.of('to')}
            />
          )}
        </div>
        {received && claims.length ? (
          <TaxAmounts
            legend="Sume restituite"
            hint="Se completează când suma primită nu este egală cu o singură creanță, din decizia de restituire sau de rambursare."
            items={claims}
            amounts={amounts}
            onChange={setAmount}
          />
        ) : null}
        {received && overpaid ? <p className="acc-hint">{overpaidHint}</p> : null}
        {nameable.length ? (
          <fieldset className="acc-tax-choices">
            <legend>Obligații indicate de plătitor (opțional)</legend>
            <p className="acc-hint">
              Numai cele alese la plată prin numărul de evidență; restul sumei se distribuie în
              ordinea legală.
            </p>
            {nameable.map((item) => (
              <div key={item.openItem} className="acc-activity-fields">
                <MoneyField
                  label={taxItemLabel(item)}
                  defaultValue={amounts[item.openItem] ?? undefined}
                  onChange={setAmount(item.openItem)}
                />
                <TextField
                  label={`Număr de evidență a plății · ${taxItemLabel(item)}`}
                  inputMode="numeric"
                  value={neps[item.openItem] ?? ''}
                  onChange={setNep(item.openItem)}
                  validate={(value) =>
                    !value || /^\d{23}$/.test(value.replace(/\s+/g, ''))
                      ? null
                      : 'Numărul de evidență a plății are 23 de cifre.'
                  }
                />
              </div>
            ))}
          </fieldset>
        ) : null}
        {!received && undated.length ? (
          <fieldset className="acc-tax-choices">
            <legend>Scadențe care nu reies din registre</legend>
            <p className="acc-hint">
              Din declarația sau decizia care a stabilit obligația: scadența decide ordinea
              stingerii.
            </p>
            <div className="acc-activity-fields">
              {undated.map((item) => (
                <DateField
                  key={item.openItem}
                  label={taxItemLabel(item)}
                  value={dueDates[item.openItem] ?? null}
                  onChange={setDueDate(item.openItem)}
                  isRequired
                />
              ))}
            </div>
          </fieldset>
        ) : null}
        {error || position.error ? (
          <p role="alert" className="acc-error">
            {error || position.error}
          </p>
        ) : null}
        <div className="acc-form-actions">
          <Button
            type="submit"
            variant="primary"
            // The authority is preselected and its claims offered once both are read.
            isDisabled={
              busy || (!parties && !error) || (!!authorityId && !position.data && !position.error)
            }
          >
            {received ? 'Pregătește înregistrarea' : 'Pregătește distribuirea'}
          </Button>
        </div>
      </form>
      <StateRefusals refusals={refusals} onAnswered={resend} />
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
