/*
 * The statement the engine is given for one bank account of the month: rendered from SAGA's
 * journal rows on the account (REGISTRU), one movement per note and day, between the balances the
 * company's filed D406 states at the month's start and end, or, when the filing holds only the
 * synthetic, SAGA's own balances checked against it. It is not the bank's statement, and says so
 * on its first line; every movement and both balances cite the line that shows them.
 */
import { decimal, decimalText, subtract, type Decimal } from '../compare/decimal';
import { comparePaths } from '../corpus/files';
import { money } from '../run/amounts';
import type { MonthJournalRow } from './dump';
import type { Citation, Rendering } from './render';

/** One movement of the account: a note's rows on it on one day, debit-positive. */
export type StatementEntry = { noteId: string; date: string; amount: string };

const zero: Decimal = { units: 0n, scale: 0 };
const plus = (a: Decimal, b: Decimal) => subtract(a, { ...b, units: -b.units });
const byKey = (a: string, b: string) =>
  /^\d+$/.test(a) && /^\d+$/.test(b)
    ? a.length - b.length || comparePaths(a, b)
    : comparePaths(a, b);

/** The movement's reference on the statement, by which the driver finds it again. */
export const movementReference = (entry: Pick<StatementEntry, 'noteId' | 'date'>) =>
  `Nota contabilă SAGA ${entry.noteId} din ${entry.date}`;

/** The account's movements in the month: each note's rows on it, netted per day, in date and
 * note order. A row with the account on both sides moves nothing; a net of zero is no movement. */
export function statementEntries(
  rows: readonly MonthJournalRow[],
  account: string,
): StatementEntry[] {
  const sums = new Map<string, { noteId: string; date: string; sum: Decimal }>();
  for (const row of rows) {
    const debit = row.debitAccount === account;
    const credit = row.creditAccount === account;
    if (debit === credit) continue;
    const key = JSON.stringify([row.date, row.noteId]);
    const value = decimal(row.amount)!;
    const current = sums.get(key) ?? { noteId: row.noteId, date: row.date, sum: zero };
    current.sum = debit ? plus(current.sum, value) : subtract(current.sum, value);
    sums.set(key, current);
  }
  return [...sums.values()]
    .filter((item) => item.sum.units !== 0n)
    .sort((a, b) => comparePaths(a.date, b.date) || byKey(a.noteId, b.noteId))
    .map((item) => ({
      noteId: item.noteId,
      date: item.date,
      amount: money(decimalText(item.sum))!,
    }));
}

/** Whether the movements lead from the opening balance to the closing one. */
export function balances(opening: string, entries: readonly StatementEntry[], closing: string) {
  const reached = entries.reduce(
    (sum, entry) => plus(sum, decimal(entry.amount)!),
    decimal(opening)!,
  );
  return subtract(reached, decimal(closing)!).units === 0n;
}

/** What `bank.recordStatement` takes, without the evidence and account ids. */
export type TranscribedStatement = {
  from: string;
  to: string;
  opening: { amount: string; citation: Citation };
  closing: { amount: string; citation: Citation };
  entries: { date: string; amount: string; description: string; citation: Citation }[];
};

/** The rendered statement and its transcription. */
export function renderStatement(input: {
  account: string;
  field: 'C1' | 'C2';
  iban: string;
  bank: string | null;
  from: string;
  to: string;
  opening: string;
  closing: string;
  entries: readonly StatementEntry[];
  /** The filed synthetic SAGA's balances were checked against, when the filing does not hold
   * the account itself. */
  checkedAgainst?: string | null;
}): { evidence: Rendering; statement: TranscribedStatement } {
  const lines: string[] = [];
  const cite = (text: string, cited: string): Citation => {
    lines.push(text);
    return { page: 1, line: lines.length, text: cited };
  };
  lines.push(
    `Extras de cont redat din jurnalul SAGA (tabela REGISTRU, contul ${input.account}); nu este extrasul emis de bancă.`,
  );
  lines.push(
    `Contul bancar: ${input.iban} (câmpul ${input.field} din tabela SOCIET)${input.bank ? `, banca: ${input.bank}` : ''}`,
  );
  lines.push(`Perioada: de la ${input.from} până la ${input.to}`);
  const opening = money(input.opening)!;
  const closing = money(input.closing)!;
  const computed = input.checkedAgainst
    ? `calculat din evidența SAGA (soldul de la începutul anului din tabela CONTURI și rândurile tabelei REGISTRU) și confruntat cu soldul contului ${input.checkedAgainst} din declarația D406 depusă`
    : null;
  const openingCitation = cite(
    computed
      ? `Sold inițial, ${computed} pentru luna anterioară: ${opening}`
      : `Sold inițial, din declarația D406 depusă pentru luna anterioară: ${opening}`,
    opening,
  );
  const entries = input.entries.map((entry, index) => {
    const description = movementReference(entry);
    return {
      date: entry.date,
      amount: entry.amount,
      description,
      citation: cite(`Mișcarea ${index + 1}: ${description}, suma ${entry.amount}`, entry.amount),
    };
  });
  const closingCitation = cite(
    computed
      ? `Sold final, ${computed} pentru luna extrasului: ${closing}`
      : `Sold final, din declarația D406 depusă pentru luna extrasului: ${closing}`,
    closing,
  );
  return {
    evidence: {
      filename: `saga-statement-${input.account}.txt`,
      text: `${lines.join('\n')}\n`,
    },
    statement: {
      from: input.from,
      to: input.to,
      opening: { amount: opening, citation: openingCitation },
      closing: { amount: closing, citation: closingCitation },
      entries,
    },
  };
}
