import { monthEnd, monthStart, type LocalDate, type Month } from '../time';

/** The first day of a VAT period. */
export function vatPeriodStart(period: string): LocalDate {
  const quarter = /^(\d{4})-Q([1-4])$/.exec(period);
  if (quarter)
    return monthStart(
      `${quarter[1]}-${String(Number(quarter[2]) * 3 - 2).padStart(2, '0')}` as Month,
    );
  return monthStart(period as Month);
}

/** The last day of a VAT period. */
export function vatPeriodEnd(period: string): LocalDate {
  const quarter = /^(\d{4})-Q([1-4])$/.exec(period);
  if (quarter)
    return monthEnd(`${quarter[1]}-${String(Number(quarter[2]) * 3).padStart(2, '0')}` as Month);
  return monthEnd(period as Month);
}

/**
 * The period a correction of a tax entry is reported in: its own, or the entry's when that one
 * ends later (a purchase deducted once its invoice was held, art. 301 alin. (2)), so that VAT is
 * never taken back before it was declared.
 */
export function correctionPeriod(own: string, corrected: string | null | undefined): string {
  return corrected && vatPeriodEnd(corrected) > vatPeriodEnd(own) ? corrected : own;
}

const monthsRo = [
  'ianuarie',
  'februarie',
  'martie',
  'aprilie',
  'mai',
  'iunie',
  'iulie',
  'august',
  'septembrie',
  'octombrie',
  'noiembrie',
  'decembrie',
] as const;
const quartersRo = ['I', 'II', 'III', 'IV'] as const;

/** Formats `2026-03` as `martie 2026`, `2026-Q1` as `trimestrul I 2026`, `2026` as `anul 2026`. */
export function periodName(period: string): string {
  const month = /^(\d{4})-(\d{2})$/.exec(period);
  if (month) {
    const index = Number(month[2]) - 1;
    const name = monthsRo[index];
    if (name) return `${name} ${month[1]}`;
  }
  const quarter = /^(\d{4})-Q([1-4])$/.exec(period);
  if (quarter) return `trimestrul ${quartersRo[Number(quarter[2]) - 1]} ${quarter[1]}`;
  if (/^\d{4}$/.test(period)) return `anul ${period}`;
  return period;
}
