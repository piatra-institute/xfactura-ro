import { profileAt, type Loaded } from 'xfactura-core/kernel';
import { adjustmentCodes } from 'xfactura-core/ro/exempt';
import { ossCode } from 'xfactura-core/ro/oss';
import { regimeCodes } from 'xfactura-core/ro/treatments/vat-registration';
import { vatPeriodStart } from 'xfactura-core/ro/treatments/vat-settlement';
import { vatPeriodStanding } from 'xfactura-core/ro/vat-regularization';
import { addMonths, monthEnd, type LocalDate, type Month } from 'xfactura-core/time';

/** What a change of regime or a year's adjustment declares, whatever the day of its operation. */
const regimeAdjustments: readonly string[] = [
  regimeCodes.late,
  regimeCodes.capitalGoods,
  adjustmentCodes.prorata,
  adjustmentCodes.stock,
];

/** The VAT a period holds on the operations of a range of days: all of it without one. */
export interface HeldRange {
  period: string;
  days: { from: LocalDate; to: LocalDate } | null;
}

/** The periods of the other length that share days with one: a quarter's months, or a month's
 * quarter, of which only the month's own days count. */
function sharing(period: string): HeldRange[] {
  const from = vatPeriodStart(period);
  const month = from.slice(0, 7) as Month;
  if (period.includes('Q'))
    return [0, 1, 2].map((offset) => ({ period: addMonths(month, offset), days: null }));
  return [
    {
      period: `${month.slice(0, 4)}-Q${Math.ceil(Number(month.slice(5, 7)) / 3)}`,
      days: { from, to: monthEnd(month) },
    },
  ];
}

/** What a return filed outside declares: its period, and by its days the operations booked in a
 * period of the other length that is not the company's own and has no return. */
export const declaredRanges = (
  company: Loaded,
  period: string,
  returns: readonly { period: string }[],
): HeldRange[] => [
  { period, days: null },
  ...sharing(period).filter(
    (other) =>
      vatPeriodStanding(company, other.period).standing !== 'own' &&
      !returns.some((row) => row.period === other.period),
  ),
];

/** The chargeable VAT of a period, collected less deducted, as its D300 takes it. */
export function periodVat(
  loaded: Loaded,
  { period, days }: HeldRange,
  late: readonly { from: string; until: string }[],
) {
  let sum = 0n;
  for (const entry of loaded.taxLedger.get(`VAT|${period}`)?.entries ?? []) {
    if (entry.exigibility === null || entry.code === ossCode) continue;
    if (days && (entry.taxPoint < days.from || entry.taxPoint > days.to)) continue;
    // Outside the normal regime's days, or in a range a late registration declares.
    if (
      !regimeAdjustments.includes(entry.code) &&
      (profileAt(loaded, 'vat.status', entry.taxPoint) !== 'normal_vat' ||
        late.some((range) => entry.taxPoint >= range.from && entry.taxPoint <= range.until))
    )
      continue;
    sum += entry.direction === 'output' ? entry.taxBani : -entry.deductibleBani;
  }
  return sum;
}
