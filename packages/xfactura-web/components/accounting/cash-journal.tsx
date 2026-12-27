'use client';

import { formatAmount, formatDate, formatMonth } from './format';
import { followLink, useAccountingNavigation } from './navigation';
import type { RegisterIssue } from './pfa-model';
import { hiddenAmount, State } from './register-common';
import { RegisterIssues } from './register-issues';
import { useAccountingData } from './use-data';
import { MonthField } from './ui';
import { useWorkspace } from './workspace';

type Channels = { cash: string | null; bank: string | null };
type Row = {
  nr: number;
  date: string;
  document: { type: string; number: string | null } | null;
  explanation: string;
  receipts: Channels;
  payments: Channels;
  entryId: string;
  redacted?: true;
};
type CashJournal = {
  rows: Row[];
  months: { month: string; receipts: Channels; payments: Channels }[];
  accounts: { account: string; opening: string; closing: string }[];
  issues: RegisterIssue[];
};
const columns = [
  { label: 'Încasări numerar', side: 'receipts', channel: 'cash' },
  { label: 'Încasări bancă', side: 'receipts', channel: 'bank' },
  { label: 'Plăți numerar', side: 'payments', channel: 'cash' },
  { label: 'Plăți bancă', side: 'payments', channel: 'bank' },
] as const;

/** Registrul-jurnal de încasări și plăți of the year, or of one of its months. */
export default function CashJournal() {
  const { year } = useWorkspace();
  const { params, filter, href } = useAccountingNavigation();
  const requested = params.get('journalMonth');
  const first = year?.from.slice(0, 7) ?? '';
  const last = year?.to.slice(0, 7) ?? '';
  const month = requested && first <= requested && requested <= last ? requested : null;
  const read = useAccountingData<CashJournal>(
    'pfa.journal',
    { year: Number(first.slice(0, 4)), ...(month ? { month } : {}) },
    !!year,
  );
  const journal = read.data;
  return (
    <section className="acc-year-register">
      <h2>Registrul-jurnal de încasări și plăți</h2>
      <div className="acc-work-filters">
        <MonthField
          label="Luna"
          value={month}
          minValue={first}
          maxValue={last}
          placeholder="Tot anul"
          clearLabel="Tot anul"
          onChange={(chosen) => filter({ journalMonth: chosen })}
        />
      </div>
      <State
        loading={read.loading && !journal}
        error={read.error}
        empty={!!journal && !journal.rows.length}
      >
        Nicio încasare sau plată.
      </State>
      {journal ? (
        <RegisterIssues issues={journal.issues.map((issue) => ({ ...issue, severity: 'block' }))} />
      ) : null}
      {journal?.rows.length ? (
        <>
          <div className="acc-table-scroll">
            <table className="acc-register-table acc-cash-journal">
              <caption>Sume în RON</caption>
              <thead>
                <tr>
                  <th scope="col">Nr.</th>
                  <th scope="col" className="acc-text">
                    Data
                  </th>
                  <th scope="col" className="acc-text">
                    Document
                  </th>
                  <th scope="col" className="acc-text">
                    Felul operațiunii
                  </th>
                  {columns.map((column) => (
                    <th key={column.label} scope="col">
                      {column.label}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {journal.rows.map((row) => (
                  <tr key={`${row.entryId}:${row.nr}`}>
                    <td data-label="Nr.">{row.nr}</td>
                    <td className="acc-text acc-nowrap" data-label="Data">
                      {formatDate(row.date)}
                    </td>
                    <td className="acc-text" data-label="Document">
                      <a
                        href={href('registers', {
                          registerEntry: row.entryId,
                          registerEntryDate: row.date,
                        })}
                        onClick={followLink}
                        aria-label={`Nota contabilă a rândului ${row.nr}`}
                      >
                        {row.document
                          ? [row.document.type, row.document.number].filter(Boolean).join(' ')
                          : 'Nota contabilă'}
                      </a>
                    </td>
                    <td className="acc-text" data-label="Felul operațiunii">
                      {row.explanation}
                    </td>
                    {columns.map(({ label, side, channel }) => {
                      const amount = row[side][channel];
                      return (
                        <td key={label} data-label={label}>
                          {amount === null ? null : formatAmount(amount)}
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {journal.rows.some((row) => row.redacted) ? (
            <p className="acc-hint">Fără sumă: {hiddenAmount}.</p>
          ) : null}
          <h3>Totaluri lunare</h3>
          <div className="acc-table-scroll">
            <table className="acc-register-table">
              <caption>Sume în RON</caption>
              <thead>
                <tr>
                  <th scope="col" className="acc-text">
                    Luna
                  </th>
                  {columns.map((column) => (
                    <th key={column.label} scope="col">
                      {column.label}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {journal.months.map((totals) => (
                  <tr key={totals.month}>
                    <td className="acc-text" data-label="Luna">
                      {formatMonth(totals.month)}
                    </td>
                    {columns.map(({ label, side, channel }) => (
                      <td key={label} data-label={label}>
                        {formatAmount(totals[side][channel] ?? '0.00')}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      ) : null}
      {journal?.accounts.length ? (
        <>
          <h3>Soldurile anului</h3>
          <div className="acc-table-scroll">
            <table className="acc-register-table">
              <caption>Sume în RON</caption>
              <thead>
                <tr>
                  <th scope="col" className="acc-text">
                    Cont
                  </th>
                  <th scope="col">Sold inițial</th>
                  <th scope="col">Sold final</th>
                </tr>
              </thead>
              <tbody>
                {journal.accounts.map((account) => (
                  <tr key={account.account}>
                    <td className="acc-text" data-label="Cont">
                      {account.account}
                    </td>
                    <td data-label="Sold inițial">{formatAmount(account.opening)}</td>
                    <td data-label="Sold final">{formatAmount(account.closing)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      ) : null}
    </section>
  );
}
