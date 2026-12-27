'use client';

import { useState } from 'react';
import { useIncomeSources } from './activity';
import { formatAmount, formatDate } from './format';
import type { RegisterIssue } from './pfa-model';
import { State } from './register-common';
import { RegisterIssues } from './register-issues';
import { useAccountingData } from './use-data';
import { Select } from './ui';
import { useWorkspace } from './workspace';

type InventoryRegister = {
  date: string;
  sections: {
    title: string;
    rows: { nr: number; description: string; value: string }[];
    total: string;
  }[];
  totals: { assets: string; liabilities: string };
  issues: RegisterIssue[];
  notes: string[];
};
const occasions = [
  { id: 'year_end', label: 'Sfârșitul anului' },
  { id: 'start', label: 'Începerea activității' },
  { id: 'cessation', label: 'Încetarea activității' },
];

/** Registrul-inventar of single-entry books, at the start, at a year's end or at cessation. */
export default function CashInventory() {
  const { year } = useWorkspace();
  const sources = useIncomeSources();
  const [occasion, setOccasion] = useState('year_end');
  const ended =
    !!sources.data?.length && sources.data.every((source) => source.versions.at(-1)?.endedOn);
  const read = useAccountingData<InventoryRegister>(
    'pfa.inventory',
    { occasion, ...(occasion === 'year_end' ? { year: Number(year?.to.slice(0, 4)) } : {}) },
    !!year,
  );
  const register = read.data;
  const sections = register?.sections.filter((section) => section.rows.length) ?? [];
  return (
    <section className="acc-year-register">
      <h2>Registrul-inventar</h2>
      <div className="acc-work-filters">
        <Select
          label="Întocmit la"
          options={occasions.filter((item) => item.id !== 'cessation' || ended)}
          value={occasion}
          onChange={(id) => id && setOccasion(id)}
        />
      </div>
      <State
        loading={read.loading && !register}
        error={read.error}
        empty={!!register && !sections.length}
      >
        Nimic de inventariat la {register ? formatDate(register.date) : ''}.
      </State>
      {register ? (
        <RegisterIssues
          issues={register.issues.map((issue) => ({
            ...issue,
            severity: 'block',
            ...(issue.code === 'INVENTORY_ASSETS' ? { details: { assetId: '' } } : {}),
          }))}
        />
      ) : null}
      {register?.notes.map((note) => (
        <p key={note} className="acc-hint">
          {note}
        </p>
      ))}
      {register && sections.length ? (
        <div className="acc-table-scroll">
          <table className="acc-register-table acc-pair-table">
            <caption>Sume în RON, la {formatDate(register.date)}</caption>
            <thead>
              <tr>
                <th scope="col">Nr.</th>
                <th scope="col" className="acc-text">
                  Denumirea elementelor inventariate
                </th>
                <th scope="col">Valoarea de inventar</th>
              </tr>
            </thead>
            {sections.map((section) => (
              <tbody key={section.title}>
                <tr className="acc-section-row">
                  <th scope="rowgroup" colSpan={2} className="acc-text">
                    {section.title}
                  </th>
                  <td data-label="Total">{formatAmount(section.total)}</td>
                </tr>
                {section.rows.map((row) => (
                  <tr key={row.nr}>
                    <td className="acc-row-number" data-label="Nr.">
                      {row.nr}
                    </td>
                    <td className="acc-text" data-label="Denumirea">
                      {row.description}
                    </td>
                    <td data-label="Valoarea de inventar">{formatAmount(row.value)}</td>
                  </tr>
                ))}
              </tbody>
            ))}
            <tbody className="acc-section-totals">
              <tr>
                <th scope="row" colSpan={2} className="acc-text">
                  Total activ
                </th>
                <td data-label="Total activ">{formatAmount(register.totals.assets)}</td>
              </tr>
              <tr>
                <th scope="row" colSpan={2} className="acc-text">
                  Total datorii
                </th>
                <td data-label="Total datorii">{formatAmount(register.totals.liabilities)}</td>
              </tr>
            </tbody>
          </table>
        </div>
      ) : null}
    </section>
  );
}
