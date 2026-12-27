'use client';

import { useSyncExternalStore, useState, type FormEvent } from 'react';
import { normCriteria } from 'xfactura-core/ro/declarations/d212';
import { EvidenceField, useEvidenceChoice } from './evidence-field';
import { formatDate, formatMoney } from './format';
import {
  adjustmentLabels,
  coefficientInput,
  coefficientProblem,
  declaredLabels,
  itemKindLabels,
  itemKinds,
  percentInput,
  rateInput,
  typedItems,
  withItem,
  type AdjustmentKind,
  type DeclaredKind,
  type IncomeSource,
  type RegisterItem,
  type RegisterItemKind,
} from './pfa-model';
import { accountOptions, useAccounts } from './reference-data';
import {
  Button,
  Chip,
  ComboBox,
  DateField,
  Dialog,
  IconButton,
  MoneyField,
  NumberField,
  Select,
  TextField,
  icons,
} from './ui';
import { failure } from './register-common';
import { useWorkspace } from './workspace';

/** What this person typed for the company's year (`typedItems`). */
export function useRegisterItems(year: number) {
  const { company, personId } = useWorkspace();
  const key = typedItems.key(personId, company.id, year);
  const read = () => typedItems.read(key);
  const items = useSyncExternalStore(typedItems.subscribe, read, read);
  return {
    items,
    add: (item: RegisterItem) => typedItems.write(key, withItem(read(), item)),
    remove: (id: string) =>
      typedItems.write(
        key,
        read().filter((item) => item.id !== id),
      ),
  };
}

const nameOf = (sources: readonly IncomeSource[], id: string) =>
  sources.find((source) => source.sourceId === id)?.versions.at(-1)?.name ?? 'Activitate';
const percentText = (value: string) => `${value.replace('.', ',')}%`;

/** An item in one line: what it is about, then its figure. */
function describe(item: RegisterItem, sources: readonly IncomeSource[]) {
  switch (item.kind) {
    case 'norm':
      return {
        about: [
          nameOf(sources, item.sourceId),
          item.increasePercent ? `majorare ${percentText(item.increasePercent)}` : null,
          item.reductionPercent ? `reducere ${percentText(item.reductionPercent)}` : null,
          item.setOn ? `din ${formatDate(item.setOn)}` : null,
        ],
        figure: formatMoney(item.norm),
      };
    case 'loss':
      return {
        about: [nameOf(sources, item.sourceId), String(item.year)],
        figure: formatMoney(item.amount),
      };
    case 'adjustment':
      return {
        about: [
          adjustmentLabels[item.adjustment],
          item.description,
          sources.length > 1 ? nameOf(sources, item.sourceId) : null,
        ],
        figure: formatMoney(item.amount),
      };
    case 'account':
      return { about: [`Contul ${item.match}`, nameOf(sources, item.sourceId)], figure: '' };
    case 'shared':
      return {
        about: [
          `Contul ${item.match}`,
          item.shares
            ? item.shares
                .map((share) => `${nameOf(sources, share.sourceId)} ${percentText(share.percent)}`)
                .join(', ')
            : 'după venitul brut',
        ],
        figure: '',
      };
    case 'declared':
      return {
        about: [declaredLabels[item.income], item.description],
        figure: formatMoney(item.amount),
      };
    case 'rate':
    case 'previousRate':
      return { about: [], figure: `${item.rate.replace('.', ',')} lei pentru 1 euro` };
    case 'previousGross':
      return { about: [nameOf(sources, item.sourceId)], figure: formatMoney(item.amount) };
    default:
      return { about: [], figure: formatMoney(item.amount) };
  }
}

/** What an item is and what it is about, as its line and its messages name it. */
export const itemLine = (item: RegisterItem, sources: readonly IncomeSource[]) =>
  [itemKindLabels[item.kind], ...describe(item, sources).about.filter(Boolean)].join(' · ');

/** The facts typed for the year, and the form that adds one. */
export function RegisterItems({
  year,
  sources,
  norm,
  open,
  onOpen,
  refused = [],
}: {
  year: number;
  sources: readonly IncomeSource[];
  /** An activity of the year is on a norm. */
  norm: boolean;
  /** The kind whose form is open. */
  open: RegisterItemKind | null;
  onOpen: (kind: RegisterItemKind | null) => void;
  /** The items the engine did not take. */
  refused?: readonly RegisterItem[];
}) {
  const { form } = useWorkspace();
  const { items, remove } = useRegisterItems(year);
  const kinds = itemKinds(form ?? 'pfa', sources.length, norm);
  return (
    <section className="acc-register-items" aria-labelledby="register-items-heading">
      <div className="acc-activity-head">
        <h3 id="register-items-heading">Din afara registrelor</h3>
        <Button size="small" onPress={() => onOpen(kinds[0]!)} isDisabled={!sources.length}>
          {icons.plus}
          Adaugă
        </Button>
      </div>
      <p className="acc-hint">{lasts}</p>
      {items.length ? (
        <ul className="acc-register-item-list">
          {items.map((item) => {
            const { figure } = describe(item, sources);
            const line = itemLine(item, sources);
            return (
              <li key={item.id}>
                <span>
                  {line}
                  {refused.includes(item) ? (
                    <>
                      {' '}
                      <Chip tone="danger">Refuzat</Chip>
                    </>
                  ) : null}
                </span>
                <span className="acc-numeric">{figure}</span>
                <IconButton
                  label={`Scoate: ${line}`}
                  icon={icons.close}
                  size="small"
                  onPress={() => remove(item.id)}
                />
              </li>
            );
          })}
        </ul>
      ) : null}
      {open ? (
        <ItemDialog
          year={year}
          sources={sources}
          kinds={kinds.includes(open) ? kinds : [open, ...kinds]}
          kind={open}
          onKind={onOpen}
          onClose={() => onOpen(null)}
        />
      ) : null}
    </section>
  );
}

/** How long the items last: the engine keeps them only in a prepared return. */
const lasts = 'Se păstrează doar cât timp pagina este deschisă.';
const yesNo = [
  { id: 'true', label: 'Da' },
  { id: 'false', label: 'Nu' },
];
/** The criteria of a norm's coefficients, by the D212's own codes. */
const criteria = [
  { id: '', label: 'Fără criteriu' },
  ...normCriteria.map((code) => ({ id: code, label: `Criteriul ${code}` })),
];

function ItemDialog({
  year,
  sources,
  kinds,
  kind,
  onKind,
  onClose,
}: {
  year: number;
  sources: readonly IncomeSource[];
  kinds: readonly RegisterItemKind[];
  kind: RegisterItemKind;
  onKind: (kind: RegisterItemKind) => void;
  onClose: () => void;
}) {
  const { refresh } = useWorkspace();
  const { items, add } = useRegisterItems(year);
  const { accounts } = useAccounts();
  // One document holds the attribution of every account; one answer, the salaries and pension.
  const attribution = items.find((item) => item.kind === 'account')?.evidenceId ?? null;
  const status = items.find((item) => item.kind === 'declared' && item.salaries !== undefined);
  const stated = (value: boolean | undefined) => (value === undefined ? null : String(value));
  const document = useEvidenceChoice(kind === 'account' ? attribution : null);
  const [typedAmount, setTypedAmount] = useState<string | null>(null);
  const [sourceId, setSourceId] = useState<string | null>(
    sources.length === 1 ? sources[0]!.sourceId : null,
  );
  const [adjustment, setAdjustment] = useState<string | null>(null);
  const [income, setIncome] = useState<string | null>(null);
  const [account, setAccount] = useState<string | null>(null);
  const [split, setSplit] = useState('gross');
  const [settled, setSettled] = useState<string | null>(null);
  const [salaries, setSalaries] = useState<string | null>(
    status?.kind === 'declared' ? stated(status.salaries) : null,
  );
  const [pension, setPension] = useState<string | null>(
    status?.kind === 'declared' ? stated(status.pension) : null,
  );
  const [increase, setIncrease] = useState('');
  const [reduction, setReduction] = useState('');
  const [problem, setProblem] = useState('');
  const [busy, setBusy] = useState(false);
  const aboutSource = ['norm', 'loss', 'adjustment', 'account', 'previousGross'].includes(kind);
  const property = kind === 'declared' && income === 'intellectual_property';

  /** The item the form states; a string is what is missing. */
  const read = (data: FormData, evidenceId: string): RegisterItem | string => {
    const field = (name: string) => String(data.get(name) ?? '').trim();
    const id = crypto.randomUUID();
    const amount = field('amount');
    switch (kind) {
      case 'norm': {
        const percents: Record<string, string> = {};
        for (const [name, what, criterion, code] of [
          ['increasePercent', 'majorare', 'increaseCriterion', increase],
          ['reductionPercent', 'reducere', 'reductionCriterion', reduction],
        ] as const) {
          const wrong = coefficientProblem(what, field(name), code);
          if (wrong) return wrong;
          const value = coefficientInput(field(name));
          if (value === null) continue;
          percents[name] = value;
          percents[criterion] = code;
        }
        return {
          id,
          kind,
          sourceId: sourceId!,
          norm: amount,
          ...percents,
          ...(field('setOn') ? { setOn: field('setOn') } : {}),
          evidenceId,
        };
      }
      case 'loss':
        return {
          id,
          kind,
          sourceId: sourceId!,
          year: Number(field('lossYear')),
          amount,
          evidenceId,
        };
      case 'adjustment':
        if (!adjustment) return 'Alege felul ajustării.';
        if (field('description').length < 3) return 'Scrie o descriere de cel puțin 3 caractere.';
        return {
          id,
          kind,
          sourceId: sourceId!,
          adjustment: adjustment as AdjustmentKind,
          amount,
          description: field('description'),
          evidenceId,
        };
      case 'account':
        if (!account) return 'Alege contul.';
        return { id, kind, match: account, sourceId: sourceId!, evidenceId };
      case 'shared': {
        if (!account) return 'Alege contul.';
        if (split === 'gross') return { id, kind, match: account, shares: null, evidenceId };
        const shares = sources.map((source) => ({
          sourceId: source.sourceId,
          percent: percentInput(field(`share-${source.sourceId}`)) ?? '',
        }));
        if (shares.some((share) => !share.percent)) return 'Scrie cotele ca procente.';
        return { id, kind, match: account, shares, evidenceId };
      }
      case 'declared':
        if (!income) return 'Alege felul venitului.';
        if (field('description').length < 3) return 'Scrie o descriere de cel puțin 3 caractere.';
        if (!settled) return 'Indică dacă impozitul a fost reținut integral.';
        if (property && (!salaries || !pension)) return 'Indică dacă ai avut salarii sau pensie.';
        return {
          id,
          kind,
          income: income as DeclaredKind,
          amount,
          cassWithheld: field('cassWithheld') || '0',
          taxSettled: settled === 'true',
          description: field('description'),
          evidenceId,
          ...(property ? { salaries: salaries === 'true', pension: pension === 'true' } : {}),
        };
      case 'previousGross':
        return { id, kind, sourceId: sourceId!, amount, evidenceId };
      case 'other':
        return { id, kind, amount, evidenceId };
      case 'casIncome':
        return { id, kind, amount };
      case 'rate':
      case 'previousRate': {
        const rate = rateInput(field('rate'));
        return rate ? { id, kind, rate, evidenceId } : 'Scrie cursul ca 5,0914.';
      }
    }
  };
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    if (aboutSource && !sourceId) return setProblem('Alege activitatea.');
    if (kind !== 'casIncome' && !document.chosen) return setProblem('Alege documentul.');
    // What the form misses is said before its file is kept.
    const missing = read(data, '');
    if (typeof missing === 'string') return setProblem(missing);
    setProblem('');
    setBusy(true);
    try {
      const uploaded = !!document.file;
      const item = read(data, (await document.resolve()) ?? '');
      if (typeof item === 'string') return setProblem(item);
      add(item);
      if (uploaded) refresh();
      onClose();
    } catch (reason) {
      setProblem(failure(reason, 'Documentul nu a putut fi păstrat.'));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      title="Din afara registrelor"
      isOpen
      onOpenChange={(open) => !open && onClose()}
      isDismissable={false}
    >
      <form className="acc-stack" onSubmit={submit}>
        <Select
          label="Ce adaugi"
          options={kinds.map((id) => ({ id, label: itemKindLabels[id] }))}
          value={kind}
          onChange={(id) => {
            if (!id) return;
            if (id === 'account' && attribution && !document.chosen)
              document.chooseDocument(attribution);
            setProblem('');
            onKind(id as RegisterItemKind);
          }}
        />
        <p className="acc-hint">{lasts}</p>
        {aboutSource && sources.length > 1 ? (
          <Select
            label="Activitatea"
            options={sources.map((source) => ({
              id: source.sourceId,
              label: nameOf(sources, source.sourceId),
            }))}
            value={sourceId}
            onChange={setSourceId}
          />
        ) : null}
        {kind === 'adjustment' || kind === 'declared' ? (
          <Select
            label={kind === 'adjustment' ? 'Felul ajustării' : 'Felul venitului'}
            options={Object.entries(kind === 'adjustment' ? adjustmentLabels : declaredLabels).map(
              ([id, label]) => ({ id, label }),
            )}
            value={kind === 'adjustment' ? adjustment : income}
            onChange={kind === 'adjustment' ? setAdjustment : setIncome}
          />
        ) : null}
        {kind === 'account' || kind === 'shared' ? (
          <ComboBox
            label="Cont"
            options={accountOptions(accounts, (candidate) => /^[267]/.test(candidate.code))}
            value={account}
            onChange={setAccount}
            placeholder="Cod sau denumire"
            emptyMessage="Niciun cont"
          />
        ) : null}
        {kind === 'shared' ? (
          <>
            <Select
              label="Cum se împarte"
              options={[
                { id: 'gross', label: 'După venitul brut al fiecărei activități' },
                { id: 'fixed', label: 'În cote fixe' },
              ]}
              value={split}
              onChange={(id) => id && setSplit(id)}
            />
            {split === 'fixed'
              ? sources.map((source) => (
                  <TextField
                    key={source.sourceId}
                    label={`${nameOf(sources, source.sourceId)} (%)`}
                    name={`share-${source.sourceId}`}
                    inputMode="decimal"
                    isRequired
                  />
                ))
              : null}
          </>
        ) : null}
        {kind === 'loss' ? (
          <NumberField
            label="Anul pierderii"
            name="lossYear"
            minValue={2000}
            maxValue={year - 1}
            isRequired
          />
        ) : null}
        {kind === 'rate' || kind === 'previousRate' ? (
          <TextField
            label={`Curs mediu ${kind === 'rate' ? year : year - 1} (lei pentru 1 euro)`}
            name="rate"
            inputMode="decimal"
            isRequired
          />
        ) : kind !== 'account' && kind !== 'shared' ? (
          <MoneyField
            label={kind === 'norm' ? 'Norma anuală' : 'Sumă'}
            name="amount"
            defaultValue={typedAmount ?? undefined}
            onChange={setTypedAmount}
            isRequired
          />
        ) : null}
        {kind === 'norm' ? (
          <>
            <div className="acc-form-row">
              <TextField label="Majorare (%)" name="increasePercent" inputMode="decimal" />
              <Select
                label="Criteriul majorării"
                options={criteria}
                value={increase}
                onChange={(id) => setIncrease(id ?? '')}
              />
              <TextField label="Reducere (%)" name="reductionPercent" inputMode="decimal" />
              <Select
                label="Criteriul reducerii"
                options={criteria}
                value={reduction}
                onChange={(id) => setReduction(id ?? '')}
              />
            </div>
            <DateField label="Data deciziei DGRFP" name="setOn" />
          </>
        ) : null}
        {kind === 'declared' ? (
          <>
            <MoneyField label="CASS reținută" name="cassWithheld" />
            <Select
              label="Impozit reținut integral la sursă"
              options={yesNo}
              value={settled}
              onChange={setSettled}
            />
            {property ? (
              <div className="acc-form-row">
                <Select
                  label="Salarii în acest an"
                  options={yesNo}
                  value={salaries}
                  onChange={setSalaries}
                />
                <Select
                  label="Pensie în acest an"
                  options={yesNo}
                  value={pension}
                  onChange={setPension}
                />
              </div>
            ) : null}
          </>
        ) : null}
        {kind === 'adjustment' || kind === 'declared' ? (
          <TextField
            label="Descriere"
            name="description"
            minLength={3}
            maxLength={300}
            isRequired
          />
        ) : null}
        {kind === 'casIncome' ? null : (
          <EvidenceField
            choice={document}
            label={kind === 'account' ? 'Documentul repartizării pe activități' : 'Document'}
            placeholder="Alege documentul"
          />
        )}
        {problem ? (
          <p role="alert" className="acc-error">
            {problem}
          </p>
        ) : null}
        <div className="acc-form-actions">
          <Button type="submit" variant="primary" isDisabled={busy}>
            Adaugă
          </Button>
          <Button variant="quiet" onPress={onClose}>
            Renunță
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
