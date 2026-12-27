'use client';

import { useState } from 'react';
import { useIncomeSources } from './activity';
import { ApiError } from './api';
import { formatAmount, formatDate, formatMoney } from './format';
import { useAccountingNavigation } from './navigation';
import {
  refusedItems,
  registerInput,
  type IncomeSource,
  type RegisterIssue,
  type RegisterItemKind,
} from './pfa-model';
import { State } from './register-common';
import { RegisterIssues } from './register-issues';
import { itemLine, RegisterItems, useRegisterItems } from './register-items';
import { useAccountingData } from './use-data';
import { Chip, LinkButton } from './ui';
import { useWorkspace } from './workspace';

type Amounts = { label: string; amount: string };
type RegisterRows = { nr: string; element: string; value: string }[];
export type FiscalSource = {
  sourceId: string;
  name: string;
  caen: string;
  method: 'sistem_real' | 'norma';
  register: { rows: RegisterRows };
  normRegister?: RegisterRows;
  expenses?: (Amounts & { deductible: string; limit: string | null })[];
  excluded?: Amounts[];
  nonCash?: Amounts[];
  totals?: { gross: string; deductible: string; net: string; loss: string };
  losses?: {
    available: string;
    offset: string;
    recalculated: string;
    carried: { year: number; amount: string }[];
    expired: { year: number; amount: string }[];
  } | null;
  norm?: { yearly: string; adjusted: string; tax: string; from: string; to: string };
};
export type FiscalRegisterRead = {
  year: number;
  final: boolean;
  sources: FiscalSource[];
  excluded: Amounts[];
  enterprise: {
    members: {
      partyId: string;
      name: string;
      quota: string;
      net: string | null;
      loss: string | null;
    }[];
  } | null;
  contributions: {
    cas: { base: string; due: string; deductible: string; threshold: string };
    cass: { base: string; due: string; deductible: string; minimumDifference: string };
    /** `plus` is what is still owed after the CASS withheld. */
    cassOther: { base: string; due: string; withheld: string; plus: string } | null;
  } | null;
  tax: { recalculated: string; taxable: string; real: string; norma: string; total: string } | null;
  issues: RegisterIssue[];
};

/** The activities of a year: those started by its end and not ended before it. */
export const sourcesOfYear = (sources: readonly IncomeSource[], year: number) =>
  sources.filter((source) => {
    const last = source.versions.at(-1)!;
    return last.startedOn <= `${year}-12-31` && !(last.endedOn && last.endedOn < `${year}-01-01`);
  });

/** The engine read the request and refused what it says, rather than who asks or when. */
const refusesInput = (reason: unknown): reason is ApiError =>
  reason instanceof ApiError &&
  reason.status >= 400 &&
  reason.status < 500 &&
  ![401, 403, 408, 429].includes(reason.status);

/**
 * The year's register with what the person typed. A refusal of a typed item does not take the
 * register away: it is read again without the items the refusal names, or without any of them when
 * it names none, and those are said to be left out.
 */
function useFiscalRegister(year: number, enabled: boolean) {
  const { items } = useRegisterItems(year);
  const whole = useAccountingData<FiscalRegisterRead>(
    'pfa.fiscalRegister',
    { year, ...registerInput(items) },
    enabled,
  );
  const reason = refusesInput(whole.reason) ? whole.reason : null;
  const named = reason
    ? refusedItems(
        items,
        reason.fields.map((field) => field.path),
      )
    : [];
  const out = reason ? (named.length ? named : items) : [];
  const rest = useAccountingData<FiscalRegisterRead>(
    'pfa.fiscalRegister',
    { year, ...registerInput(items.filter((item) => !out.includes(item))) },
    enabled && out.length > 0,
  );
  const read = out.length ? rest : whole;
  return {
    register: read.data,
    loading: read.loading,
    error: read.error,
    refused: rest.data || named.length ? out : [],
    /** The refusal, when it names no item. */
    refusal: rest.data && !named.length ? whole.error : '',
  };
}

/** Registrul de evidență fiscală of the year, with the income tax, CAS and CASS it leads to. */
export default function FiscalRegister() {
  const { year } = useWorkspace();
  const { href } = useAccountingNavigation();
  const income = Number(year?.to.slice(0, 4));
  const sources = useIncomeSources();
  const [open, setOpen] = useState<RegisterItemKind | null>(null);
  const { register, loading, error, refused, refusal } = useFiscalRegister(income, !!year);
  const own = sourcesOfYear(sources.data ?? [], income);
  const normed = own.some((source) =>
    source.versions.some(
      (version) => version.method === 'norma' && version.effectiveFrom <= `${income}-12-31`,
    ),
  );
  return (
    <section className="acc-year-register">
      <div className="acc-activity-head">
        <h2>Registrul de evidență fiscală</h2>
        {register ? (
          <Chip tone={register.final && !refused.length ? 'success' : 'warning'}>
            {register.final && !refused.length ? 'Complet' : 'Incomplet'}
          </Chip>
        ) : null}
        <LinkButton
          size="small"
          href={href('deadlines', {
            return: `D212|${income}`,
            month: null,
            declarationStatus: null,
          })}
        >
          Declarația unică
        </LinkButton>
      </div>
      <State loading={loading && !register} error={error} />
      {refused.length ? (
        <p role="alert" className="acc-error">
          {refusal
            ? `${refusal} Registrul este afișat fără ce ai adăugat din afara registrelor.`
            : `Nu intră în calcul: ${refused.map((item) => itemLine(item, own)).join('; ')}. Scoate și adaugă din nou, cu valorile corectate.`}
        </p>
      ) : null}
      {error && sources.data && !own.length ? (
        <LinkButton href={href('activity')} variant="primary" size="small">
          Adaugă activitatea
        </LinkButton>
      ) : null}
      {register ? <RegisterIssues issues={register.issues} onItem={setOpen} /> : null}
      <RegisterItems
        year={income}
        sources={own}
        norm={normed}
        open={open}
        onOpen={setOpen}
        refused={refused}
      />
      {register?.sources.map((source) => (
        <Source key={source.sourceId} source={source} />
      ))}
      {register?.enterprise ? <Shares members={register.enterprise.members} /> : null}
      {register?.contributions && register.tax ? (
        <Due
          contributions={register.contributions}
          tax={register.tax}
          without={refused.map((item) => itemLine(item, own))}
        />
      ) : null}
      {register?.excluded.length ? (
        <AmountsTable title="Alte sume care nu intră în calcul" rows={register.excluded} />
      ) : null}
    </section>
  );
}

function Rows({ caption, rows }: { caption: string; rows: RegisterRows }) {
  return (
    <div className="acc-table-scroll">
      <table className="acc-register-table acc-pair-table">
        <caption>{caption}</caption>
        <thead>
          <tr>
            <th scope="col" className="acc-text">
              Nr.
            </th>
            <th scope="col" className="acc-text">
              Elemente de calcul
            </th>
            <th scope="col">Valoare</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row, index) => (
            <tr key={index}>
              <td className="acc-text acc-row-number" data-label="Nr.">
                {row.nr}
              </td>
              <td className="acc-text" data-label="Element">
                {row.element}
              </td>
              <td data-label="Valoare">
                {/^-?\d+(\.\d+)?$/.test(row.value) ? formatAmount(row.value) : row.value}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Source({ source }: { source: FiscalSource }) {
  const spent = source.expenses ?? [];
  return (
    <section>
      <h3>
        {source.name} · CAEN {source.caen}
      </h3>
      <Rows
        caption={source.totals ? 'Sistem real, sume în RON' : 'Normă de venit, sume în RON'}
        rows={source.register.rows}
      />
      {source.normRegister && source.norm ? (
        <Rows
          caption={`Normă de venit, ${formatDate(source.norm.from)} – ${formatDate(source.norm.to)}, sume în RON`}
          rows={source.normRegister}
        />
      ) : null}
      {source.norm ? (
        <dl className="acc-work-details">
          <div>
            <dt>Norma pe an, cu majorări și reduceri</dt>
            <dd>{formatMoney(source.norm.yearly)}</dd>
          </div>
          <div>
            <dt>Venit net din normă</dt>
            <dd>{formatMoney(source.norm.adjusted)}</dd>
          </div>
          <div>
            <dt>Impozit pe normă</dt>
            <dd>{formatMoney(source.norm.tax)}</dd>
          </div>
        </dl>
      ) : null}
      {source.losses && source.losses.available !== '0.00' ? (
        <dl className="acc-work-details">
          <div>
            <dt>Pierderi reportate</dt>
            <dd>{formatMoney(source.losses.available)}</dd>
          </div>
          <div>
            <dt>Compensate în acest an</dt>
            <dd>{formatMoney(source.losses.offset)}</dd>
          </div>
          {source.losses.carried.map((loss) => (
            <div key={loss.year}>
              <dt>Rămase din {loss.year}</dt>
              <dd>{formatMoney(loss.amount)}</dd>
            </div>
          ))}
          {source.losses.expired.map((loss) => (
            <div key={loss.year}>
              <dt>Expirate din {loss.year}</dt>
              <dd>{formatMoney(loss.amount)}</dd>
            </div>
          ))}
        </dl>
      ) : null}
      {spent.length ? (
        <details className="acc-disclosure">
          <summary>Cheltuieli deductibile</summary>
          <div className="acc-table-scroll">
            <table className="acc-register-table">
              <caption>Sume în RON</caption>
              <thead>
                <tr>
                  <th scope="col" className="acc-text">
                    Cheltuiala
                  </th>
                  <th scope="col">Plătit</th>
                  <th scope="col">Deductibil</th>
                </tr>
              </thead>
              <tbody>
                {spent.map((line, index) => (
                  <tr key={index}>
                    <td className="acc-text acc-row-name" data-label="Cheltuiala">
                      {line.label}
                    </td>
                    <td data-label="Plătit">{formatAmount(line.amount)}</td>
                    <td data-label="Deductibil">{formatAmount(line.deductible)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </details>
      ) : null}
      {source.nonCash?.length ? (
        <AmountsTable title="Fără încasare sau plată" rows={source.nonCash} />
      ) : null}
      {source.excluded?.length ? (
        <AmountsTable title="Sume care nu intră în calcul" rows={source.excluded} />
      ) : null}
    </section>
  );
}

function AmountsTable({ title, rows }: { title: string; rows: Amounts[] }) {
  return (
    <details className="acc-disclosure">
      <summary>{title}</summary>
      <div className="acc-table-scroll">
        <table className="acc-register-table acc-pair-table">
          <caption>Sume în RON</caption>
          <thead>
            <tr>
              <th scope="col" className="acc-text">
                Element
              </th>
              <th scope="col">Sumă</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row, index) => (
              <tr key={index}>
                <td className="acc-text" data-label="Element">
                  {row.label}
                </td>
                <td data-label="Sumă">{formatAmount(row.amount)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </details>
  );
}

function Shares({
  members,
}: {
  members: NonNullable<FiscalRegisterRead['enterprise']>['members'];
}) {
  return (
    <section>
      <h3>Partea fiecărui membru</h3>
      <div className="acc-table-scroll">
        <table className="acc-register-table">
          <caption>Sume în RON</caption>
          <thead>
            <tr>
              <th scope="col" className="acc-text">
                Membru
              </th>
              <th scope="col">Cota</th>
              <th scope="col">Venit net</th>
              <th scope="col">Pierdere</th>
            </tr>
          </thead>
          <tbody>
            {members.map((member) => (
              <tr key={member.partyId}>
                <td className="acc-text acc-row-name" data-label="Membru">
                  {member.name}
                </td>
                <td data-label="Cota">{member.quota.replace('.', ',')}%</td>
                <td data-label="Venit net">
                  {member.net === null ? '' : formatAmount(member.net)}
                </td>
                <td data-label="Pierdere">
                  {member.loss === null ? '' : formatAmount(member.loss)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

/** What the holder owes for the year, each with the base the engine computed it on. */
function Due({
  contributions,
  tax,
  without,
}: {
  contributions: NonNullable<FiscalRegisterRead['contributions']>;
  tax: NonNullable<FiscalRegisterRead['tax']>;
  /** The items refused, which these figures do not count. */
  without: readonly string[];
}) {
  // The columns of what a payer withheld appear when something was.
  const withheld = contributions.cassOther && contributions.cassOther.withheld !== '0.00';
  const rows: {
    label: string;
    base: string | null;
    due: string;
    withheld?: string;
    plus?: string;
  }[] = [
    { label: 'CAS', base: contributions.cas.base, due: contributions.cas.due },
    { label: 'CASS', base: contributions.cass.base, due: contributions.cass.due },
    ...(contributions.cassOther
      ? [
          {
            label: 'CASS pentru alte venituri',
            base: contributions.cassOther.base,
            due: contributions.cassOther.due,
            withheld: contributions.cassOther.withheld,
            plus: contributions.cassOther.plus,
          },
        ]
      : []),
    { label: 'Impozit pe venit', base: tax.taxable, due: tax.real },
    ...(tax.norma !== '0.00' ? [{ label: 'Impozit pe normă', base: null, due: tax.norma }] : []),
  ];
  return (
    <section>
      <h3>De plată de titular</h3>
      {without.length ? (
        <p className="acc-hint">Calculat fără ce a fost refuzat: {without.join('; ')}.</p>
      ) : null}
      <div className="acc-table-scroll">
        <table className="acc-register-table">
          <caption>Sume în RON</caption>
          <thead>
            <tr>
              <th scope="col" className="acc-text">
                Obligația
              </th>
              <th scope="col">Baza</th>
              <th scope="col">Datorat</th>
              {withheld ? (
                <>
                  <th scope="col">Reținut</th>
                  <th scope="col">Diferență de plată</th>
                </>
              ) : null}
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.label}>
                <td className="acc-text acc-row-name" data-label="Obligația">
                  {row.label}
                </td>
                <td data-label="Baza">{row.base === null ? '' : formatAmount(row.base)}</td>
                <td data-label="Datorat">{formatAmount(row.due)}</td>
                {withheld ? (
                  <>
                    <td data-label="Reținut">{row.withheld ? formatAmount(row.withheld) : ''}</td>
                    <td data-label="Diferență de plată">
                      {row.plus ? formatAmount(row.plus) : ''}
                    </td>
                  </>
                ) : null}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}
