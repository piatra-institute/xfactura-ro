/*
 * The run's records keep no personal numeric code (CNP): every record the month driver writes
 * under `--out`, and its stdout, pass through `redactCnps` first. Two layers:
 *
 * - the codes the driver itself read as a person's or found holding a CNP (`MonthRun.cnpCodes`:
 *   SAGA's tax code and SAF-T id as written, and the bare CNP) are replaced by the marker
 *   wherever they stand, as they are and not by a pattern;
 * - every run of digits that white space (tabs and no-break spaces included), dots or hyphens
 *   join, in any number, as `cnpOfCode` reads a code, is searched for valid CNPs: in an
 *   identifier field (`identifierKeys`, or a citation of one) every window of thirteen digits,
 *   even inside a longer number such as SAGA's fifteen-digit SAF-T id; in any other text, keys
 *   included, only a window that starts and ends where a group of digits does, so that a longer
 *   number (an invoice's, an IBAN's digits) keeps its digits.
 *
 * The engine's own store keeps the evidence as the product does (`engine/`, a private folder).
 */
import { isValidCnp } from 'xfactura-core/ro/identifiers';

/** What a CNP is replaced with in the records. */
export const cnpMarker = '[CNP omis]';

/** Digits joined by any run of white space, dots or hyphens. */
const digitRun = /\d+(?:[\s.-]+\d+)*/g;

/** Fields that hold a partner's identifier, or a code SAGA's partner code is copied into. */
const identifierKeys = new Set([
  'taxId',
  'printedTaxId',
  'saftId',
  'cnp',
  'registrationNumber',
  'partnerCode',
  'customerId',
  'supplierId',
]);
/** A key naming an identifier field, or a citation of one (`customer.taxId`). */
const identifierKey = (key: string) => identifierKeys.has(key.split('.').at(-1)!);

const isDigit = (character: string | undefined) => character !== undefined && /\d/.test(character);

/**
 * The windows of thirteen of a run's digits that pass a CNP's check digit, anywhere in the run
 * (`inside`) or only those that start and end a group: each with where it starts and ends.
 */
function windowsOf(run: string, inside: boolean) {
  const at: number[] = [];
  for (let index = 0; index < run.length; index++) if (isDigit(run[index])) at.push(index);
  const found: { cnp: string; start: number; end: number }[] = [];
  for (let first = 0; first + 13 <= at.length; first++) {
    const start = at[first]!;
    const end = at[first + 12]! + 1;
    if (!inside && (isDigit(run[start - 1]) || isDigit(run[end]))) continue;
    const cnp = at
      .slice(first, first + 13)
      .map((index) => run[index])
      .join('');
    if (isValidCnp(cnp)) found.push({ cnp, start, end });
  }
  return found;
}

/** The valid CNPs a code holds, each once: any window of thirteen digits of it, as above. */
export function cnpsIn(code: string): string[] {
  const runs = code.match(digitRun) ?? [];
  return [...new Set(runs.flatMap((run) => windowsOf(run, true).map(({ cnp }) => cnp)))];
}

/** The run with each of its valid CNPs (`windowsOf`) replaced by the marker. */
function redactRun(run: string, inside: boolean): string {
  const ranges: [number, number][] = [];
  for (const { start, end } of windowsOf(run, inside)) {
    const last = ranges.at(-1);
    if (last && start <= last[1]) last[1] = end;
    else ranges.push([start, end]);
  }
  let result = '';
  let from = 0;
  for (const [start, end] of ranges) {
    result += run.slice(from, start) + cnpMarker;
    from = end;
  }
  return result + run.slice(from);
}

/**
 * The text with every valid CNP in it replaced by the marker: first each of `codes` as it is
 * written, then each run of digits as above, any window of it in an identifier field (`inside`).
 */
export function redactCnpText(text: string, inside = false, codes: readonly string[] = []): string {
  let result = text;
  for (const code of codes) result = result.split(code).join(cnpMarker);
  return result.replace(digitRun, (run) => redactRun(run, inside));
}

/** A JSON value with every string in it, keys included, redacted; `codes` as `redactCnpText`. */
export function redactCnps<T>(value: T, codes: readonly string[] = []): T {
  // The longest first, so that no code is cut by a shorter one it holds.
  const known = [...new Set(codes.filter((code) => code.trim()))].sort(
    (a, b) => b.length - a.length || (a < b ? -1 : 1),
  );
  const walk = (item: unknown, inside: boolean): unknown => {
    if (typeof item === 'string') return redactCnpText(item, inside, known);
    if (Array.isArray(item)) return item.map((inner) => walk(inner, inside));
    if (item && typeof item === 'object')
      return Object.fromEntries(
        Object.entries(item).map(([key, inner]) => [
          redactCnpText(key, false, known),
          walk(inner, inside || identifierKey(key)),
        ]),
      );
    return item;
  };
  return walk(value, false) as T;
}
