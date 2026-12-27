'use client';

import { useState } from 'react';
import { useIncomeSources } from './activity';
import { formatAmount, formatDate, formatMoney } from './format';
import { useAccountingNavigation } from './navigation';
import { hiddenText, memberName, sourcesOfYear, type RegisterIssue } from './pfa-model';
import { State } from './register-common';
import { RegisterIssues } from './register-issues';
import { RegisterItems, type OpenEntry } from './register-items';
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
  norm?: { yearly: string; adjusted: string; tax: string | null; from: string; to: string };
};
export type FiscalRegisterRead = {
  year: number;
  final: boolean;
  /** Personal data is withheld from this person: what is null may not be read, not missing. */
  redacted?: true;
  sources: FiscalSource[];
  excluded: Amounts[];
  enterprise: {
    members: {
      partyId: string;
      name: string | null;
      quota: string;
      net: string | null;
      loss: string | null;
      redacted?: true;
    }[];
  } | null;
  contributions: {
    cas: { base: string | null; due: string | null } | null;
    cass: { base: string | null; due: string | null } | null;
    /** `plus` is what is still owed after the CASS withheld, `minus` what is given back. */
    cassOther: {
      base: string | null;
      due: string | null;
      withheld: string | null;
      plus: string | null;
      minus?: string | null;
    } | null;
  } | null;
  tax: { taxable: string | null; real: string | null; norma: string | null } | null;
  issues: RegisterIssue[];
};

/** An amount; „ascuns” for one this person may not read, and nothing where there is none. */
const shown = (value: string | null | undefined, redacted: boolean, money = formatAmount) =>
  value === null || value === undefined ? (redacted ? hiddenText : '') : money(value);

/** Registrul de evidență fiscală of the year, with the income tax, CAS and CASS it leads to. */
export default function FiscalRegister() {
  const { year, form } = useWorkspace();
  const { href } = useAccountingNavigation();
  const income = Number(year?.to.slice(0, 4));
  const sources = useIncomeSources();
  const [open, setOpen] = useState<OpenEntry | null>(null);
  const {
    data: register,
    loading,
    error,
  } = useAccountingData<FiscalRegisterRead>('pfa.fiscalRegister', { year: income }, !!year);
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
          // Whoever may not read the personal data is told of the books alone.
          <Chip tone={!register.final ? 'warning' : register.redacted ? 'neutral' : 'success'}>
            {!register.final
              ? 'Incomplet'
              : register.redacted
                ? `Complet fără partea ${form === 'if' ? 'membrilor' : 'titularului'}`
                : 'Complet'}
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
      {error && sources.data && !own.length ? (
        <LinkButton href={href('activity')} variant="primary" size="small">
          Adaugă activitatea
        </LinkButton>
      ) : null}
      {register ? <RegisterIssues issues={register.issues} year={income} onItem={setOpen} /> : null}
      <RegisterItems year={income} sources={own} norm={normed} open={open} onOpen={setOpen} />
      {register?.sources.map((source) => (
        <Source key={source.sourceId} source={source} redacted={!!register.redacted} />
      ))}
      {register?.enterprise ? (
        <Shares members={register.enterprise.members} redacted={!!register.redacted} />
      ) : null}
      {register && (register.contributions || register.tax) ? (
        <Due
          contributions={register.contributions}
          tax={register.tax}
          redacted={!!register.redacted}
          norm={register.sources.some((source) => source.norm)}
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

function Source({ source, redacted }: { source: FiscalSource; redacted: boolean }) {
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
            <dd>{shown(source.norm.tax, redacted, formatMoney)}</dd>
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
  redacted,
}: {
  members: NonNullable<FiscalRegisterRead['enterprise']>['members'];
  redacted: boolean;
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
            {members.map((member, index) => (
              <tr key={member.partyId}>
                <td className="acc-text acc-row-name" data-label="Membru">
                  {memberName(member.name, index)}
                </td>
                <td data-label="Cota">{member.quota.replace('.', ',')}%</td>
                <td data-label="Venit net">{shown(member.net, redacted || !!member.redacted)}</td>
                <td data-label="Pierdere">{shown(member.loss, redacted || !!member.redacted)}</td>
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
  redacted,
  norm,
}: {
  contributions: FiscalRegisterRead['contributions'];
  tax: FiscalRegisterRead['tax'];
  redacted: boolean;
  /** An activity of the year is on a norm. */
  norm: boolean;
}) {
  const other = contributions?.cassOther;
  // The columns of what a payer withheld appear when something was, or may have been.
  const withheld = !!other && other.withheld !== '0.00';
  const returned = !!other?.minus && other.minus !== '0.00';
  type Row = {
    label: string;
    base?: string | null;
    due: string | null;
    withheld?: string | null;
    plus?: string | null;
    minus?: string | null;
  };
  const rows: Row[] = [
    ...(contributions
      ? [
          {
            label: 'CAS',
            base: contributions.cas?.base ?? null,
            due: contributions.cas?.due ?? null,
          },
          {
            label: 'CASS',
            base: contributions.cass?.base ?? null,
            due: contributions.cass?.due ?? null,
          },
        ]
      : []),
    ...(other
      ? [{ label: 'CASS pentru alte venituri', ...other }]
      : contributions && redacted
        ? [{ label: 'CASS pentru alte venituri', base: null, due: null }]
        : []),
    ...(tax ? [{ label: 'Impozit pe venit', base: tax.taxable, due: tax.real }] : []),
    ...(tax && norm ? [{ label: 'Impozit pe normă', due: tax.norma }] : []),
  ];
  /** A cell the row has no figure for stays empty; one withheld says so. */
  const cell = (value: string | null | undefined) =>
    value === undefined ? '' : shown(value, redacted);
  return (
    <section>
      <h3>De plată de titular</h3>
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
              {returned ? <th scope="col">De recuperat</th> : null}
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.label}>
                <td className="acc-text acc-row-name" data-label="Obligația">
                  {row.label}
                </td>
                <td data-label="Baza">{cell(row.base)}</td>
                <td data-label="Datorat">{cell(row.due)}</td>
                {withheld ? (
                  <>
                    <td data-label="Reținut">{cell(row.withheld)}</td>
                    <td data-label="Diferență de plată">{cell(row.plus)}</td>
                  </>
                ) : null}
                {returned ? <td data-label="De recuperat">{cell(row.minus)}</td> : null}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}
