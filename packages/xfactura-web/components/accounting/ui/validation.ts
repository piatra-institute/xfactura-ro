import { currencyExponent } from 'xfactura-core/money';
import { formatDate, formatMonth, parseMoney } from '../format';

/**
 * Why a field's value cannot be submitted, in Romanian, or an empty string when it can. The fields
 * attach these messages to the form control they submit, so the browser refuses the form.
 */

const isoMonth = /^\d{4}-(0[1-9]|1[0-2])$/;

/** A month (`YYYY-MM`): its format, its bounds and whether one is required. */
export function monthProblem(
  value: string | null | undefined,
  {
    minValue,
    maxValue,
    isRequired,
  }: { minValue?: string; maxValue?: string; isRequired?: boolean } = {},
) {
  if (!value) return isRequired ? 'Alege luna.' : '';
  if (!isoMonth.test(value)) return 'Luna aleasă nu este o lună validă.';
  const early = !!minValue && value < minValue;
  const late = !!maxValue && value > maxValue;
  if (!early && !late) return '';
  if (minValue && maxValue)
    return `Alege o lună între ${formatMonth(minValue)} și ${formatMonth(maxValue)}.`;
  return early
    ? `Alege o lună începând cu ${formatMonth(minValue!)}.`
    : `Alege o lună până la ${formatMonth(maxValue!)}.`;
}

/** A field's refusal as a screen that addresses the person formally says it. */
export const formally = (problem: string) =>
  problem
    .replace(/^Completează /, 'Completați ')
    .replace(/^Scrie /, 'Scrieți ')
    .replace('verifică ', 'verificați ');

/** An amount as typed: whether it reads as an amount in the currency, and whether one is required. */
export function moneyProblem(
  text: string,
  currency = 'RON',
  isRequired = false,
  /** Whether an amount below zero is refused. */
  nonNegative = false,
) {
  if (!text.trim()) return isRequired ? 'Completează suma.' : '';
  const amount = parseMoney(text, currency);
  if (amount !== null)
    return nonNegative && amount.startsWith('-') ? 'Suma nu poate fi negativă.' : '';
  const digits = currencyExponent(currency);
  return digits === 0
    ? 'Scrie suma ca 1.234, fără zecimale.'
    : digits === 2
      ? 'Scrie suma ca 1.234,56, cu cel mult două zecimale.'
      : `Scrie suma cu cel mult ${digits} zecimale.`;
}

/** A date as people write it: day and month of one or two digits, a four-digit year, dots. */
const typedDate = /^(\d{1,2})\.(\d{1,2})\.(\d{4})$/;

const leap = (year: number) => (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
const monthDays = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
const twoDigits = (value: number) => String(value).padStart(2, '0');

/** Whether a date field's text is written whole, `17.11.2026`, whether or not it is a real day. */
export const writtenWhole = (text: string) => typedDate.test(text.trim());

/** What a date field's text submits: its ISO date (null when empty), or why it cannot. */
export type DateReading = { iso: string | null } | { problem: string };

/**
 * The text of a date field, read: an empty field is no date (refused when one is required); a day
 * written `17.11.2026` or `5.1.2026` that exists in the calendar and lies within the bounds is its
 * ISO date. Anything else is refused as it stands: nothing is completed, expanded or moved to a
 * real day, so `17.11`, `17112026`, `17.11.26`, a pasted `2026-11-17` and `31.02.2026` are refused.
 */
export function readDate(
  text: string,
  {
    minValue,
    maxValue,
    isRequired,
  }: { minValue?: string; maxValue?: string; isRequired?: boolean } = {},
): DateReading {
  const typed = text.trim();
  if (!typed) return isRequired ? { problem: 'Completează data.' } : { iso: null };
  const match = typedDate.exec(typed);
  if (!match) return { problem: 'Scrie data ca 17.11.2026.' };
  const day = Number(match[1]);
  const month = Number(match[2]);
  const year = Number(match[3]);
  const last = month === 2 && leap(year) ? 29 : monthDays[month - 1];
  if (year < 1 || last === undefined || day < 1 || day > last)
    return { problem: 'Ziua scrisă nu există în calendar; verifică data.' };
  const iso = `${match[3]}-${twoDigits(month)}-${twoDigits(day)}`;
  const outside = dateRangeProblem(iso, { minValue, maxValue });
  return outside ? { problem: outside } : { iso };
}

/** What a person may type between the parts of a date; each is shown as a dot. */
const separator = /^[./\-, ]$/;
/** A date pasted whole: its parts separated by any separator, or its eight digits. */
const pastedParts = /^(\d{1,2})[./\-, ](\d{1,2})[./\-, ](\d{4})$/;
const pastedDigits = /^(\d{2})(\d{2})(\d{4})$/;
/** The text before a dot the field put itself, after a whole day or a whole month. */
const insertedDot = /^(?:\d{2}|\d{1,2}\.\d{2})\.$/;

/** One character typed at the end of a date's text. */
function typeAtEnd(base: string, typed: string) {
  const parts = base.split('.');
  const last = parts.at(-1)!;
  // Still in the day or the month, which a dot closes; the year takes no separator.
  const inDayOrMonth = parts.length <= 2;
  if (/^\d$/.test(typed)) {
    // A digit after a whole day or month opens the next part.
    const text = inDayOrMonth && /^\d{2,}$/.test(last) ? `${base}.${typed}` : base + typed;
    const now = text.split('.');
    return now.length <= 2 && /^\d{2}$/.test(now.at(-1)!) ? `${text}.` : text;
  }
  if (separator.test(typed)) return inDayOrMonth && /^\d+$/.test(last) ? `${base}.` : base;
  return base + typed;
}

/**
 * A date field's text after the person changed it from `previous` to `next`, as the field shows
 * it: what `readDate` then reads is exactly what is on screen. Typed at the end, the field closes
 * a whole day and a whole month with a dot (1, 7, 1, 1, 2, 0, 2, 6 shows `17.11.2026`), a typed
 * `/`, `-`, `,` or space is a dot, and a separator where a dot already stands is not doubled. A
 * day or month of one digit is kept when the person types its dot (`5.1.2026`). Deleting the dot
 * the field put deletes the digit before it too, so deleting never stops on it. A date pasted
 * whole (`17/11/2026`, `17112026`) shows with dots; any other paste (`2026-11-17`) stays as it is,
 * for `readDate` to refuse. An edit anywhere but at the end is left as typed (`atEnd` false), so
 * nothing moves under the caret.
 */
export function formatDateTyping(previous: string, next: string, atEnd = true) {
  if (!atEnd) return next;
  if (next.length < previous.length && previous.startsWith(next))
    return previous.length - next.length === 1 && insertedDot.test(previous)
      ? next.slice(0, -1)
      : next;
  let common = 0;
  while (common < next.length && previous[common] === next[common]) common++;
  const added = next.slice(common);
  if (added.length === 1) return typeAtEnd(next.slice(0, common), added);
  const pasted = next.trim();
  const parts = pastedParts.exec(pasted) ?? pastedDigits.exec(pasted);
  return parts ? `${parts[1]}.${parts[2]}.${parts[3]}` : next;
}

/** A whole date (`YYYY-MM-DD`) against its bounds, with the bounds written as people read them. */
export function dateRangeProblem(
  value: string | null | undefined,
  { minValue, maxValue }: { minValue?: string; maxValue?: string } = {},
) {
  if (!value) return '';
  const early = !!minValue && value < minValue;
  const late = !!maxValue && value > maxValue;
  if (!early && !late) return '';
  if (minValue && maxValue)
    return `Alege o dată între ${formatDate(minValue)} și ${formatDate(maxValue)}.`;
  return early
    ? `Alege o dată începând cu ${formatDate(minValue!)}.`
    : `Alege o dată până la ${formatDate(maxValue!)}.`;
}
