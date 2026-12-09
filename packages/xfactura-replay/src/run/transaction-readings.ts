import type { D406Filed, D406FiledTransaction } from 'xfactura-core/ro/saft/read';
import { d406CodeReadings } from 'xfactura-core/ro/saft/tax-code-readings';
import { isLocalDate, type LocalDate } from 'xfactura-core/time';
import { AssumptionError, type AppliedAssumption, type LabAssumptions } from './assumptions';
import { isZero, money } from './amounts';
import { blockRole, translateTaxes, type ReadingTable, type TaxLine } from './taxes';
import { transactionMonth, transactionReference } from './translate';
import type { ReplayMapping } from './view';

export type TransactionReading = {
  transaction: D406FiledTransaction;
  choices: ReadonlyMap<string, string>;
  assumptions: string[];
};

/** Validate reading references against all filings and apply only selected transactions before any posting. A missing
 * VAT explanation supplies a marker only: it states no invented tax base or operation amount. */
export function prepareTransactionReadings(
  files: readonly D406Filed[],
  mapping: ReplayMapping,
  assumptions?: LabAssumptions,
  table: ReadingTable = d406CodeReadings,
  allFiles: readonly D406Filed[] = files,
): { readings: Map<string, TransactionReading>; applied: AppliedAssumption[]; outOfRange: number } {
  const known = new Set(
    allFiles.flatMap((file) =>
      file.generalLedgerEntries.journals.flatMap((journal) =>
        journal.transactions.map((transaction) =>
          transactionReference(file.header.selection.start!, journal, transaction),
        ),
      ),
    ),
  );
  let outOfRange = 0;
  const transactions = new Map<string, D406FiledTransaction>();
  for (const file of files)
    for (const journal of file.generalLedgerEntries.journals)
      for (const transaction of journal.transactions) {
        const reference = transactionReference(file.header.selection.start!, journal, transaction);
        if (transactions.has(reference))
          throw new AssumptionError('REFERENCE_DUPLICATE', 'transactions');
        transactions.set(reference, transaction);
      }
  const groups = new Map<
    string,
    { id: string; reading: LabAssumptions['transactions'][number] }[]
  >();
  for (const [index, reading] of (assumptions?.transactions ?? []).entries()) {
    const id = `transactions.${index}`;
    if (!known.has(reading.reference)) throw new AssumptionError('ASSUMPTION_ENTRY_UNKNOWN', id);
    if (!transactions.has(reading.reference)) {
      outOfRange++;
      continue;
    }
    groups.set(reading.reference, [...(groups.get(reading.reference) ?? []), { id, reading }]);
  }
  const readings = new Map<string, TransactionReading>();
  const applied: AppliedAssumption[] = [];
  for (const [reference, group] of groups) {
    const original = transactions.get(reference)!;
    const transaction = structuredClone(original);
    const choices = new Map<string, string>();
    const seen = new Set<string>();
    const fail = (code: string, id = group[0]!.id): never => {
      throw new AssumptionError(code, id);
    };
    if (!transaction.lines.length || transaction.lines.every((line) => isZero(line.amount?.amount)))
      fail('ASSUMPTION_NOT_NEEDED');
    const lines: TaxLine[] = transaction.lines.map((line) => {
      const amount = money(line.amount?.amount);
      if (amount === null || !line.side) return fail('ASSUMPTION_TRANSACTION_INVALID');
      return {
        account: mapping.account(line.account)?.code,
        side: line.side === 'debit' ? 'D' : 'C',
        amount,
      };
    });
    const date = transaction.date ?? transaction.posted;
    const period = transactionMonth(transaction);
    if (!date || !isLocalDate(date) || !period) fail('ASSUMPTION_TRANSACTION_INVALID');
    for (const { id, reading } of group) {
      const key =
        reading.kind === 'tax-line-unexplained'
          ? `line:${reading.line}`
          : `code:${reading.taxCode}`;
      if (seen.has(key)) fail('ASSUMPTION_DUPLICATE', id);
      seen.add(key);
      if (reading.kind === 'tax-code-ambiguous') {
        if (
          !transaction.lines.some((line) => line.tax?.some((tax) => tax.code === reading.taxCode))
        )
          fail('ASSUMPTION_NOT_NEEDED', id);
        choices.set(reading.taxCode, reading.code);
      }
    }
    const translate = (transaction: D406FiledTransaction) =>
      translateTaxes({
        transaction,
        lines,
        choices,
        readings: table,
        taxPoint: date as LocalDate,
        period: period!,
      });
    const baseline = translate(original);
    if ('code' in baseline)
      throw new AssumptionError(
        baseline.code.startsWith('ASSUMPTION_') ? baseline.code : 'ASSUMPTION_TRANSACTION_INVALID',
        group[0]!.id,
      );
    for (const { id, reading } of group) {
      if (reading.kind !== 'tax-line-unexplained') continue;
      const line = transaction.lines[reading.line];
      const account = lines[reading.line]?.account?.split('.')[0];
      if (
        !line ||
        !account ||
        !['4426', '4427', '4428'].includes(account) ||
        baseline.settlements.has(reading.line) ||
        baseline.entries.some((entry) => entry.line === reading.line)
      )
        fail('ASSUMPTION_NOT_NEEDED', id);
      const marker = { type: '300', code: reading.taxCode, amount: '0.00' };
      if (!table(reading.taxCode).length || blockRole(marker) !== 'marker')
        fail('ASSUMPTION_CODE_NOT_ALLOWED', id);
      line.tax = [...(line.tax ?? []), marker];
    }
    const result = translate(transaction);
    if ('code' in result)
      throw new AssumptionError(
        result.code.startsWith('ASSUMPTION_') ? result.code : 'ASSUMPTION_CODE_NOT_ALLOWED',
        group[0]!.id,
      );
    for (const { id, reading } of group) {
      if (reading.kind === 'tax-line-unexplained') {
        const entries = result.entries.filter((entry) => entry.line === reading.line);
        const account = lines[reading.line]!.account!.split('.')[0];
        if (
          !entries.length ||
          entries.some(
            (entry) =>
              (account === '4426' && entry.direction !== 'input') ||
              (account === '4427' && entry.direction !== 'output'),
          )
        )
          fail('ASSUMPTION_CODE_NOT_ALLOWED', id);
      }
      applied.push({ id, kind: reading.kind, mappingPath: id, reading });
    }
    readings.set(reference, { transaction, choices, assumptions: group.map((item) => item.id) });
  }
  return { readings, applied, outOfRange };
}
