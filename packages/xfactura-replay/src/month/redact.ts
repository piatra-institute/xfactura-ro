/*
 * The run's records keep no personal numeric code (CNP): every record the month driver writes
 * under `--out`, and its stdout, pass through `redactCnps` first. Two layers:
 *
 * - the codes the driver itself read as a person's or found holding a CNP (`MonthRun.cnpCodes`:
 *   SAGA's tax code and SAF-T id as written, and the bare CNP; `cnpsIn` reads each code as an
 *   identifier field is read below) are replaced by the marker wherever they stand, as they are
 *   and not by a pattern, and so is each CNP they hold however a text writes it, with any run of
 *   characters that are neither letters nor digits between any two of its digits, free text
 *   included (`knownCnp`);
 * - every run of digits that white space (tabs, no-break spaces and line breaks included), dots
 *   or hyphens join, in any number, as `cnpOfCode` reads a code, or invisible format characters
 *   (Unicode `Cf`: a zero-width space, a soft hyphen), is searched for valid CNPs. In an
 *   identifier field (`identifierKeys`, or a citation of one) a code is one number whichever of
 *   these separates its groups, mixed, and so is any other character that is neither a letter nor
 *   a digit (`codeSeparator`: a slash, a dash, an underscore, a comma, parentheses); every window
 *   of thirteen of its digits counts, even inside a longer number such as SAGA's fifteen-digit
 *   SAF-T id. In any other text, keys included, only a window that starts and ends where a group
 *   of digits does: digits written together in a longer number (a fourteen-digit reference, a
 *   Romanian IBAN's) keep their place, while whole groups that make thirteen digits passing the
 *   check digit are masked even inside a longer number (`FV-1800101400016-2`,
 *   `1800101400016/2026`, the last groups of a 21-character IBAN printed in fours).
 *
 * The engine's own store keeps the evidence as the product does (`engine/`, a private folder).
 */
import { isValidCnp } from 'xfactura-core/ro/identifiers';

/** What a CNP is replaced with in the records. */
export const cnpMarker = '[CNP omis]';

/** Digits joined by any run of white space, dots, hyphens or invisible format characters
 * (Unicode `Cf`: a zero-width space, a soft hyphen). */
const digitRun = /\d+(?:[\s.\-\p{Cf}]+\d+)*/gu;
/**
 * What a code may write between two of its digits: any character that is neither a letter nor a
 * digit (white space, dots, hyphens, slashes, other dashes and the minus sign, underscores,
 * commas, parentheses, invisible format characters).
 */
const codeSeparator = String.raw`[^\p{L}\d]`;
/** Digits of a code joined by any run of `codeSeparator`: `1800/1014/00016`, `1800 – 1014 – 00016`. */
const codeRun = new RegExp(String.raw`\d+(?:${codeSeparator}+\d+)*`, 'gu');
/**
 * A CNP the records must not show, however a text writes it: its digits with any run of
 * `codeSeparator` between any two of them, wherever it stands (`Ion Sintetic 1800/1014/00016`),
 * wider than the engine's `knownSpans` (`kernel/personal.ts`), which reads only white space, dots
 * and hyphens.
 */
const knownCnp = (cnp: string) => new RegExp([...cnp].join(`${codeSeparator}*`), 'gu');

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

/** The valid CNPs a code holds, each once: any window of thirteen digits of a run of it
 * (`codeRun`), as in an identifier field. */
export function cnpsIn(code: string): string[] {
  const runs = code.match(codeRun) ?? [];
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

type Known = { written: string[]; cnps: RegExp[] };

/** The codes the records must not show, the longest first so that no code is cut by a shorter one
 * it holds, and the CNPs they hold (`cnpsIn`) as `knownCnp` reads them. */
function knownOf(codes: readonly string[]): Known {
  const written = [...new Set(codes.filter((code) => code.trim()))].sort(
    (a, b) => b.length - a.length || (a < b ? -1 : 1),
  );
  return { written, cnps: [...new Set(written.flatMap(cnpsIn))].map(knownCnp) };
}

/** `redactCnpText` with the codes read once (`knownOf`). */
function redactKnown(text: string, inside: boolean, known: Known): string {
  let result = text;
  for (const code of known.written) result = result.split(code).join(cnpMarker);
  for (const cnp of known.cnps) result = result.replace(cnp, cnpMarker);
  return result.replace(inside ? codeRun : digitRun, (run) => redactRun(run, inside));
}

/**
 * The text with every valid CNP in it replaced by the marker: first each of `codes` as it is
 * written, then each CNP they hold however it is written (`knownCnp`), then each run of digits as
 * above; in an identifier field (`inside`), each run of a code (`codeRun`) and any window of it.
 */
export function redactCnpText(text: string, inside = false, codes: readonly string[] = []): string {
  return redactKnown(text, inside, knownOf(codes));
}

/** A JSON value with every string in it, keys included, redacted; `codes` as `redactCnpText`. */
export function redactCnps<T>(value: T, codes: readonly string[] = []): T {
  const known = knownOf(codes);
  const walk = (item: unknown, inside: boolean): unknown => {
    if (typeof item === 'string') return redactKnown(item, inside, known);
    if (Array.isArray(item)) return item.map((inner) => walk(inner, inside));
    if (item && typeof item === 'object')
      return Object.fromEntries(
        Object.entries(item).map(([key, inner]) => [
          redactKnown(key, false, known),
          walk(inner, inside || identifierKey(key)),
        ]),
      );
    return item;
  };
  return walk(value, false) as T;
}
