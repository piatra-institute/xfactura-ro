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
