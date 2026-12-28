'use client';

import type { ReactNode } from 'react';
import { FindingText } from './finding-text';
import { formatAmount } from './format';
import type { Run, RunLine, RunIssue } from './payroll-model';

/** What the company bears beside the pay: contributions in the employee's name. */
const hasBorne = (line: RunLine) =>
  /[1-9]/.test(line.casEmployer) || /[1-9]/.test(line.cassEmployer);
const hasAmount = (amount: string) => /[1-9]/.test(amount);

/**
 * Each person's result as the engine computed it. A person with problems has no result: the row
 * says so, never the zeros the engine keeps in its place. `previous` adds the net of the
 * computation this one replaced or corrects.
 */
export function RunLines({ run, previous }: { run: Run; previous?: Run | null }) {
  if (!run.lines.length) return <p className="acc-empty">Statul de plată nu are salariați.</p>;
  const columns: { label: string; of: (line: RunLine) => string }[] = [
    { label: 'Brut în bani', of: (line) => line.cash },
    ...(run.lines.some((line) => hasAmount(line.vouchers))
      ? [{ label: 'Tichete', of: (line: RunLine) => line.vouchers }]
      : []),
    ...(run.lines.some((line) => hasAmount(line.inKind))
      ? [{ label: 'Avantaje în natură', of: (line: RunLine) => line.inKind }]
      : []),
    { label: 'CAS', of: (line) => line.cas },
    { label: 'CASS', of: (line) => line.cass },
    ...(run.lines.some(hasBorne)
      ? [
          { label: 'CAS suportată de angajator', of: (line: RunLine) => line.casEmployer },
          { label: 'CASS suportată de angajator', of: (line: RunLine) => line.cassEmployer },
        ]
      : []),
    { label: 'Impozit', of: (line) => line.tax },
    { label: 'Net', of: (line) => line.net },
    { label: 'CAM', of: (line) => line.cam },
  ];
  const before = new Map(previous?.lines.map((line) => [line.contractId, line]));
  return (
    <div className="acc-table-scroll">
      <table className="acc-register-table">
        <caption>Sume în RON</caption>
        <thead>
          <tr>
            <th scope="col" className="acc-text">
              Salariat
            </th>
            {columns.map(({ label }) => (
              <th key={label} scope="col">
                {label}
              </th>
            ))}
            {previous ? <th scope="col">Net în calculul precedent</th> : null}
          </tr>
        </thead>
        <tbody>
          {run.lines.map((line) => {
            const earlier = before.get(line.contractId);
            return (
              <tr key={line.contractId}>
                <td className="acc-text" data-label="Salariat">
                  {line.name}
                </td>
                {line.issues.length ? (
                  <td className="acc-text" data-label="Rezultat" colSpan={columns.length}>
                    Necalculat
                  </td>
                ) : (
                  columns.map(({ label, of }) => (
                    <td key={label} data-label={label}>
                      {formatAmount(of(line))}
                    </td>
                  ))
                )}
                {previous ? (
                  <td data-label="Net în calculul precedent">
                    {!earlier
                      ? 'Nu era în calcul'
                      : earlier.issues.length
                        ? 'Necalculat'
                        : formatAmount(earlier.net)}
                  </td>
                ) : null}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/** The engine's problems, person by person, each with the step that settles it. */
export function RunIssues({
  run,
  step,
}: {
  run: Run;
  step?: (line: RunLine, issue: RunIssue) => ReactNode;
}) {
  const lines = run.lines.filter((line) => line.issues.length);
  if (!lines.length) return null;
  return (
    <ul className="acc-register-issues" aria-label="Probleme de rezolvat">
      {lines.flatMap((line) =>
        line.issues.map((issue, index) => (
          <li key={`${line.contractId}:${index}`} className="acc-notice">
            <strong>{line.name}</strong>
            <FindingText message={issue.message} blocks />
            {step?.(line, issue)}
          </li>
        )),
      )}
    </ul>
  );
}
