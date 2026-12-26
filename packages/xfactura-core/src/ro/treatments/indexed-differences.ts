import { z } from 'zod';
import type { AccountTurnover, Issue } from '../../kernel';
import { formatMoney, parseMoney } from '../../money';

/*
 * The favourable difference art. 53 alin. (2) lit. b) taxes a micro-enterprise on: in the fourth
 * quarter, or as an item similar to revenue in the first quarter under profit tax. It is one
 * difference, cumulated from the year's start: the revenue from exchange differences (765) and
 * the financial revenue of claims and debts settled by a currency's rate (kept on 768), less the
 * exchange losses (665) and the financial expenses of the same claims and debts (kept on 668).
 * 768 and 668 hold other financial items too, so their part is stated by a person, with the
 * document that shows it, and never read whole.
 */

const lei = z.string().regex(/^(0|[1-9]\d{0,15})(\.\d{1,2})?$/);

/** What the year's 768 and 668 hold for claims and debts in lei settled by a currency's rate, up
 * to the end of the period under the micro-enterprise regime. */
export const indexedDifferencesInput = z
  .object({
    /** The part of 768: financial revenue from valuing or settling them. */
    revenue: lei,
    /** The part of 668: the financial expenses of the same claims and debts. */
    expenses: lei,
    /** The account's analysis, or the contracts with their settlements. */
    evidenceId: z.uuid(),
  })
  .strict();
export type IndexedDifferences = z.infer<typeof indexedDifferencesInput>;

const REVENUE = '768';
const EXPENSES = '668';
export const fxDifferenceAccounts = ['765', '665', REVENUE, EXPENSES];

/** The year's difference (negative when unfavourable) on the accounts' turnover, with what is
 * wrong with the stated part or its absence. `quarter` is the quarter being taxed: what it leaves
 * out of 768 under lit. i), which the year's part cannot be below, and its revenue on 768. */
export function fxDifference(
  rows: readonly AccountTurnover[],
  given: IndexedDifferences | undefined,
  quarter?: { excluded: bigint; revenue: bigint },
): { bani: bigint; issues: Issue[] } {
  const net = (prefix: string) =>
    rows
      .filter((row) => row.account.startsWith(prefix))
      .reduce((sum, row) => sum + row.credit - row.debit, 0n);
  const exchange = net('765') + net('665');
  const [held, spent] = [net(REVENUE), -net(EXPENSES)];
  const issue = (message: string): Issue => ({
    code: 'MICRO_INDEXED_DIFFERENCES',
    severity: 'block',
    path: 'indexedDifferences',
    message,
  });
  // An expense alone matters only when it lowers a favourable difference.
  if (!given)
    return {
      bani: exchange,
      issues:
        held > 0n || (spent > 0n && exchange > 0n)
          ? [
              issue(
                `De la începutul anului, contul ${REVENUE} are venituri de ${formatMoney(held, 'RON')} lei, iar contul ${EXPENSES} cheltuieli de ${formatMoney(spent, 'RON')} lei. Diferența favorabilă de curs a anului cuprinde și veniturile financiare aferente creanțelor și datoriilor cu decontare în funcție de cursul unei valute, minus cheltuielile aferente (art. 53 alin. (2) lit. b)): indicați partea lor din ${REVENUE} și din ${EXPENSES}, chiar dacă este zero.`,
              ),
            ]
          : [],
    };
  const [revenue, expenses] = [parseMoney(given.revenue, 'RON'), parseMoney(given.expenses, 'RON')];
  const issues: Issue[] = [];
  if (revenue > (held > 0n ? held : 0n) || expenses > (spent > 0n ? spent : 0n))
    issues.push(
      issue(
        `Sumele indicate depășesc ce au conturile de la începutul anului: ${REVENUE} ${formatMoney(held, 'RON')} lei, ${EXPENSES} ${formatMoney(spent, 'RON')} lei.`,
      ),
    );
  if (quarter && revenue < quarter.excluded)
    issues.push(
      issue(
        `Din contul ${REVENUE} se scad în trimestru ${formatMoney(quarter.excluded, 'RON')} lei în baza lit. i), mai mult decât partea indicată pentru tot anul (${formatMoney(revenue, 'RON')} lei).`,
      ),
    );
  // What the earlier quarters excluded is in their computations: the person who has them compares.
  else if (quarter && held > quarter.revenue && revenue - quarter.excluded < held - quarter.revenue)
    issues.push({
      code: 'MICRO_INDEXED_EARLIER',
      severity: 'ack',
      path: 'indexedDifferences',
      message: `În trimestrele anterioare contul ${REVENUE} a avut venituri de ${formatMoney(held - quarter.revenue, 'RON')} lei, iar partea indicată pentru tot anul lasă pentru ele ${formatMoney(revenue - quarter.excluded, 'RON')} lei: confirmați că aceasta cuprinde tot ce s-a scăzut atunci din baza impozabilă în temeiul art. 53 alin. (1) lit. i).`,
    });
  return { bani: exchange + revenue - expenses, issues };
}
