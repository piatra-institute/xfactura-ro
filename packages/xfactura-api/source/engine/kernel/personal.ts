import { normalizedNumber } from 'xfactura-core/documents/schemas';
import { requireCondition } from 'xfactura-core/errors';
import type { DataClass } from 'xfactura-core/kernel';
import { formatMoney, parseMoney } from 'xfactura-core/money';
import { cnpOfCode, cnpSeparator, isValidCnp } from 'xfactura-core/ro/identifiers';

/*
 * Personal data in what a caller reads. CNPs are sealed at rest and opened only into the files
 * that must carry them (returns, a B2C invoice); a person's pay is in the books on the personnel
 * accounts. A reader who may not read the `personal` class sees no CNP, and one who may not read
 * `payroll` and `personal` sees no amount on a personnel account tied to a person.
 */

/** What a CNP becomes for a reader who may not read personal data, as `sales.preview` writes a
 * B2C buyer's: 13 asterisks. */
export const cnpMask = '*************';

/** The classes a person's pay belongs to: who earned, was withheld or is owed what. */
export const payClasses: readonly DataClass[] = ['payroll', 'personal'];

/** Fields that hold a party's identifier, where a CNP is masked whole. */
const identifierKeys = new Set([
  'taxId',
  'legalId',
  'vatId',
  'buyerTaxId',
  'cnp',
  'careCnp',
  'counterpartyTaxId',
  'supplierTaxId',
  'customerTaxId',
  // A partner's other identifiers in its invoicing details (BT-46, BT-32).
  'identifier',
  'taxRegistrationId',
]);

const isCnp = (text: string) => cnpOfCode(text) !== null;
const thirteen = /(?<!\d)[1-9]\d{12}(?!\d)/g;
const digitsOf = (run: string) => run.replace(/\D/g, '');

/** What ends a line (U+2028 and U+2029 are Unicode's line and paragraph separators). */
const lineBreak = String.raw`[\n\r\v\f\u2028\u2029]`;
/**
 * What a text may print between two digits of a CNP: what a code may write between them and
 * `cnpOfCode` reads past (`cnpSeparator`: spaces, tabs, no-break spaces, dots, hyphens, in any
 * number), on one line. Numbers on two lines are two numbers.
 */
const gap = `(?:(?!${lineBreak})${cnpSeparator})*`;
/**
 * Thirteen digits as a CNP is printed, together or in groups (`1800 1014 00016`,
 * `1800 - 1014 - 00016`, `1800..1014..00016`), that no digit touches on either side: a zero-width
 * match where each starts, its digits captured, so that every start is tried, even one inside
 * thirteen digits that failed the check digit.
 */
const windows = new RegExp(String.raw`(?<!\d)(?=([1-9](?:${gap}\d){12})(?!\d))`, 'g');

type Span = [start: number, end: number];

/**
 * The groupings a text writes a CNP in, as the sizes of its groups of digits: together; by its
 * fields, sex and century, birth date, then county, serial and check digit (`1 800101 400016`,
 * `1800101 400016`, `1 80 01 01 40 001 6`); in groups of four, as an invoice may print it
 * (`1800 1014 00016`); in thousands, as a spreadsheet formats a number (`1.800.101.400.016`), or
 * from the left (`180 010 140 0016`); every digit apart, as a form's boxes give it. Thirteen digits
 * grouped otherwise are numbers side by side: two phone numbers one space joins
 * (`0721 123 456 0744 987 654`) hold thirteen in groups of 3, 3, 4 and 3 that pass the check digit
 * one time in eleven.
 */
const cnpGroupings = new Set([
  '13',
  '1 6 6',
  '7 6',
  '1 2 2 2 2 3 1',
  '4 4 5',
  '1 3 3 3 3',
  '3 3 3 4',
  '1 '.repeat(12) + '1',
]);
/** The sizes of a run's groups of digits (`4 4 5`). */
const grouping = (run: string) =>
  run
    .split(/\D+/)
    .map((group) => group.length)
    .join(' ');

/** Whether a CNP's digits hold the birth date of someone who may be alive: its month (4th and 5th
 * digits) 01–12, its day (6th and 7th) 01–31, and no birth in the 1800s (first digit 3 or 4) or in
 * a year still to come (5 or 6). Thirteen digits of some other number pass the check digit one time
 * in eleven, and hold a month and a day about one time in twenty-seven; the century leaves out the
 * article codes (EAN) of most countries, Romania's 594 among them. */
const bornOn = (digits: string) => {
  const sex = digits[0]!;
  const year = Number(digits.slice(1, 3));
  const month = Number(digits.slice(3, 5));
  const day = Number(digits.slice(5, 7));
  if (sex === '3' || sex === '4') return false;
  if ((sex === '5' || sex === '6') && 2000 + year > new Date().getFullYear()) return false;
  return month >= 1 && month <= 12 && day >= 1 && day <= 31;
};

/** A `CNP` label that ends where a number starts (`CNP`, `CNP:`, `C.N.P.`, `(CNP: `, any case). */
const labelBefore = /(?<![\p{L}\d])C\.?\s*N\.?\s*P\.?\s*[:–-]?\s*$/iu;
const labelled = (text: string, start: number) =>
  labelBefore.test(text.slice(Math.max(0, start - 24), start));

/**
 * How thirteen digits that pass a CNP's check digit are read as one. In a `text` (a citation, a
 * message, a name, a person's or a company's), after a `CNP` label in any grouping, or else in a
 * grouping a CNP is written in (`cnpGroupings`) and holding a birth date (`bornOn`): a text may
 * print numbers side by side. A `code` is one number, whatever separates its groups.
 */
type Reading = 'text' | 'code';

/** Where a text prints thirteen digits that pass a CNP's check digit (`windows`), each apart, read
 * as `reading` says. */
function validWindows(text: string, reading: Reading = 'text'): Span[] {
  return [...text.matchAll(windows)]
    .filter((match) => {
      const run = match[1]!;
      const digits = digitsOf(run);
      if (!isValidCnp(digits)) return false;
      if (reading === 'code' || labelled(text, match.index)) return true;
      return cnpGroupings.has(grouping(run)) && bornOn(digits);
    })
    .map((match) => [match.index, match.index + match[1]!.length]);
}

/** Whether a text has fewer than the thirteen digits any CNP needs, however written: nothing in it
 * to mask, and nothing to read. */
function fewDigits(text: string) {
  let count = 0;
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    if (code >= 48 && code <= 57 && ++count === 13) return false;
  }
  return true;
}

/** Thirteen digits starting anywhere, with anything a code may write between them
 * (`cnpSeparator`, line breaks included): a zero-width match at each start, the run captured. */
const digitRun = new RegExp(String.raw`(?=(\d(?:${cnpSeparator}*\d){12}))`, 'g');

/** Where a text prints these CNPs, known to be its record's: the digits, with anything a code may
 * write between them (`cnpSeparator`, line breaks included), wherever they stand. One pass over the
 * text, however many are known; nothing of them is kept past the call. */
function knownSpans(text: string, known: readonly string[]): Span[] {
  if (!known.length || fewDigits(text)) return [];
  const cnps = new Set(known);
  const spans: Span[] = [];
  for (const match of text.matchAll(digitRun))
    if (cnps.has(digitsOf(match[1]!))) spans.push([match.index, match.index + match[1]!.length]);
  return spans;
}

/** Spans in order, those that overlap joined. */
function joined(spans: Span[]): Span[] {
  const sorted = [...spans].sort((a, b) => a[0] - b[0]);
  const result: Span[] = [];
  for (const [start, end] of sorted) {
    const last = result.at(-1);
    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else result.push([start, end]);
  }
  return result;
}

/** A UUID, whose digits are no one's: one in a few thousand reads as a CNP across its last hyphen.
 * It stands apart: with a digit more at either end it is no id, and may end in a CNP. */
const uuid = /(?<![0-9a-f])[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}(?![0-9a-f])/gi;
/** A text with the digits of its ids blanked, every other character where it was. */
const withoutIds = (text: string) =>
  text.length < 36 ? text : text.replace(uuid, (id) => 'x'.repeat(id.length));

/** Where a text prints a CNP: known, or passing the check digit as `reading` reads it. */
const cnpSpans = (text: string, known: readonly string[] = [], reading: Reading = 'text') =>
  joined([...validWindows(text, reading), ...knownSpans(text, known)]);

/** A text with these spans written as `by`. */
function replaced(text: string, spans: Span[], by: string) {
  if (!spans.length) return text;
  let shown = '';
  let at = 0;
  for (const [start, end] of spans) {
    shown += text.slice(at, start) + by;
    at = end;
  }
  return shown + text.slice(at);
}

/** Whether thirteen digits may be a person's CNP: they pass its check digit and hold a birth date,
 * as every person's does. */
const maybeCnp = (digits: string) => isValidCnp(digits) && bornOn(digits);

/** A subfield's number as a bank writes it in an MT940 field 86 (`~33`, `+33`, `?33`), a line's
 * break inside it included. */
const subfield = String.raw`[~+?]\s?(?:0\s?0|1\s?0|[23]\s?\d|6\s?[0-3])`;
/** Thirteen digits that one subfield's number or one white space splits, or that a subfield's
 * number runs into; no digit touches them otherwise, nor are they part of an amount. */
const acrossSubfields = new RegExp(
  String.raw`(?:(?<!\d|\d[.,])|(?<=${subfield}))(?=([1-9]\d*(?:\s?${subfield}\s?|\s)\d+|[1-9]\d{12})(?![.,]?\d))`,
  'g',
);

const twoLines = new RegExp(String.raw`^\d+${lineBreak}\d+$`);

/** Where a bank's text prints a CNP its subfields split or run into (`180010140~330016`,
 * `+331800101400016`, and `180010140 0016` once the subfields are joined), which `validWindows`
 * reads as other numbers: thirteen digits that may be a person's (`maybeCnp`). A line's break alone
 * joins them only in a bank's own text (`bank`), whose lines break at a width; elsewhere numbers on
 * two lines are two numbers. */
function subfieldSpans(text: string, bank: boolean): Span[] {
  return [...text.matchAll(acrossSubfields)].flatMap((match): Span[] => {
    const run = match[1]!;
    if (!bank && twoLines.test(run)) return [];
    const digits = digitsOf(run.replace(new RegExp(subfield), ''));
    return digits.length === 13 && maybeCnp(digits)
      ? [[match.index, match.index + run.length]]
      : [];
  });
}

/**
 * A text with its CNPs masked: thirteen digits on one line that pass a CNP's check digit, together
 * or in a grouping a CNP is written in, or after a `CNP` label (`validWindows`), or split by a bank's
 * subfield or one white space (`subfieldSpans`; `bank`, a text that may be a bank's own), and the
 * `known` CNPs of its record however written and wherever they stand, inside a longer number too;
 * with `digits`, every run of 13 digits together too (a validator's message may quote one that
 * fails it). Other thirteen digits inside a longer number are left: an IBAN, an invoice's number
 * or a 15-digit identifier is no CNP, and one in eleven of its windows would pass the check digit
 * by chance.
 */
export function maskCnpText(
  text: string,
  digits = false,
  known: readonly string[] = [],
  bank = false,
) {
  if (fewDigits(text)) return text;
  const shown = digits ? text.replace(thirteen, cnpMask) : text;
  const read = withoutIds(shown);
  return replaced(shown, joined([...cnpSpans(read, known), ...subfieldSpans(read, bank)]), cnpMask);
}

/** A file's name as a caller reads it: whole to one who may read `personal` data, else with the
 * CNPs it prints masked. Whatever quotes a file's name gives it so. */
export const shownFilename = (filename: string, personal: boolean) =>
  personal ? filename : maskCnpText(filename);

/** Thirteen digits on one line, starting anywhere, inside a longer number too: a zero-width match
 * at each start, its digits captured. */
const anywhere = new RegExp(String.raw`(?=([1-9](?:${gap}\d){12}))`, 'g');

/** The thirteen digits on one line these texts print anywhere, inside a longer number too, that
 * may be a person's CNP (`maybeCnp`), each once: the candidates for a record's people's CNPs. One
 * window of a longer number in eleven passes the check digit, one in about three hundred also
 * holds a birth date. */
export function cnpCandidates(texts: readonly string[]): string[] {
  const found = new Set<string>();
  for (const text of new Set(texts))
    if (!fewDigits(text))
      for (const match of withoutIds(text).matchAll(anywhere)) {
        const digits = digitsOf(match[1]!);
        if (maybeCnp(digits)) found.add(digits);
      }
  return [...found];
}

/** Whether a text prints, anywhere, thirteen digits that may be a person's CNP (`maybeCnp`):
 * whether its record's people are worth looking up (`cnpsOfPeople`). It stops at the first. */
export function mayHoldCnp(text: string) {
  if (fewDigits(text)) return false;
  for (const match of text.matchAll(anywhere)) if (maybeCnp(digitsOf(match[1]!))) return true;
  return false;
}

/** Whether what a caller asks about (a proposal's subject, a document number to look for) may name
 * a person by CNP (`mayHoldCnp`), the ids in it aside. A caller who may not read personal data is
 * refused such a question before it is looked up: the answer would tell whether the books hold the
 * CNP. */
export const asksAboutCnp = (text: string) => mayHoldCnp(withoutIds(text));

/** Refuses what only a caller who may read personal data may ask or write, with the reason: an
 * agent's grant, or the person's role. */
export function requirePersonal(personal: boolean, actor: { agentId?: string }, message: string) {
  requireCondition(personal, 'PERSONAL_DATA', message, 403, {
    missing: ['personal'],
    reason: actor.agentId ? 'grant' : 'role',
  });
}

/**
 * The CNPs these texts, one record's, may print of `people`, the individuals the record names
 * (their identities), glued to other digits included (`nr1<CNP>`): every candidate they print
 * (`cnpCandidates`), masked wherever it stands (`maskCnps`, `maskCnpText`). Whoever writes a record
 * may write guesses at a person's CNP in it, so no candidate is told from another: the one masked
 * alone would be the right one. A record that names no individual has none.
 */
export const cnpsOfPeople = (
  texts: readonly string[],
  people: ReadonlySet<string> = new Set(),
): string[] => (people.size ? cnpCandidates(texts) : []);

/** The texts of one record (an entry, a cash row's entry, a bank movement, a position's ref) as a
 * reader without personal data reads them (`maskCnpText`), without what may be the CNPs of the
 * record's `people` (`cnpsOfPeople`). */
export function recordTexts(texts: readonly string[], people: ReadonlySet<string> = new Set()) {
  const known = cnpsOfPeople(texts, people);
  return (text: string) => maskCnpText(text, false, known, true);
}

/** A ref or a reference, a record of its own, as a reader without personal data reads it
 * (`recordTexts`). */
export const maskedRef = (text: string, people: ReadonlySet<string> = new Set()) =>
  recordTexts([text], people)(text);

/** A code is one word: its spaces, line breaks included, separate groups of one number. */
const oneWord = (code: string) => code.replace(/\s+/g, ' ');

/** The CNPs a code holds among its characters, each once: printed together or in groups. */
export function cnpsInCode(code: string) {
  const word = oneWord(code);
  return [
    ...new Set(validWindows(word, 'code').map(([start, end]) => digitsOf(word.slice(start, end)))),
  ];
}

/** A code masked whole when it is a CNP (`cnpOfCode`), else with the CNPs it holds or its record
 * is known by masked; one that holds none, as it is. */
function maskCode(code: string, known: readonly string[]) {
  if (isCnp(code)) return cnpMask;
  const word = oneWord(code);
  const spans = cnpSpans(word, known);
  return spans.length ? replaced(word, spans, cnpMask) : code;
}

/** Whether a code holds a CNP among its characters. */
export const holdsCnp = (code: string) => cnpsInCode(code).length > 0;

/**
 * The person a code names in a source nobody can correct (an e-Factura's XML, the invoicer's
 * export): the CNP the code is (`cnpOfCode`), or else the one CNP it holds among other characters
 * (`1800101400016/2026`). Null when it holds none, or several.
 */
export function cnpNamedBy(code: string): string | null {
  const held = cnpsInCode(code);
  return cnpOfCode(code) ?? (held.length === 1 ? held[0]! : null);
}

/** The CNPs a code names or holds (`cnpOfCode`, `cnpsInCode`): what its record is known by. */
export const cnpsOfCode = (code: string) =>
  [...new Set([cnpOfCode(code), ...cnpsInCode(code)])].filter((cnp) => cnp !== null);

/** A code as a reader without personal data reads it: masked whole when it is a CNP, else with
 * the CNPs it names or holds masked. */
export const maskedCode = (code: string) => maskCode(code, cnpsOfCode(code));

/** What may separate a CNP from the name around it. */
const separators = String.raw`[\s,;:|/–-]*`;
/** A label before a CNP: `CNP`, `CNP:`, `C.N.P.`, any case. */
const label = String.raw`(?:C\.?\s*N\.?\s*P\.?\s*:?\s*)?`;
/** What stands for a CNP found in a name while its label and separators are taken out: a
 * private-use character (U+E000), which no name holds. */
const found = '\uE000';
/** A CNP in a name: in parentheses, or after a separator, each with an optional label. */
const cnpsInName = [
  new RegExp(String.raw`${separators}\(\s*${label}${found}\s*\)`, 'gi'),
  new RegExp(String.raw`${separators}${label}${found}`, 'gi'),
];

/** Whether a name is nothing but a CNP on one line, as a code writes one (`cnpOfCode`: bare, with
 * `RO` or a label, in any groups), whatever its birth date: two numbers on two lines are two. */
const onlyCnp = (name: string) => !new RegExp(lineBreak).test(name.trim()) && isCnp(name);

/**
 * A partner's name without the CNPs an invoice may print in it, with their label and the separator
 * before them: those a text prints (`maskCnpText`: after a `CNP` label, or together or in a CNP's
 * groups holding a birth date) and the `known` CNPs of its code however written, so that
 * `Ion Exemplu, CNP 1800 - 1014 - 00016` is `Ion Exemplu`, `Ion Sintetic ap 2 1800101400016` is
 * `Ion Sintetic ap 2` and a sole trader's `Exemplu Ion PFA 1800101400016` is `Exemplu Ion PFA`. Two
 * phone numbers side by side (`tel. 0721 123 456 0744 987 654`) are no CNP, and stay. A name that
 * is nothing but a CNP on one line (`onlyCnp`) names no one, and nothing is left of it; a name
 * without one is returned as it is.
 */
export function nameWithoutCnps(name: string, known: readonly string[] = []) {
  if (onlyCnp(name)) return '';
  const spans = cnpSpans(name, known);
  if (!spans.length) return name;
  let rest = replaced(name, spans, found);
  for (const pattern of cnpsInName) rest = rest.replace(pattern, '');
  return rest.replace(/^[\s,;:|/–-]+|[\s,;:|/–-]+$/g, '').replace(/\s{2,}/g, ' ');
}

/** The name a partner is recorded under when its source names it by nothing but a CNP and cannot
 * be corrected (an e-Factura's XML, the invoicer's export). */
export const unnamedPerson = 'Persoană fizică';

/** The CNPs a JSON value's identifier fields (`taxId`, `legalId`, `vatId`, …) name or hold. */
export function cnpsIn(value: unknown): string[] {
  const held = new Set<string>();
  const walk = (item: unknown, key?: string) => {
    if (typeof item === 'string') {
      if (key && identifierKeys.has(key)) for (const cnp of cnpsOfCode(item)) held.add(cnp);
    } else if (Array.isArray(item)) for (const element of item) walk(element, key);
    else if (item && typeof item === 'object')
      for (const [name, child] of Object.entries(item as Record<string, unknown>))
        walk(child, name);
  };
  walk(value);
  return [...held];
}

/**
 * Whether an identifier field of a document names a person by CNP. For a Romanian partner,
 * thirteen digits that pass the check digit are one, as the books would record it (`partyFor`).
 * Elsewhere they are also a company's code (Moldova's IDNO, Bosnia's JIB), one in eleven of which
 * passes the check digit: beside another country, or none, they must hold a birth date too, as
 * every person's CNP does (`maybeCnp`), so that a CNP given another country is still one.
 */
export function namesPerson(document: unknown): boolean {
  const walk = (item: unknown, key?: string, country?: unknown): boolean => {
    if (typeof item === 'string')
      return (
        key !== undefined &&
        identifierKeys.has(key) &&
        cnpsOfCode(item).some((cnp) => country === 'RO' || maybeCnp(cnp))
      );
    if (Array.isArray(item)) return item.some((element) => walk(element, key, country));
    if (!item || typeof item !== 'object') return false;
    const party = item as { country?: unknown; address?: { country?: unknown } };
    const own = party.country ?? party.address?.country;
    return Object.entries(item).some(([name, child]) => walk(child, name, own));
  };
  return walk(document);
}

/** The fields whose text finds another document of the books: a document's number, those of the
 * invoices it refers to, and the register a receipt's number continues. */
const identityKeys: ReadonlySet<string> = new Set(['number', 'originalInvoiceNumber', 'register']);

/** Whether a number in a document may be a person's CNP (`asksAboutCnp`), read as documents are
 * matched by it (`normalizedNumber`). Which documents are copies of one another (`groupId`), and
 * which invoice a credit note corrects, would tell whether the books hold one numbered so. */
const numberedByCnp = (document: unknown) =>
  textsOf(document, identityKeys).some((text) => asksAboutCnp(normalizedNumber(text)));

/** The fields of a document that hold a code and no text: an article's (an EAN has thirteen
 * digits), an account's, the format it was read in. */
const codeKeys: ReadonlySet<string> = new Set([
  'code',
  'seller',
  'buyer',
  'payeeIbans',
  'parserVersion',
  'customizationId',
]);
/** The codes known by where they stand, their field's name naming other things elsewhere: a line's
 * own id (BT-126), which some suppliers fill with an article's code; the payee's (BT-60) may be a
 * person's CNP. */
const codePaths: ReadonlySet<string> = new Set(['lines.id']);
/** The fields of a document that hold a text: every other one, a line's description and note, a
 * name, an address, a title, a payment's reference and a citation's text among them. */
export const documentTexts: TextFields = {
  has: (key, path) => !codeKeys.has(key) && !(path !== undefined && codePaths.has(path)),
};

/** Whether a text of a document prints a CNP, as a reader without personal data would find it
 * masked (`maskCnpText`): what is refused at recording is what is masked in a read. */
export const printsCnp = (document: unknown) =>
  textsOf(document, documentTexts).some((text) => maskCnpText(text) !== text);

/** Whether a document is refused to a caller who may not read personal data (`refuseNamedCnp`). */
export const holdsNamedCnp = (document: unknown) =>
  namesPerson(document) || numberedByCnp(document) || printsCnp(document);

/**
 * Refuses a document that names a person by CNP, whose number may be one or whose texts print one,
 * from a caller who may not read personal data, before anything about it is looked up and in the
 * same words whether the books know the person or not. The CNP is what the caller sent, so it may
 * be a guess, and once recorded the books would answer it: beside the name they hold, but also in
 * what they compute of each partner (whether a D406 can be prepared, which copies are one
 * document, what a question offers).
 */
export function refuseNamedCnp(personal: boolean, actor: { agentId?: string }, document: unknown) {
  if (personal) return;
  requirePersonal(
    !namesPerson(document),
    actor,
    'În acest document, o persoană fizică este identificată prin CNP. Documentul poate fi înregistrat doar de cineva cu acces la datele personale.',
  );
  requirePersonal(
    !numberedByCnp(document),
    actor,
    'În acest document, un număr conține 13 cifre care pot fi un CNP. Documentul poate fi înregistrat doar de cineva cu acces la datele personale.',
  );
  requirePersonal(
    !printsCnp(document),
    actor,
    'În acest document, un text conține 13 cifre care pot fi un CNP. Documentul poate fi înregistrat doar de cineva cu acces la datele personale.',
  );
}

/** The fields that hold a document's number, which a supplier may write a CNP in. */
const documentNumberKeys = ['number', 'documentNumber', 'document'];

/** Which fields hold a text, by name: a set of them, or all but some (`documentTexts`), which may
 * also go by the path from the value's root, its names joined by dots, lists adding none. */
type TextFields = { has(key: string, path?: string): boolean };
const pathOf = (path: string | undefined, name: string) =>
  path === undefined ? name : `${path}.${name}`;

/** The fields a JSON value writes a text in: a citation's or a message's text, a party's name, a
 * document's number, a line's description and note, the goods a register names, a proposal's
 * subject, which holds what a person typed. */
const textKeys: ReadonlySet<string> = new Set([
  'text',
  'message',
  'detail',
  'name',
  'subject',
  'description',
  'note',
  'goods',
  ...documentNumberKeys,
]);

/** The fields of an entry, a proposal's effect or its input, or a bank movement, that hold a text
 * a person typed or a bank wrote: a description, a reference, an explanation's summary, a line's
 * memo, a position's ref, a movement's counterparty. */
export const entryTextKeys: ReadonlySet<string> = new Set([
  ...textKeys,
  'reference',
  'summary',
  'memo',
  'ref',
  'newItem',
  'counterparty',
  'reason',
  'costCenter',
  'project',
  // What a question asks and offers, which may quote a document's number.
  'question',
  'label',
]);

/** The strings a JSON value holds under these keys (`entryTextKeys`), at any depth: its texts, not
 * its ids (a UUID may hold thirteen digits passing the check digit). */
export function textsOf(value: unknown, keys: TextFields = entryTextKeys): string[] {
  const found: string[] = [];
  const walk = (item: unknown, key?: string, path?: string) => {
    if (typeof item === 'string') {
      if (key !== undefined && keys.has(key, path)) found.push(item);
    } else if (Array.isArray(item)) for (const element of item) walk(element, key, path);
    else if (item && typeof item === 'object')
      for (const [name, child] of Object.entries(item as Record<string, unknown>))
        walk(child, name, pathOf(path, name));
  };
  walk(value);
  return found;
}

/**
 * A JSON value with every CNP masked. The CNPs its identifier fields name or hold, and the
 * `known` ones of its record (a document's body for its citations and checks, the individuals
 * an entry names, `cnpsOfPeople`), are masked however written wherever they stand: an identifier
 * field that is one is masked whole. Any other CNP is masked in an identifier field and in a text
 * (`texts`: by default a citation's or a message's text, a party's name or a document's number,
 * which an invoice may print it beside) as a text is read (`maskCnpText`). Thirteen digits elsewhere (an article's
 * EAN) are left as they are.
 */
export function maskCnps<T>(
  value: T,
  known: readonly string[] = [],
  texts: TextFields = textKeys,
): T {
  const cnps = [...new Set([...known, ...cnpsIn(value)])];
  // Wider texts than a document's (an entry's, an item's: `entryTextKeys`) carry a bank movement's
  // as the bank wrote it.
  const bank = texts !== textKeys && texts !== documentTexts;
  // A text the value repeats (a general entry's ref, in its line and its new item) is read once.
  const read = new Map<string, string>();
  const text = (item: string) => {
    let shown = read.get(item);
    if (shown === undefined) read.set(item, (shown = maskCnpText(item, false, cnps, bank)));
    return shown;
  };
  const walk = (item: unknown, key?: string, path?: string): unknown => {
    if (typeof item === 'string')
      return key && identifierKeys.has(key)
        ? maskCode(item, cnps)
        : key && texts.has(key, path)
          ? text(item)
          : cnps.length
            ? replaced(item, joined(knownSpans(withoutIds(item), cnps)), cnpMask)
            : item;
    if (Array.isArray(item)) return item.map((element) => walk(element, key, path));
    if (item && typeof item === 'object')
      return Object.fromEntries(
        Object.entries(item as Record<string, unknown>).map(([name, child]) => [
          name,
          walk(child, name, pathOf(path, name)),
        ]),
      );
    return item;
  };
  return walk(value) as T;
}

/** A personnel account (class 42: 421–428): its lines and items name the person paid, withheld
 * from or owed. */
export const personnelAccount = (account: string) => account.startsWith('42');

type AmountLine = {
  account: string;
  side: 'D' | 'C';
  amount: string;
  partyId?: string | undefined;
  openItem?: string | undefined;
  memo?: string | undefined;
  analytics?: Record<string, string> | undefined;
  currency?: unknown;
};

/**
 * Lines as a reader who may not read pay sees them: those on personnel accounts summed per
 * account and side, in lei, without the person (party, open item, memo, analytics), at the
 * place of the first; the others as they are.
 */
export function withoutPersons<Line extends AmountLine>(lines: Line[]): Line[] {
  const out: Line[] = [];
  const merged = new Map<string, { index: number; bani: bigint }>();
  for (const line of lines) {
    if (!personnelAccount(line.account)) {
      out.push(line);
      continue;
    }
    const key = `${line.account}/${line.side}`;
    const bani = parseMoney(line.amount, 'RON');
    const known = merged.get(key);
    if (known) {
      known.bani += bani;
      continue;
    }
    const {
      partyId: _party,
      openItem: _item,
      memo: _memo,
      analytics: _analytics,
      currency: _currency,
      ...rest
    } = line;
    merged.set(key, { index: out.length, bani });
    out.push(rest as Line);
  }
  for (const { index, bani } of merged.values())
    out[index] = { ...out[index]!, amount: formatMoney(bani, 'RON') };
  return out;
}

/*
 * Payments of pay (6 November 2026). A person's net pay, an advance or an aid leaves a bank or a
 * cash desk against a personnel account; the money registers (a statement's movements, the cash
 * register, the journal, a batch, a template's track record) showed who was paid, their IBAN and
 * what. For a reader who may not read pay, such a payment is a payment of salaries: no name, no
 * IBAN, no description or reference (each may name the person), and its amount only when it is
 * a salaries batch's total, which pays two people or more; one person's is withheld. A register
 * with balances (the cash register) shows the day's salaries in one row: its balances give the
 * total anyway.
 */

/** The personnel accounts whose payment is a person's pay: net pay (421), aid (423), advances
 * (425) and pay not collected (426). */
const payAccounts = ['421', '423', '425', '426'];
export const payAccount = (account: string) => payAccounts.includes(account.slice(0, 3));
/** A bank's (512x) or a cash desk's (531x) account: money that leaves or comes in. */
export const moneyAccount = (account: string) => /^(512|531)/.test(account);
/** What a payment of pay is called for a reader who may not read pay. */
export const salaryPayment = 'Plată salarii';

/**
 * Whether lines move money against pay, and how many people they pay: the distinct parties of
 * their lines on 421, 423, 425 or 426 (a line without a party counts as a person). Null when
 * they are not such a payment.
 */
export function payPayment(
  lines: readonly { account: string; partyId?: string | null | undefined }[],
): { persons: number } | null {
  if (!lines.some((line) => moneyAccount(line.account))) return null;
  const paid = lines.filter((line) => payAccount(line.account));
  if (!paid.length) return null;
  const parties = new Set(paid.map((line, index) => line.partyId ?? `line:${index}`));
  return { persons: parties.size };
}

/**
 * A payment of pay's lines as a reader who may not read pay sees them: its pay lines summed
 * without the person (`withoutPersons`), no memo, and, when it pays one person, no amount on its
 * pay and money lines (null): a salaries batch's total stands.
 */
export function paymentWithoutPersons<Line extends AmountLine>(
  lines: Line[],
  persons: number,
): (Omit<Line, 'amount' | 'memo'> & { amount: string | null })[] {
  type Shown = Omit<Line, 'amount' | 'memo'> & { amount: string | null };
  return withoutPersons(lines).map((line): Shown => {
    const { memo: _memo, ...rest } = line;
    if (persons > 1 || !(payAccount(line.account) || moneyAccount(line.account)))
      return rest as unknown as Shown;
    const { currency: _currency, ...hidden } = rest;
    return { ...hidden, amount: null } as unknown as Shown;
  });
}

/*
 * The sick pay the fund bears (4382): in a payroll that pays one person, its amount is that
 * person's sick pay, and its line alone says they were ill. A reader who may not read health data
 * sees such a payroll's 4382 folded into the expense (641): one line on 641 with both amounts,
 * marked `includes: ['4382']` whether or not there was sick pay, so that the entry still balances
 * and nothing tells it. A payroll of two people or more shows 4382 as booked: whose it is is not
 * told. The trial balance and the general ledger state 4382 as booked.
 */

/** Whether lines are a payroll's that pays one person: a salary expense (641) and net pay (421)
 * of a single party, no money moving. Read on the lines as booked, before any summing. */
export function singlePayroll(
  lines: readonly { account: string; partyId?: string | null | undefined }[],
) {
  if (lines.some((line) => moneyAccount(line.account))) return false;
  if (!lines.some((line) => line.account.startsWith('641'))) return false;
  const pay = lines.filter((line) => line.account.startsWith('421'));
  return pay.length > 0 && new Set(pay.map((line) => line.partyId ?? '')).size === 1;
}

/** A payroll's lines that pays one person (`singlePayroll`) as a reader who may not read health
 * data sees them (above). */
export function sickClaimWithoutHealth<
  Line extends { account: string; side: 'D' | 'C'; amount: string; memo?: string | undefined },
>(lines: Line[]): (Line & { includes?: string[] })[] {
  const cost = (account: string) => account.startsWith('641') || account.startsWith('4382');
  let net = 0n;
  for (const line of lines)
    if (cost(line.account)) {
      const bani = parseMoney(line.amount, 'RON');
      net += line.side === 'D' ? bani : -bani;
    }
  const out: (Line & { includes?: string[] })[] = [];
  for (const line of lines) {
    if (!cost(line.account)) {
      out.push(line);
      continue;
    }
    if (out.some((item) => item.includes)) continue;
    const { memo: _memo, ...rest } = line;
    out.push({
      ...(rest as Line),
      account: '641',
      side: net < 0n ? 'C' : 'D',
      amount: formatMoney(net < 0n ? -net : net, 'RON'),
      includes: ['4382'],
    });
  }
  return out;
}

type StoredItem = { account: string; currency: string; bani: string; minor: string };

/** A closing snapshot's open items as a reader who may not read pay sees them: those on personnel
 * accounts summed per account and currency, without their id and party. */
export function itemsWithoutPersons<Item extends StoredItem>(items: Item[]) {
  const merged = new Map<string, StoredItem>();
  const out: (Item | StoredItem)[] = [];
  for (const item of items) {
    if (!personnelAccount(item.account)) {
      out.push(item);
      continue;
    }
    const key = `${item.account}/${item.currency}`;
    const known = merged.get(key);
    if (known) {
      known.bani = String(BigInt(known.bani) + BigInt(item.bani));
      known.minor = String(BigInt(known.minor) + BigInt(item.minor));
      continue;
    }
    const { account, currency, bani, minor } = item;
    const sum = { account, currency, bani, minor };
    merged.set(key, sum);
    out.push(sum);
  }
  return out;
}

/**
 * What the year-end says of the personnel's balance confirmations (pct. 28) that are missing or
 * differ, without naming anyone: how many, on which account. The year close's findings say it so
 * to everyone, the review to a reader who may not read pay.
 */
export function personnelConfirmations(account: string, currency: string, count: number) {
  return `${count === 1 ? 'Confirmarea soldului unui membru' : `Confirmările soldurilor a ${count} membri`} ai personalului din ${account} (${currency}) ${count === 1 ? 'lipsește sau diferă' : 'lipsesc sau diferă'} de registre (pct. 28): le urmărește o persoană care poate citi datele salariale.`;
}

/** The year close's finding about partners' confirmations that names an employee: a preview
 * recorded before 6 November 2026 named each with their balance. */
const namesPersonnel = (finding: { code?: unknown; message?: unknown }) =>
  finding.code === 'YEAR_END_INVENTORY_PARTNERS' &&
  typeof finding.message === 'string' &&
  /\b42\d*\b/.test(finding.message) &&
  !finding.message.includes('ai personalului');

/** A month close's preview for a reader who may not read pay: a finding that names employment
 * contracts, whose numbers may name a person, says only what it is about (`Finding.withheld`). */
function closeWithoutPersons(preview: unknown) {
  const value = preview as { findings?: { withheld?: unknown }[] } | null;
  if (!Array.isArray(value?.findings)) return preview;
  return {
    ...value,
    findings: value.findings.map(({ withheld, ...finding }) =>
      typeof withheld === 'string' ? { ...finding, message: withheld } : finding,
    ),
  };
}

/**
 * A reviewed action's preview as a reader who may not read pay sees it: the year close's closing
 * snapshot (`years.close`) holds each open item at the year's end, an employee's unpaid pay among
 * them, and its findings an employee's balance that did not confirm.
 */
export function previewWithoutPersons(operation: string, preview: unknown) {
  if (operation === 'periods.close') return closeWithoutPersons(preview);
  if (operation !== 'years.close' || !preview || typeof preview !== 'object') return preview;
  const value = preview as {
    closing?: { items?: StoredItem[] };
    findings?: { code?: unknown; message?: unknown }[];
  };
  const closing = value.closing;
  return {
    ...(preview as Record<string, unknown>),
    ...(Array.isArray(closing?.items)
      ? { closing: { ...closing, items: itemsWithoutPersons(closing.items) } }
      : {}),
    ...(Array.isArray(value.findings)
      ? {
          findings: value.findings.map((finding) =>
            namesPersonnel(finding)
              ? {
                  ...finding,
                  message: personnelConfirmations(
                    /\b(42\d*)\b/.exec(finding.message as string)![1]!,
                    'RON',
                    1,
                  ),
                }
              : finding,
          ),
        }
      : {}),
  };
}

/*
 * Health data (GDPR art. 9): who was on medical leave, with which certificate, indemnity code and
 * diagnosis, and work accidents. It is redacted for every caller who may not read the `health`
 * class (`Commands.disclosable`): a viewer, and an agent whose grant names no operation declaring
 * it.
 */

/** The classes a reader of health data needs. */
export const healthClasses: readonly DataClass[] = ['health'];

/** Personal data sealed at rest: AES-256-GCM under a key derived from the installation's secret,
 * bound to the company (`Sealer`, modules/payroll.ts). */
export interface Seal {
  seal(companyId: string, text: string): string;
  open(companyId: string, sealed: string): string;
}

/*
 * Sick leave at rest (6 November 2026). A payroll line keeps each medical certificate it paid
 * sealed whole (its series and number, indemnity code, dates, where it was prescribed, the codes
 * D112 asks; the diagnosis and a cared-for person's CNP sealed inside it as before): the next
 * month's computation opens them to continue an episode, the D112 writer to declare them. Its
 * issues about a certificate keep their mark without their code and message, opened for a
 * reader of health data. An answer about a month's absences keeps each absence sealed but for the
 * medical certificate's file, which classification and the worklist read.
 */

/** A record sealed whole: `{ sealed }`, and what stays in clear beside it. */
export type Sealed<Clear extends object = object> = Clear & { sealed: string };
const isSealed = (value: unknown): value is Sealed =>
  !!value &&
  typeof value === 'object' &&
  typeof (value as { sealed?: unknown }).sealed === 'string';

/** Records sealed whole, each kept as `{ sealed, ...clear }`; one sealed already is kept. */
export function sealRecords<Item extends object>(
  seal: Seal,
  companyId: string,
  records: readonly (Item | Sealed)[],
  clear: (record: Item) => object = () => ({}),
): Sealed[] {
  return records.map((record) =>
    isSealed(record)
      ? record
      : { ...clear(record as Item), sealed: seal.seal(companyId, JSON.stringify(record)) },
  );
}

/** Records as they were sealed (`sealRecords`); one never sealed is returned as it is. */
export function openRecords<Item extends object>(
  seal: Seal,
  companyId: string,
  records: readonly (Item | Sealed)[] | undefined,
): Item[] {
  return (records ?? []).map((record) =>
    isSealed(record) ? (JSON.parse(seal.open(companyId, record.sealed)) as Item) : (record as Item),
  );
}

type HealthIssue = { code: string; message: string; health?: true };
/** A run's issues as they are kept: those about sick leave (marked `health`, or `SICK_*` before
 * the mark) sealed, with their mark. */
export function sealIssues<Issue extends HealthIssue>(
  seal: Seal,
  companyId: string,
  issues: readonly (Issue | Sealed<{ health: true }>)[],
) {
  return issues.map((issue) =>
    isSealed(issue) || !(issue.health || issue.code.startsWith('SICK_'))
      ? issue
      : {
          health: true as const,
          sealed: seal.seal(
            companyId,
            JSON.stringify({ code: issue.code, message: issue.message }),
          ),
        },
  );
}

/** A run's issues opened for a reader of health data (`sealIssues`). */
export function openIssues(
  seal: Seal,
  companyId: string,
  issues: readonly (HealthIssue | Sealed<{ health: true }>)[],
): HealthIssue[] {
  return issues.map((issue) =>
    isSealed(issue)
      ? {
          ...(JSON.parse(seal.open(companyId, issue.sealed)) as HealthIssue),
          health: true as const,
        }
      : (issue as HealthIssue),
  );
}

/** The answers kept sealed at rest, by question kind: each absence of a month, but for the
 * medical certificate's file. */
const sealedAnswers: Record<string, { list: string; clear: string[] }> = {
  'payroll.absences': { list: 'absences', clear: ['certificateEvidenceId'] },
};

/** An answer's value as it is kept (above); other kinds as they are. */
export function sealAnswer(seal: Seal, companyId: string, kind: string, value: unknown): unknown {
  const sealed = sealedAnswers[kind];
  const items = (value as Record<string, unknown> | null)?.[sealed?.list ?? ''];
  if (!sealed || !Array.isArray(items)) return value;
  return {
    ...(value as object),
    [sealed.list]: sealRecords(seal, companyId, items as object[], (item) =>
      Object.fromEntries(
        sealed.clear.flatMap((key) =>
          (item as Record<string, unknown>)[key] === undefined
            ? []
            : [[key, (item as Record<string, unknown>)[key]]],
        ),
      ),
    ),
  };
}

/** An answer's value as it was answered, for a reader who may read it; without the seal (an
 * engine without the installation's secret), as it is kept. */
export function openAnswer(
  seal: Seal | undefined,
  companyId: string,
  kind: string,
  value: unknown,
): unknown {
  const sealed = sealedAnswers[kind];
  const items = (value as Record<string, unknown> | null)?.[sealed?.list ?? ''];
  if (!seal || !sealed || !Array.isArray(items)) return value;
  return { ...(value as object), [sealed.list]: openRecords(seal, companyId, items as object[]) };
}

/** What a redacted sick-leave issue says instead: that one exists, not whose or which. */
export const healthIssue = {
  code: 'HEALTH_REDACTED',
  message:
    'O problemă privind absențele sau concediul medical al unui salariat (date de sănătate), pe care această identitate nu o poate citi: o vede un proprietar sau un revizor.',
} as const;

/** A payroll line's issues as a reader who may not read health data sees them: those of its
 * medical certificates (marked `health`; before the mark, `SICK_*`), which name the certificate
 * and its code, replaced by `healthIssue`. */
export function issuesWithoutHealth<Issue extends { code: string; message: string; health?: true }>(
  issues: Issue[],
): (Issue | typeof healthIssue)[] {
  return issues.map((issue) =>
    issue.health || issue.code.startsWith('SICK_') ? healthIssue : issue,
  );
}

type Difference = { section: string; id: string; closing: unknown; opening: unknown };

/**
 * A year's opening checked against its close (`years.opening`) as a reader who may not read pay
 * sees it: the differences of open items on personnel accounts summed per account and currency,
 * on each side, without the item and its person; the others as they are.
 */
export function differencesWithoutPersons<Item extends Difference>(differences: Item[]) {
  const out: (Item | Difference)[] = [];
  const merged = new Map<string, { closing: StoredItem; opening: StoredItem }>();
  const add = (sum: StoredItem, item: StoredItem | null) => {
    if (!item) return;
    sum.bani = String(BigInt(sum.bani) + BigInt(item.bani));
    sum.minor = String(BigInt(sum.minor) + BigInt(item.minor));
  };
  for (const difference of differences) {
    const closing = difference.closing as StoredItem | null;
    const opening = difference.opening as StoredItem | null;
    const item = closing ?? opening;
    if (difference.section !== 'items' || !item || !personnelAccount(item.account)) {
      out.push(difference);
      continue;
    }
    const id = `${item.account}/${item.currency}`;
    let sums = merged.get(id);
    if (!sums) {
      const zero = () => ({
        account: item.account,
        currency: item.currency,
        bani: '0',
        minor: '0',
      });
      sums = { closing: zero(), opening: zero() };
      merged.set(id, sums);
      out.push({ section: 'items', id, ...sums });
    }
    add(sums.closing, closing);
    add(sums.opening, opening);
  }
  return out;
}

/** Refuses a record in which a caller who may not read personal data gives back a CNP it was shown
 * masked (`cnpMask`): the books would keep the asterisks for the person. */
export function refuseMasked(
  personal: boolean,
  actor: { agentId?: string },
  value: unknown,
  message: string,
) {
  requireCondition(
    personal || !/(?<!\*)\*{13}(?!\*)/.test(JSON.stringify(value)),
    'MASKED_CNP',
    message,
    403,
    { missing: ['personal'], reason: actor.agentId ? 'grant' : 'role' },
  );
}

/** Orders texts as the database does. A list ordered by a name a caller reads masked is ordered
 * again by the name shown: the stored order would tell a masked CNP's digits. */
export const compared = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
