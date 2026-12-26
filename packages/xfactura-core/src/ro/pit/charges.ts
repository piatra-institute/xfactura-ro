import { supplierAccount } from '../chart';
import type { LedgerEntry, LedgerLine } from './journal';
import { counterFlow, prorate } from './journal';

/*
 * What each debt of one purchase is for, when its entry owes several: the supplier on 404 for
 * fixed assets and on 401 for the rest of the same invoice, the customs authority on 446 for an
 * import's duties and VAT. A payment of one takes the nature of its own part alone, so the
 * payments of all of them add up to what the entry booked, once.
 */

const sum = (values: readonly bigint[]) => values.reduce((total, value) => total + value, 0n);
const synthetic = (account: string) => account.split('.')[0]!;

/** The lines the item's debt is for, each with its part of the line's flow (money in positive).
 * An entry with no other such debt gives all its other lines whole. */
export function chargedTo(entry: LedgerEntry, itemId: string): [LedgerLine, bigint][] {
  const others = entry.lines.filter((line) => line.openItem !== itemId);
  const whole = others.map((line): [LedgerLine, bigint] => [line, counterFlow(line)]);
  const debts = new Map<string, bigint>();
  for (const line of entry.lines)
    if (line.openItem && /^(401|404|446)/.test(line.account)) {
      const account = synthetic(line.account);
      debts.set(account, (debts.get(account) ?? 0n) + counterFlow(line));
    }
  const own = entry.lines.find((line) => line.openItem === itemId);
  if (!own || debts.size < 2 || !debts.has(synthetic(own.account))) return whole;

  const content = whole.filter(([line]) => !(line.openItem && /^(401|404|446)/.test(line.account)));
  const vat = content.filter(([line]) => line.account.startsWith('442'));
  // VAT the buyer assesses itself comes with the goods; VAT paid at customs is the authority's.
  const selfAssessed = vat.some(([line]) => line.account.startsWith('4427'));
  const suppliers = [...debts.keys()].filter((account) => account !== '446');
  const groups = suppliers.map((account) => {
    const lines = content.filter(
      ([line]) =>
        !line.account.startsWith('442') &&
        (suppliers.length === 1 || supplierAccount(line.account) === account),
    );
    // What entered the goods' cost beside their price: duties, VAT not deducted.
    const beside = sum(lines.map(([, flow]) => flow)) + debts.get(account)!;
    return { account, lines, beside };
  });
  const share = (total: bigint, weights: readonly bigint[]) =>
    sum(weights) === 0n ? weights.map(() => 0n) : prorate(total, weights);
  const parted = (lines: readonly [LedgerLine, bigint][], total: bigint) =>
    share(
      total,
      lines.map(([, flow]) => flow),
    ).map((flow, index): [LedgerLine, bigint] => [lines[index]![0], flow]);
  const vatTotal = sum(vat.map(([, flow]) => flow));
  const customs = -(debts.get('446') ?? 0n) - (selfAssessed ? 0n : vatTotal);
  const atCustoms = share(
    customs,
    groups.map((group) => group.beside),
  );
  if (synthetic(own.account) === '446')
    return [
      ...groups.flatMap((group, index) => parted(group.lines, atCustoms[index]!)),
      ...(selfAssessed ? [] : vat),
    ];
  const index = suppliers.indexOf(synthetic(own.account));
  const group = groups[index]!;
  const goods = sum(group.lines.map(([, flow]) => flow)) - atCustoms[index]!;
  const debt = debts.get(group.account)!;
  const paid = sum(suppliers.map((account) => debts.get(account)!));
  return [
    ...parted(group.lines, goods),
    ...(!selfAssessed
      ? []
      : vatTotal !== 0n
        ? parted(vat, -debt - goods)
        : vat.map(([line, flow]): [LedgerLine, bigint] => [line, (flow * debt) / paid])),
  ];
}
