'use client';

import { useState, type FormEvent } from 'react';
import { FormFoot } from './activity';
import { EvidenceField, useEvidenceChoice } from './evidence-field';
import { useAccountingNavigation } from './navigation';
import { coefficientInput } from './pfa-model';
import { useFormFocus, useOpenedHeading } from './presentation';
import { accountOptions, useAccounts } from './reference-data';
import { failure, State } from './register-common';
import { useAccountingData } from './use-data';
import { formatAmount, formatDate, formatMoney } from './format';
import {
  Button,
  ComboBox,
  DateField,
  MoneyField,
  NumberField,
  Select,
  TextField,
  icons,
} from './ui';
import { useWorkspace } from './workspace';

type Asset = {
  id: string;
  number: string;
  name: string;
  catalogCode: string;
  account: string;
  value: string;
  depreciated: string;
  remaining: string;
  lifeMonths: number;
  fiscalLifeMonths: number;
  commissionedOn: string;
  disposedOn: string | null;
  fiscal: { method: string; value: string; lifeMonths: number } | null;
};

/** The engine's fiscal depreciation methods (`fiscalMethods`), as the Fiscal Code names them. */
const fiscalMethods: Record<string, string> = {
  linear: 'Liniară',
  degressive: 'Degresivă',
  accelerated: 'Accelerată',
  superaccelerated: 'Superaccelerată',
  full_safety: 'Deducere integrală la punerea în funcțiune (protecția muncii)',
  full_medical: 'Deducere integrală la punerea în funcțiune (cabinete medicale)',
  full_low_value: 'Deducere integrală la punerea în funcțiune (valoare mică)',
  none: 'Nu se amortizează fiscal',
};

/** The fixed-asset register as `assets.list` gives it; one asset opens below the table. */
export default function Assets() {
  const { can } = useWorkspace();
  const { params, filter } = useAccountingNavigation();
  const [adding, setAdding] = useState(false);
  const area = useFormFocus(adding);
  const read = useAccountingData<Asset[]>('assets.list', {}, true, true);
  const assetId = params.get('registerAsset') ?? '';
  const asset = read.data?.find((row) => row.id === assetId);
  const heading = useOpenedHeading(Boolean(asset));
  return (
    <section ref={area}>
      <div className="acc-activity-head">
        <h2>Mijloace fixe</h2>
        {can('assets.register') && !adding ? (
          <Button size="small" data-opener onPress={() => setAdding(true)}>
            {icons.plus}
            Mijloc fix nou
          </Button>
        ) : null}
      </div>
      {adding ? <AssetForm onDone={() => setAdding(false)} /> : null}
      <State
        loading={read.loading}
        error={read.error}
        empty={!!read.data && read.data.length === 0}
      >
        Nu există mijloace fixe înregistrate.
      </State>
      {read.data && read.data.length > 0 ? (
        <div className="acc-table-scroll">
          <table className="acc-register-table">
            <caption>Valori contabile în RON, la zi</caption>
            <thead>
              <tr>
                <th scope="col">Număr de inventar</th>
                <th scope="col" className="acc-text">
                  Denumire
                </th>
                <th scope="col" className="acc-text">
                  Cont
                </th>
                <th scope="col">Valoare</th>
                <th scope="col">Amortizare</th>
                <th scope="col">Valoare rămasă</th>
                <th scope="col" className="acc-text">
                  Punere în funcțiune
                </th>
                <th scope="col" className="acc-text">
                  Detalii
                </th>
              </tr>
            </thead>
            <tbody>
              {read.data.map((row) => (
                <tr key={row.id}>
                  <td className="acc-text" data-label="Număr de inventar">
                    {row.number}
                  </td>
                  <td className="acc-text" data-label="Denumire">
                    {row.name}
                  </td>
                  <td className="acc-text" data-label="Cont">
                    {row.account}
                  </td>
                  <td data-label="Valoare">{formatAmount(row.value)}</td>
                  <td data-label="Amortizare">{formatAmount(row.depreciated)}</td>
                  <td data-label="Valoare rămasă">{formatAmount(row.remaining)}</td>
                  <td className="acc-text" data-label="Punere în funcțiune">
                    {row.commissionedOn}
                  </td>
                  <td className="acc-text" data-label="Detalii">
                    <button
                      className="acc-secondary"
                      aria-label={`Deschide mijlocul fix ${row.number} ${row.name}`}
                      onClick={() => filter({ registerAsset: row.id })}
                    >
                      Deschide
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
      {assetId && read.data && !asset ? (
        <p className="acc-empty">Mijlocul fix ales nu mai apare în registru.</p>
      ) : null}
      {asset ? (
        <section>
          <h3 ref={heading} tabIndex={-1} className="acc-opened-heading">
            {asset.number} {asset.name}
          </h3>
          <dl className="acc-work-details">
            <div>
              <dt>Cod de clasificare</dt>
              <dd>{asset.catalogCode}</dd>
            </div>
            <div>
              <dt>Cont</dt>
              <dd>{asset.account}</dd>
            </div>
            <div>
              <dt>Valoare</dt>
              <dd>{formatMoney(asset.value)}</dd>
            </div>
            <div>
              <dt>Amortizare înregistrată</dt>
              <dd>{formatMoney(asset.depreciated)}</dd>
            </div>
            <div>
              <dt>Valoare rămasă</dt>
              <dd>{formatMoney(asset.remaining)}</dd>
            </div>
            <div>
              <dt>Durată contabilă</dt>
              <dd>{asset.lifeMonths} luni</dd>
            </div>
            <div>
              <dt>Durată normală de funcționare</dt>
              <dd>{asset.fiscalLifeMonths} luni</dd>
            </div>
            <div>
              <dt>Punere în funcțiune</dt>
              <dd>{asset.commissionedOn}</dd>
            </div>
            <div>
              <dt>Scoatere din funcțiune</dt>
              <dd>{asset.disposedOn ?? 'În funcțiune'}</dd>
            </div>
            {asset.fiscal ? (
              <>
                <div>
                  <dt>Metodă de amortizare fiscală</dt>
                  <dd>{fiscalMethods[asset.fiscal.method] ?? asset.fiscal.method}</dd>
                </div>
                <div>
                  <dt>Valoare fiscală</dt>
                  <dd>{formatMoney(asset.fiscal.value)}</dd>
                </div>
                <div>
                  <dt>Durată fiscală înregistrată</dt>
                  <dd>{asset.fiscal.lifeMonths} luni</dd>
                </div>
              </>
            ) : (
              <div>
                <dt>Amortizare fiscală</dt>
                <dd>Baza fiscală a acestui mijloc fix nu este înregistrată.</dd>
              </div>
            )}
          </dl>
          {!asset.fiscal && can('assets.recordFiscal') ? <FiscalForm asset={asset} /> : null}
          <button className="acc-secondary" onClick={() => filter({ registerAsset: null })}>
            Închide mijlocul fix
          </button>
        </section>
      ) : null}
    </section>
  );
}

type Purchase = { id: string; number: string | null; date: string; party?: { name: string } };

/** A fixed asset's card: what it is, its accounts and its lives, with its commissioning record. */
function AssetForm({ onDone }: { onDone: () => void }) {
  const { can, invoke, act } = useWorkspace();
  const { accounts } = useAccounts();
  // Every page of them: the field searches the whole list.
  const invoices = useAccountingData<Purchase[]>(
    'documents.list',
    { kinds: ['invoice.received'], limit: 200 },
    can('documents.list'),
    true,
  );
  const record = useEvidenceChoice();
  const [account, setAccount] = useState<string | null>(null);
  const [depreciation, setDepreciation] = useState<string | null>(null);
  const [invoice, setInvoice] = useState<string | null>(null);
  const [problem, setProblem] = useState('');
  const [busy, setBusy] = useState(false);
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const field = (name: string) => String(data.get(name) ?? '').trim();
    if (!account || !depreciation) return setProblem('Alege conturile mijlocului fix.');
    if (!record.chosen) return setProblem('Alege procesul-verbal de punere în funcțiune.');
    setProblem('');
    setBusy(true);
    const saved = await act(
      async () =>
        invoke('assets.register', {
          number: field('number'),
          name: field('name'),
          catalogCode: field('catalogCode'),
          account,
          depreciationAccount: depreciation,
          value: field('value'),
          lifeMonths: Number(field('lifeMonths')),
          fiscalLifeMonths: Number(field('fiscalLifeMonths')),
          commissionedOn: field('commissionedOn'),
          ...(invoice ? { documentId: invoice } : {}),
          evidenceId: await record.resolve(),
        }),
      'Mijlocul fix a fost înregistrat.',
      (reason) => setProblem(failure(reason, 'Mijlocul fix nu a putut fi înregistrat.')),
    );
    setBusy(false);
    if (saved) onDone();
  };
  return (
    <form className="acc-activity-form" aria-label="Mijloc fix nou" onSubmit={submit}>
      <div className="acc-activity-fields">
        <TextField label="Număr de inventar" name="number" maxLength={40} isRequired />
        <TextField label="Denumire" name="name" maxLength={200} isRequired />
        <TextField
          label="Cod de clasificare"
          name="catalogCode"
          placeholder="2.2.9"
          isRequired
          validate={(value) =>
            /^\d+(\.\d+){1,4}$/.test(value.trim()) ? null : 'Scrie codul din catalog: 2.2.9.'
          }
        />
        <MoneyField label="Valoare de intrare" name="value" isRequired />
        <ComboBox
          label="Cont"
          options={accountOptions(accounts, (candidate) => /^2[01]/.test(candidate.code))}
          value={account}
          onChange={setAccount}
          placeholder="Cod sau denumire"
          emptyMessage="Niciun cont"
        />
        <ComboBox
          label="Cont de amortizare"
          options={accountOptions(accounts, (candidate) => /^28/.test(candidate.code))}
          value={depreciation}
          onChange={setDepreciation}
          placeholder="Cod sau denumire"
          emptyMessage="Niciun cont"
        />
        <NumberField
          label="Durată contabilă (luni)"
          name="lifeMonths"
          minValue={1}
          maxValue={1200}
          isRequired
        />
        <NumberField
          label="Durată fiscală (luni)"
          name="fiscalLifeMonths"
          minValue={1}
          maxValue={1200}
          isRequired
        />
        <DateField label="Punere în funcțiune" name="commissionedOn" isRequired />
        <ComboBox
          label="Factura de achiziție (opțional)"
          options={(invoices.data ?? []).map((item) => ({
            id: item.id,
            code: item.number ?? undefined,
            name: [item.party?.name, formatDate(item.date)].filter(Boolean).join(' · '),
          }))}
          value={invoice}
          onChange={setInvoice}
          placeholder={
            invoices.loading && !invoices.data ? 'Se încarcă facturile…' : 'Număr sau furnizor'
          }
          description={invoices.error || undefined}
          emptyMessage={invoices.data?.length ? 'Nicio factură găsită' : 'Nicio factură primită'}
        />
        <EvidenceField
          choice={record}
          label="Proces-verbal de punere în funcțiune"
          placeholder="Alege documentul"
        />
      </div>
      <FormFoot problem={problem} busy={busy} label="Salvează mijlocul fix" onCancel={onDone} />
    </form>
  );
}

/** The fiscal basis the asset's tax depreciation is computed on. */
function FiscalForm({ asset }: { asset: Asset }) {
  const { invoke, act } = useWorkspace();
  const document = useEvidenceChoice();
  const [method, setMethod] = useState<string | null>(null);
  const [m1, setM1] = useState<string | null>(null);
  const [isNew, setNew] = useState('true');
  const [problem, setProblem] = useState('');
  const [busy, setBusy] = useState(false);
  const fast = method === 'accelerated' || method === 'superaccelerated';
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    if (!method) return setProblem('Alege metoda de amortizare.');
    if (!m1) return setProblem('Indică dacă este autoturism.');
    const firstYear = coefficientInput(String(data.get('firstYearPercent') ?? ''));
    if (fast && firstYear === null)
      return setProblem('Scrie deducerea din primul an ca 50 sau 12,5.');
    if (!document.chosen) return setProblem('Alege documentul.');
    setProblem('');
    setBusy(true);
    await act(
      async () =>
        invoke('assets.recordFiscal', {
          assetId: asset.id,
          method,
          value: String(data.get('value') ?? ''),
          m1: m1 === 'true',
          ...(fast ? { firstYearPercent: firstYear } : {}),
          ...(method === 'superaccelerated' ? { newAsset: isNew === 'true' } : {}),
          evidenceId: await document.resolve(),
        }),
      'Baza fiscală a fost înregistrată.',
      (reason) => setProblem(failure(reason, 'Baza fiscală nu a putut fi înregistrată.')),
    );
    setBusy(false);
  };
  const yesNo = [
    { id: 'true', label: 'Da' },
    { id: 'false', label: 'Nu' },
  ];
  return (
    <form className="acc-activity-form" aria-label="Baza fiscală" onSubmit={submit}>
      <div className="acc-activity-fields">
        <Select
          label="Metodă de amortizare fiscală"
          options={Object.entries(fiscalMethods).map(([id, label]) => ({ id, label }))}
          value={method}
          onChange={setMethod}
        />
        <MoneyField label="Valoare fiscală" name="value" defaultValue={asset.value} isRequired />
        <Select label="Este autoturism" options={yesNo} value={m1} onChange={setM1} />
        {fast ? (
          <TextField
            label="Deducere în primul an (%)"
            name="firstYearPercent"
            inputMode="decimal"
            isRequired
          />
        ) : null}
        {method === 'superaccelerated' ? (
          <Select
            label="Mijloc fix nou"
            options={yesNo}
            value={isNew}
            onChange={(id) => id && setNew(id)}
          />
        ) : null}
        <EvidenceField choice={document} placeholder="Alege documentul" />
      </div>
      <FormFoot problem={problem} busy={busy} label="Salvează baza fiscală" />
    </form>
  );
}
