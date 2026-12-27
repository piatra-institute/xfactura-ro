import { formatDate, formatMoney } from './format';
import type { PresentedDistribution } from './tax-model';

/** How a payment to the state is distributed: each obligation it settles, and what is left. */
export function TaxDistribution({ distribution }: { distribution: PresentedDistribution }) {
  return (
    <div className="acc-review-schedule">
      <p className="acc-review-schedule-title">Distribuirea pe obligații</p>
      <div className="acc-ledger-frame">
        <table className="acc-ledger-table" aria-label="Distribuirea pe obligații">
          <thead>
            <tr>
              <th scope="col">Obligație</th>
              <th scope="col">Perioadă</th>
              <th scope="col">Scadență</th>
              <th scope="col">Stinsă la</th>
              <th scope="col" className="acc-numeric">
                Sumă
              </th>
            </tr>
          </thead>
          <tbody>
            {distribution.parts.map((part, index) => (
              <tr key={index}>
                <td data-label="Obligație">
                  {part.obligation}
                  {part.designated ? ' · indicată de plătitor' : ''}
                </td>
                <td data-label="Perioadă">{part.period}</td>
                <td data-label="Scadență" className="acc-nowrap">
                  {part.due ? formatDate(part.due) : null}
                </td>
                <td data-label="Stinsă la" className="acc-nowrap">
                  {formatDate(part.on)}
                </td>
                <td data-label="Sumă" className="acc-numeric">
                  {formatMoney(part.amount)}
                </td>
              </tr>
            ))}
            {distribution.left ? (
              <tr>
                <td data-label="Obligație">
                  {distribution.excess ? 'Sumă plătită în plus' : 'Sumă nedistribuită'}
                </td>
                <td data-label="Perioadă" />
                <td data-label="Scadență" />
                <td data-label="Stinsă la" />
                <td data-label="Sumă" className="acc-numeric">
                  {formatMoney(distribution.left)}
                </td>
              </tr>
            ) : null}
          </tbody>
        </table>
      </div>
    </div>
  );
}
