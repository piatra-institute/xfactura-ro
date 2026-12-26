import { folded } from '../templates/templates';

/*
 * What earlier bookings say about a new one. They decide only when at least two of them agree,
 * none says otherwise, and the new amount is of their size; anything less is offered to a person.
 */

/** How movements alike were booked. */
export interface Precedent {
  /** The accounts that took a whole movement, the latest first. */
  accounts: readonly string[];
  /** At least two bookings, all on one account. */
  agreed: boolean;
  least: bigint;
  most: bigint;
}

/** One booked movement: its key (`precedentKey`), the one account that took it, null when it was
 * split, settled something or opened a debt, and its amount. */
export interface BookedMovement {
  key: string;
  account: string | null;
  minor: bigint;
}

/** The precedents of booked movements, given oldest first. */
export function precedentsOf(booked: readonly BookedMovement[]): Map<string, Precedent> {
  const alike = new Map<string, BookedMovement[]>();
  for (const item of booked) alike.set(item.key, [...(alike.get(item.key) ?? []), item]);
  return new Map(
    [...alike].map(([key, items]) => {
      const accounts = [
        ...new Set([...items].reverse().flatMap((item) => (item.account ? [item.account] : []))),
      ];
      const amounts = items.map((item) => item.minor);
      return [
        key,
        {
          accounts,
          agreed: items.length >= 2 && accounts.length === 1 && items.every((item) => item.account),
          least: amounts.reduce((a, b) => (b < a ? b : a)),
          most: amounts.reduce((a, b) => (b > a ? b : a)),
        },
      ];
    }),
  );
}

/** Whether an amount is of the size of the earlier ones: from half the least to twice the most. */
export const comparable = (amount: bigint, seen: { least: bigint; most: bigint }) =>
  amount * 2n >= seen.least && amount <= seen.most * 2n;

/** Words that say nothing about what was bought. */
const generic = new Set(
  'servicii serviciu servicii prestate prestari produse produs marfa marfuri contract conform factura facturii luna lunii lunar lunara perioada anul client cod buc bucati nota comanda pentru ianuarie februarie martie aprilie iunie iulie august septembrie octombrie noiembrie decembrie'.split(
    ' ',
  ),
);
const wordsOf = (description: string) =>
  folded(description)
    .split(/[^a-z]+/)
    .filter((word) => word.length >= 4 && !generic.has(word));

/** Whether every line of a new invoice is described like one of the earlier: they share a word that
 * says what it is. A line that says nothing (`Servicii conform contract`) is like no other. */
export function describedAlike(lines: readonly string[], earlier: readonly string[]) {
  const known = new Set(earlier.flatMap(wordsOf));
  return lines.length > 0 && lines.every((line) => wordsOf(line).some((word) => known.has(word)));
}

/** Whether two invoices are described in the very same words that say something, however their
 * months and numbers differ: what one answer about the first decides for the second. */
export function describedSame(lines: readonly string[], earlier: readonly string[]) {
  const said = (items: readonly string[]) => [...new Set(items.flatMap(wordsOf))].sort().join(' ');
  return (
    lines.length > 0 && lines.every((line) => wordsOf(line).length) && said(lines) === said(earlier)
  );
}

/** Whether an amount is within a tenth of an earlier one. */
export const close = (amount: bigint, seen: bigint) =>
  (amount > seen ? amount - seen : seen - amount) * 10n <= seen;
