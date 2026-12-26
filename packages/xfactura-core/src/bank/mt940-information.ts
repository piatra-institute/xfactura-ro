import { isValidCui, isValidIban } from '../ro/identifiers';
import type { BankEntryDocument } from './statement-document';

/*
 * What field 86 of an MT940 entry says of the payment: the other party, its account, the text of
 * the payment and its references. SWIFT leaves the field free, so each bank lays it out its own
 * way; the layouts read here are those published for Romania:
 *
 * - numbered subfields after a three-digit business code, `000+20…+31…+32…`. BRD writes them with
 *   `+` («Specificațiile fișierelor de plăți și extraselor de cont», August 2023, annexes 1 and 2):
 *   31 the account, 32 the name, 33 the fiscal code, 23 to 29 the payment's text; for payments
 *   abroad 21 the name. ING Bank Romania writes them with `~` («RO Statements, MT940 file format»,
 *   version 1.0): 32 and 33 the name, 31 the account, 25 to 29 and 60 the text. With `?`, the
 *   separator of the multi-bank convention, 31 is the account, 32 and 33 the name, 20 to 29 and
 *   60 to 63 the text (Erste's Business 24, «Technical description of the MT940 statement
 *   format», gives 31 to 33 the same meaning; what its other subfields hold stays text).
 * - code words between slashes, `/EREF/…//CNTP/account/BIC/name/city//REMI/USTD//text/` (ING's
 *   structured MT940, version 4, offered in Romania too).
 *
 * Any other text is the bank's own words: it stays as it is, and only an IBAN that stands alone
 * in it, its check digits right, is read out of it. Nothing here replaces the text itself, which
 * the entry keeps whole as its reference.
 */

type Detail = BankEntryDocument['details'][number];
/** What the field says, before the direction of the entry says who paid whom. */
interface Information {
  name: string | null;
  account: string | null;
  remittance: string | null;
  references: Record<string, string>;
}

/** The subfields a bank may write; any other two digits after a separator are text. */
const tags = /^(?:00|10|2\d|3[0-4]|6[0-3])$/;
/** The most characters a numbered subfield takes: a value that long may go on in the next. */
const width = 27;

/** A value with its runs of spaces closed; null for one a bank fills in when it has none. */
const filled = (value: string | undefined) => {
  const text = value?.replace(/\s+/g, ' ').trim() ?? '';
  return /^[./]?$/.test(text) ? null : text;
};
/** Subfields that continue each other: a full one runs on, a shorter one ends its word. */
const joined = (parts: (string | undefined)[]) =>
  filled(
    parts
      .filter((part) => part !== undefined && filled(part) !== null)
      .reduce<string>((all, part, index, list) => {
        const before = list[index - 1];
        return before === undefined || before.length >= width ? all + part : `${all} ${part}`;
      }, ''),
  );
const ibanOf = (value: string | null | undefined) => {
  const iban = value?.replace(/\s+/g, '').toUpperCase() ?? '';
  return isValidIban(iban) ? iban : null;
};

/** The subfields of a field 86 by their numbers; `unsure` when the party's come twice. */
function subfieldsOf(text: string, separator: string) {
  const fields = new Map<string, string>();
  const repeated = new Set<string>();
  let last: string | null = null;
  // The bank breaks lines at a width, also between a separator and its number.
  for (const piece of text.replace(/\n/g, '').split(separator).slice(1)) {
    const tag = piece.slice(0, 2);
    if (tags.test(tag) && !fields.has(tag)) {
      fields.set(tag, piece.slice(2));
      last = tag;
    } else if (last !== null) {
      if (tags.test(tag)) repeated.add(tag);
      fields.set(last, `${fields.get(last)!}${separator}${piece}`);
    }
  }
  // The party's subfields come once: a second one means the payer's words hold a separator, and
  // which of the two is the bank's is not known.
  const party = ['31', '32', '33'];
  const unsure = party.some((tag) => repeated.has(tag));
  return { fields, unsure, party };
}

function numbered(text: string): Information | null {
  const opening = /^\d{3}\s*([~+?])\s*(?:00|10|2\d)/.exec(text);
  if (!opening) return null;
  const separator = opening[1]!;
  const { fields, unsure, party } = subfieldsOf(text, separator);
  const at = (tag: string) => (unsure && party.includes(tag) ? undefined : fields.get(tag));
  const brd = separator === '+';
  const name = brd ? (filled(at('32')) ?? filled(at('21'))) : joined([at('32'), at('33')]);
  const code = brd ? (at('33') ?? '').replace(/^\s*RO/i, '').trim() : '';
  const text86 = brd
    ? ['23', '24', '25', '26', '27', '28', '29']
    : separator === '~'
      ? ['25', '26', '27', '28', '29', '60']
      : ['20', '21', '22', '23', '24', '25', '26', '27', '28', '29', '60', '61', '62', '63'];
  return {
    name,
    account: ibanOf(at('31')),
    // ING's accounting entries and currency exchanges name no party in 32 and give these subfields
    // other meanings: their words stay in the entry's text.
    remittance: separator === '~' && !name ? null : joined(text86.map(at)),
    // A company's fiscal code only. A person's (`+331800101400016`) stays in the entry's text, where
    // whoever shows it must look for it: the subfield's number runs into its digits.
    references: isValidCui(code) ? { CounterpartyCui: code } : {},
  };
}

const words = [
  ...['RTRN', 'CREF', 'EREF', 'PREF', 'IREF', 'MARF', 'CSID', 'CNTP', 'REMI', 'PURP'],
  ...['ULTC', 'ULTD', 'EXCH', 'CHGS'],
];
const referenceWords: Record<string, string> = {
  EREF: 'EndToEndId',
  PREF: 'PmtInfId',
  IREF: 'InstrId',
  MARF: 'MndtId',
};

function worded(text: string): Information | null {
  const line = text.replace(/\n/g, '');
  const found = [...line.matchAll(new RegExp(`/(${words.join('|')})/`, 'g'))];
  if (found[0]?.index !== 0) return null;
  const values = new Map<string, string>();
  found.forEach((match, index) => {
    const value = line.slice(match.index + match[0].length, found[index + 1]?.index);
    if (!values.has(match[1]!)) values.set(match[1]!, value.replace(/\/$/, ''));
  });
  // The bank writes the party before the remittance, once. A code word the payer's own words hold
  // (in the remittance, or in a reference, where the party then comes twice) names nobody.
  const said = found.findIndex((match) => match[1] === 'REMI');
  const parties = found.filter(
    (match, index) => match[1] === 'CNTP' && (said < 0 || index < said),
  ).length;
  const [account, , name] = (parties === 1 ? values.get('CNTP') : undefined)?.split('/') ?? [];
  const remittance = values.get('REMI');
  const structured = remittance === undefined ? null : /^STRD\/[^/]*\/(.+)$/.exec(remittance);
  const references: Record<string, string> = {};
  for (const [word, key] of Object.entries(referenceWords)) {
    const value = filled(values.get(word));
    if (value) references[key] = value;
  }
  if (structured) references.CreditorReference = structured[1]!.trim();
  return {
    name: filled(name),
    account: ibanOf(account),
    remittance: filled(structured ? structured[1] : remittance?.replace(/^USTD\/[^/]*\//, '')),
    references,
  };
}

/** The one IBAN other than the statement's own that a free text holds, if one alone,
 * written as a word of its own; the bank may break a line inside it or right beside it. */
function ibanIn(text: string, own: string) {
  const word = /(?<![A-Z0-9])([A-Z]{2}\d{2}[A-Z0-9]{11,30})(?![A-Z0-9])/gi;
  const found = new Set(
    [text, text.replace(/\n/g, '')]
      .flatMap((written) => [...written.matchAll(word)])
      .map((match) => match[1]!.toUpperCase())
      .filter((iban) => iban !== own && isValidIban(iban)),
  );
  return found.size === 1 ? [...found][0]! : null;
}

/** The entry's detail as its field 86 states it; none when the field says nothing of a party, an
 * account or a reference that the entry's text does not already say as it is. */
export function informationDetails(text: string, amount: string, own: string): Detail[] {
  const incoming = !amount.startsWith('-');
  const structured = numbered(text) ?? worded(text);
  const read = structured ?? {
    name: null,
    // Of money received, the text is the payer's: an account it quotes may be anyone's.
    account: incoming ? null : ibanIn(text, own),
    remittance: null,
    references: {},
  };
  if (!read.name && !read.account && !read.remittance && !Object.keys(read.references).length)
    return [];
  const clip = (value: string | null) => value?.slice(0, 500) ?? null;
  return [
    {
      references: Object.fromEntries(
        Object.entries(read.references).map(([key, value]) => [key, value.slice(0, 500)]),
      ),
      amount: null,
      remittance: read.remittance ? [read.remittance.slice(0, 1000)] : [],
      debtor: incoming ? clip(read.name) : null,
      creditor: incoming ? null : clip(read.name),
      debtorAccount: incoming ? read.account : null,
      creditorAccount: incoming ? null : read.account,
    },
  ];
}

/** Whether a structured field 86 states the party's account in a form that is no IBAN, or states
 * the party twice, so that which account is the bank's is not known. */
function accountUnread(text: string) {
  const separator = /^\d{3}\s*([~+?])/.exec(text)?.[1];
  if (separator && numbered(text)) {
    const { fields, unsure } = subfieldsOf(text, separator);
    const account = filled(fields.get('31'));
    return account !== null && (unsure || !ibanOf(account));
  }
  const read = worded(text);
  return !!read && !read.account && /\/CNTP\/[^/\s]/.test(text.replace(/\n/g, ''));
}

/** A bank's words for a transfer that say nothing of what it is for. */
const plainTransfer = new Set(
  'plata plati incasare incasari transfer virament ordin de op bancar interbancar interbancara intrabancar intrabancara mica mare valoare lei ron'.split(
    ' ',
  ),
);
const wordsOf = (text: string): string[] => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

/**
 * The text of a movement as it is read for what the money is, from its whole reference and the
 * remittance kept with it: of a field 86 in subfields or code words, what the payer wrote and what
 * the bank says of the operation (`description`), without the layout, the party and the account,
 * which the movement holds apart. Any other text is its own.
 */
export function entryText(
  reference: string,
  remittance: readonly string[] = [],
  bankReference: string | null = null,
): { text: string; description: string | null; accountUnread: boolean } {
  const unread = accountUnread(reference);
  const whole = { text: reference, description: null, accountUnread: unread };
  const said = remittance.join('\n');
  const separator = /^\d{3}\s*([~+?])/.exec(reference)?.[1];
  const read = separator ? numbered(reference) : null;
  if (separator && read) {
    const { fields, unsure } = subfieldsOf(reference, separator);
    if (unsure) return whole;
    // ING's accounting entries, by its own reference: the booking text and the details of it.
    const accounting = separator === '~' && !read.name;
    if (accounting && !/^AC/.test(bankReference ?? '')) return whole;
    const description = accounting
      ? joined(['25', '21', '22', '23', '24'].map((tag) => fields.get(tag)))
      : filled(fields.get(separator === '+' ? '20' : separator === '?' ? '00' : '61'));
    // What follows the field in the reference (field 61's second line) ends its last subfield:
    // often the payer's words again, else more of them.
    const after = read.remittance?.startsWith(said) ? read.remittance.slice(said.length) : '';
    const more = wordsOf(after).every((word) => wordsOf(said).includes(word)) ? '' : after;
    const telling = wordsOf(description ?? '').every((word) => plainTransfer.has(word))
      ? null
      : description;
    return {
      text: [telling, said, more].filter(Boolean).join('\n'),
      description: separator === '~' && !accounting ? null : description,
      accountUnread: unread,
    };
  }
  // A return, a charge or an exchange the bank states beside the remittance is read too.
  return worded(reference) && said && !/\/(?:RTRN|CHGS|EXCH|PURP|ULTC|ULTD)\//.test(reference)
    ? { text: said, description: null, accountUnread: unread }
    : whole;
}
