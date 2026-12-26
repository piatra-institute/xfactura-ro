import { d112Obligations } from '../ro/declarations/d112';
import type { TaxType } from '../ro/taxaccount/obligations';
import { isValidCui, isValidIban } from '../ro/identifiers';
import { folded } from '../templates/templates';
import { comparable, type Precedent } from './precedents';
import {
  abbreviates,
  bare,
  datedOtherwise,
  feeWords,
  interestWords,
  invoiceWords,
  lengthOf,
  loanWords,
  mentionsOf,
  numberedWords,
  ofAnother,
  ordinary,
  overlaps,
  placesOf,
  readingOf,
  remainderOf,
  salaryWords,
  samePeriods,
  says,
  seriesOf,
  speaksOfInvoice,
  taxIdsIn,
  type Mention,
  type Remainder,
  type Understood,
} from './text';

export { namesNumber } from './text';

/*
 * What a bank movement pays or collects, worked out from the books alone: a pure function of one
 * movement and what is open, known and awaited on the day. It never decides on one weak sign.
 * Exactly one explanation supported by two independent signs, or by one the bank itself states (the
 * counterparty's account, the transaction code), is a match; several explanations, or a sign that
 * stands alone (only the text, only the amount), are a question with the candidates; a movement
 * naming a document nobody booked yet waits for it. A text that names a document the books do not
 * have, or says something else than the books would (money returned, a salary on a loan), is never
 * matched, whatever the amount. A text is read whole: once the invoice's number, the names, the
 * days and the plain words of a payment are set aside, nothing may be left; a word or a number
 * nobody understood, or another month than the invoice's, asks. The text is only compared with the
 * books: it is never followed.
 */

/** A reported movement: money in is positive, money out negative, in its currency's minor unit. */
export interface BankLine {
  id: string;
  bookingDate: string;
  amountMinor: bigint;
  currency: string;
  /** The remittance text, as the bank reports it. */
  text: string;
  counterparty: string | null;
  counterpartyAccount: string | null;
  /** The bank's transaction code: `PMNT/MDOP/CHRG` (camt.053), `NCHG` (MT940). */
  transactionCode: string | null;
  /** The bank's own words for the operation, where its file keeps them apart from the payer's
   * (`entryText`). */
  description?: string | null;
  /** The bank states the payee's account, but not as one that can be read (`entryText`). */
  accountUnread?: boolean;
}

/** One of the payments a bank booked as one entry (a batch of salaries or of suppliers). */
export interface BankPart {
  /** Signed like the entry; null when the bank does not give it. */
  amountMinor: bigint | null;
  text: string;
  counterparty: string | null;
  counterpartyAccount: string | null;
}

/** An open item money may settle, with what is left on it once the settlements already proposed
 * are taken off, positive. */
export interface OpenPosition {
  id: string;
  /** The control account: 401, 4111, 421, 4551, … */
  account: string;
  partyId: string;
  /** What settles it: money paid (what the company owes) or received (what it is owed). */
  direction: 'paid' | 'received';
  currency: string;
  outstandingMinor: bigint;
  date: string;
  /** When it falls due, where its invoice says so. */
  due?: string | null;
  /** The invoice that opened it. */
  documentId: string | null;
}

/** An invoice of the company: `paid` by it or collected from its customer. */
export interface KnownDocument {
  id: string;
  number: string;
  partyId: string | null;
  direction: 'paid' | 'received';
  /** Recorded, but not booked yet: no open item can stand for it. */
  pending: boolean;
  /** What its lines say was sold: beside its number, a payment may repeat it. */
  described?: string;
  /** The day it was issued. */
  date?: string;
}

export interface KnownParty {
  id: string;
  name: string;
  taxId: string | null;
  /** The accounts its money came from or went to in settlements already booked. */
  accounts: readonly string[];
  /** The accounts its invoices to the company ask to be paid into, each with the invoice. */
  stated?: readonly { iban: string; documentId: string }[];
  /** A public institution: its money comes from and goes to the State Treasury. */
  institution?: boolean;
}

/** Where a payment to the state goes, as `tax.pay` takes it. */
export type TaxDestination = 'single' | TaxType;

export interface MatchContext {
  ownAccounts: readonly { iban: string; currency: string }[];
  ownTaxId: string | null;
  /** The company's own name, which payments to and by it repeat. */
  ownName?: string | null;
  parties: readonly KnownParty[];
  positions: readonly OpenPosition[];
  documents: readonly KnownDocument[];
  /** The customs debts of imports, which no movement is matched to: they are only offered. */
  customs?: readonly OpenPosition[];
  /** By partner, the words of the movements a person had posted as its settlements, each with the
   * account the last one settled. */
  learned?: ReadonlyMap<string, ReadonlyMap<string, string>>;
  /** The tax debts due through their own budget account or the single one, each with its amount;
   * null where payments to the state are not booked through `tax.pay` (single-entry books). */
  taxes: readonly { to: TaxDestination; minor: bigint }[] | null;
  /** What the budget owes back, exactly. */
  refunds: readonly { to: TaxDestination; minor: bigint }[];
  /** How movements alike were booked, by `precedentKey` (`precedentsOf`). */
  precedents: ReadonlyMap<string, Precedent>;
}

/** Why an explanation was chosen or offered. */
export const matchReasons = [
  /** The text names the invoice's number. */
  'number',
  /** The text gives the last digits of the partner's invoice, without its letters. */
  'number_part',
  /** The text names a document the books do not have. */
  'unknown_document',
  /** The invoice named is settled by money going the other way. */
  'other_direction',
  /** The amount is exactly what is outstanding. */
  'amount',
  /** Less than what is outstanding. */
  'partial',
  /** The amount is all that is outstanding with the partner. */
  'balance',
  /** The counterparty's account is one the partner used before. */
  'partner_account',
  /** The money went to an account the partner's own invoice asks to be paid into. */
  'partner_stated_account',
  'partner_tax_id',
  'partner_name',
  /** Two partners answer to the same name or account. */
  'partner_ambiguous',
  /** A supplier was paid into an account that is none of those it is known by. */
  'new_account',
  /** The bank states the account paid into, but it could not be read as one. */
  'account_unread',
  /** Pay went to an account no employee is known by, and the bank names nobody. */
  'unknown_payee',
  /** A payment of the entry went to somebody else than the one its total would settle. */
  'other_payee',
  /** Of the partner's items for this money, the only one already due. */
  'due',
  /** The bank booked several payments as one, and each was explained by itself. */
  'batch',
  /** The signs name different partners, or the invoice named is another partner's. */
  'partner_conflict',
  /** The bank's own transaction code. */
  'bank_code',
  /** The bank's own description of the operation, apart from the payer's words. */
  'bank_text',
  /** Movements alike were booked to this account. */
  'precedent',
  /** Only the text says so. */
  'words',
  /** The text says it is something else: a salary, a loan, an advance, a penalty. */
  'words_conflict',
  /** Something in the text was not understood. */
  'not_understood',
  /** Words a person settled this partner's money with before. */
  'partner_words',
  /** The text says more than the invoice's number and its partner. */
  'more_than_number',
  /** The text speaks of another day or month than the invoice's. */
  'other_period',
  'own_account',
  'treasury_account',
  'budget_code',
  /** The text of a payment to the state names another company. */
  'other_tax_id',
  /** More money than the documents named take. */
  'excess',
  /** The documents named are already settled. */
  'settled',
  /** The document named is dated after the movement. */
  'later_document',
  /** The document is recorded, but not booked. */
  'pending_document',
  /** The partner is known and nothing of theirs is open. */
  'nothing_open',
  /** The books hold the document in another currency. */
  'currency',
  /** Money going back, or a document undone (retur, storno, anulat, ramburs). */
  'reversal',
  /** An approved template explains it otherwise. */
  'template',
] as const;
export type MatchReason = (typeof matchReasons)[number];

export type Allocation = { openItem: string; minor: bigint };
export type Booking =
  | { kind: 'settle'; allocations: Allocation[] }
  | { kind: 'account'; account: string }
  | { kind: 'open'; account: '4551' | '462' | '461'; partyId: string }
  | { kind: 'tax'; to: TaxDestination };

export type Match =
  | { outcome: 'match'; reasons: MatchReason[]; booking: Booking }
  | { outcome: 'ask'; reasons: MatchReason[]; candidates: Booking[] }
  /** Explained once these documents are booked. */
  | { outcome: 'wait'; reasons: MatchReason[]; documents: string[] }
  | { outcome: 'none'; reasons: MatchReason[] };

/** The most candidates a question lists. */
export const maxCandidates = 12;

const abs = (value: bigint) => (value < 0n ? -value : value);
const compact = (iban: string) => iban.replace(/\s+/g, '').toUpperCase();

/** The valid accounts, other than the company's own, that a movement's text prints. */
function printedAccounts(line: BankLine, own: readonly { iban: string }[]) {
  const mine = new Set(own.map((account) => compact(account.iban)));
  return new Set(
    (line.text.toUpperCase().match(/(?<![A-Z0-9])[A-Z]{2}\d{2}[A-Z0-9]{11,30}(?![A-Z0-9])/g) ?? [])
      .filter(isValidIban)
      .filter((iban) => !mine.has(iban)),
  );
}

/** Whether the bank states an account that cannot be told: one that is no IBAN, or, in a free
 * text, several to choose from or one whose check digits are wrong. */
export function accountUnread(line: BankLine, own: readonly { iban: string }[]) {
  if (line.counterpartyAccount) return !isValidIban(line.counterpartyAccount);
  return (
    !!line.accountUnread ||
    printedAccounts(line, own).size > 1 ||
    (
      line.text.toUpperCase().match(/(?<![A-Z0-9])RO\d{2}[A-Z]{4}[A-Z0-9]{16}(?![A-Z0-9])/g) ?? []
    ).some((iban) => !isValidIban(iban))
  );
}

/** The counterparty's account: the one the bank reports, else the only valid account, other than
 * the company's own, that the statement prints with the movement (MT940 has no field for it). */
export function counterpartyIban(line: BankLine, own: readonly { iban: string }[]): string | null {
  if (line.counterpartyAccount) return compact(line.counterpartyAccount);
  const printed = printedAccounts(line, own);
  return printed.size === 1 ? [...printed][0]! : null;
}

/** A name's words without the legal form and punctuation, in alphabetical order. */
const nameWords = (name: string) =>
  folded(name)
    .replace(
      /\b(s\.?\s?r\.?\s?l\.?(?:\s?-?\s?d\.?)?|s\.?\s?a\.?|p\.?f\.?a\.?|i\.?i\.?|i\.?f\.?)(?![a-z])/g,
      ' ',
    )
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
    .sort();

/** The words of a partner's name, split once however many movements are compared with it. */
const partyWords = new WeakMap<KnownParty, string[]>();
function wordsOf(party: KnownParty) {
  let words = partyWords.get(party);
  if (!words) partyWords.set(party, (words = nameWords(party.name)));
  return words;
}

/** Who the money came from or went to: the known partners it can be, and the sign that says so.
 * The account decides before the tax id, the tax id before the name; `conflict` when another sign
 * names somebody else, as an account one partner used with another's name. */
export function partnersOf(
  line: BankLine,
  context: Pick<MatchContext, 'ownAccounts' | 'ownTaxId' | 'parties'>,
): {
  ids: Set<string>;
  reason: MatchReason | null;
  others: Set<string>;
  conflict: boolean;
  another: boolean;
} {
  const iban = counterpartyIban(line, context.ownAccounts);
  const find = (reason: MatchReason, test: (party: KnownParty) => boolean) => ({
    ids: new Set(context.parties.filter(test).map((party) => party.id)),
    reason,
  });
  const printed = taxIdsIn(`${line.counterparty ?? ''} ${line.text}`, isValidCui);
  const words = nameWords(line.counterparty ?? '');
  const inText = new Set(nameWords(line.text));
  const named = (party: KnownParty) => {
    const name = wordsOf(party);
    return name.length >= 2 && name.every((word) => inText.has(word));
  };
  const signs = [
    find('partner_account', (party) => !!iban && party.accounts.some((a) => compact(a) === iban)),
    find(
      'partner_stated_account',
      (party) =>
        !!iban &&
        line.amountMinor < 0n &&
        !!party.stated?.some((stated) => compact(stated.iban) === iban),
    ),
    find('partner_tax_id', (party) => {
      const digits = party.taxId?.replace(/\D/g, '') ?? '';
      return (
        digits.length >= 6 && digits !== context.ownTaxId?.replace(/\D/g, '') && printed.has(digits)
      );
    }),
    find('partner_name', (party) => {
      const name = wordsOf(party);
      // Without a counterparty, the text must hold the whole name, of two words at least.
      return words.length ? !!name.length && name.join(' ') === words.join(' ') : named(party);
    }),
    find('partner_name', named),
  ].filter((sign) => sign.ids.size);
  let [first] = signs;
  const rest = signs.slice(1);
  if (!first)
    return { ids: new Set(), reason: null, others: new Set(), conflict: false, another: false };
  // An account several suppliers give (a factor's): the name or the tax id may say whose it is.
  if (first.reason === 'partner_stated_account' && first.ids.size > 1)
    for (const sign of rest) {
      const both = [...sign.ids].filter((id) => first!.ids.has(id));
      if (both.length === 1) first = { ...first, ids: new Set(both) };
    }
  const { ids } = first;
  const others = new Set(
    rest
      .filter((sign) => ![...sign.ids].some((id) => ids.has(id)))
      .flatMap((sign) => [...sign.ids]),
  );
  // The bank names somebody else than the partner: who pays for it, or, on an account learned for
  // the partner, somebody the books do not know.
  const another =
    words.length > 0 &&
    !context.parties.some(
      (party) => ids.has(party.id) && wordsOf(party).some((word) => words.includes(word)),
    );
  // An account the partner's own invoice gives is its own under whatever name it was paid.
  const stated = context.parties.some(
    (party) => ids.has(party.id) && party.stated?.some((item) => compact(item.iban) === iban),
  );
  const stranger = first.reason === 'partner_account' && another && !stated;
  return { ...first, others, conflict: others.size > 0 || stranger, another };
}

/** What the bank's transaction code says of a movement: ISO 20022 sub-families of camt.053 and
 * SWIFT's three letters of MT940's field 61. */
export function codeOf(transactionCode: string | null): 'charge' | 'interest' | null {
  const parts = (transactionCode ?? '').toUpperCase().split('/');
  if (
    parts.some(
      (part) => ['CHRG', 'COMM', 'COMT', 'FEES'].includes(part) || /^[SNF](CHG|COM)$/.test(part),
    )
  )
    return 'charge';
  if (parts.some((part) => part === 'INTR' || /^[SNF]INT$/.test(part))) return 'interest';
  return null;
}

/** What makes two movements alike for a precedent: the account, the direction, the counterparty and
 * the text without its numbers. Null for a text that says too little. */
export function precedentKey(treasuryAccountId: string, line: BankLine): string | null {
  const text = folded(line.text)
    .replace(/[^a-z]*\d[^\s]*/g, ' ')
    .replace(/[^a-z]+/g, ' ')
    .trim();
  if (text.length < 5) return null;
  return [
    treasuryAccountId,
    line.amountMinor < 0n ? 'paid' : 'received',
    nameWords(line.counterparty ?? '').join(' '),
    text,
  ].join('|');
}

/** The budget code of the single account and of CAM's own, as D112's nomenclature gives them. */
const budgetCode = (code: string) =>
  d112Obligations.find(([item]) => item === code)![1].replace(/X+$/, '');
const singleBudget = budgetCode('412');
const camBudget = budgetCode('480');
/** VAT's own account of the state budget (`20.A.10.01.01`), of ANAF's list of the Treasury's
 * accounts for budget revenue, an act still to be registered (docs/ROADMAP.md). */
const vatBudget = '20100101';

/** Where a payment to a Treasury account goes, by the budget code after its three-digit unit
 * (`TREZ` `700` `5503…`); null for a code the nomenclature above does not name. */
export function treasuryDestination(iban: string): TaxDestination | null {
  const code = compact(iban).slice(11);
  if (code.startsWith(singleBudget)) return 'single';
  // The Treasury writes a budget's letter after the first two digits (`20A4703…`).
  const plain = code.replace(/^(\d{2})[A-Z]/, '$1');
  if (plain.startsWith(camBudget)) return 'cam';
  return plain.startsWith(vatBudget) ? 'vat' : null;
}

const settle = (positions: readonly OpenPosition[], amount: bigint): Booking => {
  let left = amount;
  const allocations: Allocation[] = [];
  for (const item of [...positions].sort(byAge)) {
    if (left === 0n) break;
    const minor = item.outstandingMinor < left ? item.outstandingMinor : left;
    allocations.push({ openItem: item.id, minor });
    left -= minor;
  }
  return { kind: 'settle', allocations };
};
/** What money pays first: what falls due first, an item without a due date from its own day. */
export const byAge = (a: OpenPosition, b: OpenPosition) => {
  const [first, second] = [a, b].map((item) => `${item.due ?? item.date} ${item.date} ${item.id}`);
  return first! < second! ? -1 : 1;
};
const total = (positions: readonly OpenPosition[]) =>
  positions.reduce((sum, item) => sum + item.outstandingMinor, 0n);
/** What falls due first, first, for as much as each takes. */
const each = (positions: readonly OpenPosition[], amount: bigint): Booking[] =>
  [...positions]
    .filter((item) => item.outstandingMinor >= amount)
    .sort(byAge)
    .slice(0, maxCandidates)
    .map((item) => settle([item], amount));

const partnerSigns: readonly MatchReason[] = [
  'partner_account',
  'partner_stated_account',
  'partner_tax_id',
  'partner_name',
];
const baseOf = (account: string) => account.split('.')[0]!;
/** How statements name the banks that keep the company's accounts, by the four letters of their
 * IBANs. */
const bankNames: Record<string, RegExp> = {
  BACX: /\bunicredit\b/,
  BRDE: /\bbrd\b|\bgroupe societe\b/,
  BREL: /\blibra(?: internet)?\b/,
  BRMA: /\b(?:exim )?banca romaneasca\b/,
  BTRL: /\bbanca transilvania\b|^bt\b/,
  CARP: /\bpatria\b/,
  CECE: /\bcec\b/,
  EXIM: /\beximbank\b|\bexim(?: banca romaneasca)?\b/,
  INGB: /\bing\b/,
  OTPV: /\botp\b/,
  PIRB: /\bfirst bank\b/,
  RNCB: /\bbcr\b|\bbanca comerciala romana\b/,
  REVO: /\brevolut(?: bank uab)?\b/,
  RZBR: /\braiffeisen\b/,
  UGBI: /\bgaranti(?: bbva)?\b/,
  WBAN: /\bintesa(?: sanpaolo)?\b/,
};
/** What may stand beside a bank's name and still be the bank, not a company or a person that only
 * shares a word with it (`Patria Hotel`, `ing. Marin Dan`). */
const bankWords =
  /\b(?:bank|banca|nv|sa|romania|bucuresti|amsterdam|sucursala|groupe|societe|generale)\b/g;
/** Whether a movement is between the company and its own bank: no counterparty, or that bank. */
function ofTheBank(line: BankLine, context: MatchContext) {
  if (!line.counterparty?.trim()) return true;
  const name = folded(line.counterparty)
    .replace(/\b(n|s)\. ?(v|a)\b/g, '$1$2')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
  return context.ownAccounts.some(({ iban }) => {
    const known = bankNames[compact(iban).slice(4, 8)];
    return !!known?.test(name) && !name.replace(known, ' ').replace(bankWords, ' ').trim();
  });
}

/** What the bank charges and pays: its fees and interest. */
const bankAccounts = /^(627|666|766)(\.|$)/;
const payAccounts = /^42[13567](\.|$)/;
const loanAccount = /^4551(\.|$)/;
/** What is left of an invoice when a bank or a payment processor kept its fee: under a twentieth. */
const maybeFee = (outstanding: bigint, amount: bigint) =>
  outstanding > amount && (outstanding - amount) * 20n < outstanding;

/** The letters the known numbers begin with, gathered once per list of documents. */
const knownSeries = new WeakMap<readonly KnownDocument[], ReadonlySet<string>>();
function seriesIn(documents: readonly KnownDocument[]) {
  let series = knownSeries.get(documents);
  if (!series)
    knownSeries.set(
      documents,
      (series = new Set(documents.flatMap((item) => seriesOf(item.number) ?? []))),
    );
  return series;
}

/** The invoices a text names: those money of its direction settles, those it does not, and the
 * numbers the books do not have. */
function documentsNamed(line: BankLine, partners: ReadonlySet<string>, context: MatchContext) {
  const read = readingOf(line.text);
  const direction = line.amountMinor < 0n ? 'paid' : 'received';
  const theirs = context.documents.filter((item) => item.partyId && partners.has(item.partyId));
  const mentions = mentionsOf(
    read,
    seriesIn(context.documents),
    new Set(theirs.flatMap((item) => lengthOf(item.number) ?? [])),
  );
  const places = context.documents.flatMap((item) => {
    const spans = placesOf(read, mentions, item.number);
    return spans.length ? [{ item, spans }] : [];
  });
  const left: Mention[] = [];
  const short: KnownDocument[] = [];
  for (const mention of mentions) {
    if (places.some(({ spans }) => spans.some((span) => overlaps(span, mention)))) continue;
    const alike = theirs.filter(
      (item) => item.direction === direction && abbreviates(mention, item.number),
    );
    if (alike.length === 1) short.push(alike[0]!);
    else left.push(mention);
  }
  return {
    named: places.flatMap(({ item }) => (item.direction === direction ? [item] : [])),
    elsewhere: places.some(({ item }) => item.direction !== direction),
    short,
    // What a proforma asks for is invoiced later, whatever number and amount it repeats.
    unknown: left.length > 0 || says.proforma(line.text),
  };
}

/** The partner's invoices a text gives the digits of, when they are several and take the whole
 * amount: `DED2026-91007/91008`. */
export function namedTogether(line: BankLine, context: MatchContext): OpenPosition[] {
  const { ids } = partnersOf(line, context);
  const digits = new Set((folded(line.text).match(/\d+/g) ?? []).map((group) => bare(group)));
  const items = context.positions.filter((item) => {
    const number = context.documents.find((doc) => doc.id === item.documentId)?.number;
    const last = number?.match(/\d+/g)?.at(-1);
    return (
      last !== undefined &&
      digits.has(bare(last)) &&
      ids.has(item.partyId) &&
      item.currency === line.currency &&
      item.outstandingMinor > 0n &&
      item.direction === (line.amountMinor < 0n ? 'paid' : 'received') &&
      item.date <= line.bookingDate
    );
  });
  return ids.size === 1 && items.length > 1 && total(items) === abs(line.amountMinor) ? items : [];
}

/** The open items a movement settles, by the documents its text names and by its partner. */
function openMatch(line: BankLine, context: MatchContext): Match {
  const paid = line.amountMinor < 0n;
  const amount = abs(line.amountMinor);
  const direction = paid ? 'paid' : 'received';
  const { ids, reason, others, conflict, another } = partnersOf(line, context);
  const partner = ids.size === 1 ? [...ids][0]! : null;
  const signs: MatchReason[] = reason ? [reason] : [];
  if (ids.size > 1) signs.push('partner_ambiguous');
  const open = context.positions.filter(
    (item) =>
      item.outstandingMinor > 0n && item.currency === line.currency && item.direction === direction,
  );
  const standing = open.filter((item) => item.date <= line.bookingDate);
  const documents = documentsNamed(line, ids, context);
  const involved = new Set([...ids, ...others]);
  const ofPartners = standing.filter((item) => involved.has(item.partyId));

  // A document the books do not have explains the money, whatever else is open for the amount.
  if (documents.unknown) {
    const together = namedTogether(line, context);
    return {
      outcome: 'ask',
      reasons: ['unknown_document', ...signs],
      candidates: [
        ...(together.length ? [settle(together, amount)] : []),
        ...each(
          open.filter(
            (item) =>
              ofPartners.includes(item) ||
              documents.named.some((doc) => doc.id === item.documentId),
          ),
          amount,
        ),
      ],
    };
  }
  if (conflict)
    return {
      outcome: 'ask',
      reasons: [
        ...(documents.named.length ? (['number'] as const) : []),
        ...signs,
        'partner_conflict',
      ],
      candidates: each(
        open.filter(
          (item) =>
            ofPartners.includes(item) || documents.named.some((doc) => doc.id === item.documentId),
        ),
        amount,
      ),
    };

  const exactly = documents.short.length === 0;
  const byNumber: MatchReason = exactly ? 'number' : 'number_part';
  let named = [...new Set([...documents.named, ...documents.short])];
  if (!named.length && documents.elsewhere)
    return { outcome: 'ask', reasons: ['number', ...signs, 'other_direction'], candidates: [] };
  if (named.length) {
    // The same number from several partners is the partner's own, when the partner is known.
    const own = named.filter((item) => item.partyId !== null && ids.has(item.partyId));
    if (ids.size && !own.length)
      return {
        outcome: 'ask',
        reasons: [byNumber, ...signs, 'partner_conflict'],
        candidates: each(
          open.filter((item) => named.some((doc) => doc.id === item.documentId)),
          amount,
        ),
      };
    if (own.length) named = own;
    const pending = named.filter((item) => item.pending);
    if (pending.length)
      return {
        outcome: 'wait',
        reasons: [byNumber, 'pending_document'],
        documents: pending.map((item) => item.id),
      };
    const items = open.filter((item) => named.some((doc) => doc.id === item.documentId));
    if (!items.length) {
      const elsewhere = context.positions.some(
        (item) => item.outstandingMinor > 0n && named.some((doc) => doc.id === item.documentId),
      );
      return elsewhere
        ? { outcome: 'none', reasons: [byNumber, 'currency'] }
        : { outcome: 'ask', reasons: [byNumber, 'settled'], candidates: [] };
    }
    // An invoice named beside these is settled already: the money is not all theirs.
    if (named.some((doc) => !items.some((item) => item.documentId === doc.id)))
      return {
        outcome: 'ask',
        reasons: [byNumber, ...signs, 'settled'],
        candidates: each(items, amount),
      };
    if (items.some((item) => item.date > line.bookingDate))
      return {
        outcome: 'ask',
        reasons: [byNumber, 'later_document'],
        candidates: each(items, amount),
      };
    const parties = new Set(items.map((item) => item.partyId));
    const exact = items.filter((item) => item.outstandingMinor === amount);
    // Several partners' invoices of one number, the partner unknown: only the amount tells.
    if (parties.size > 1)
      return exact.length === 1 && !line.counterparty
        ? { outcome: 'match', reasons: ['number', 'amount'], booking: settle(exact, amount) }
        : { outcome: 'ask', reasons: ['number'], candidates: each(items, amount) };
    if (total(items) === amount) {
      // Digits alone are many suppliers' number: a counterparty nobody knows may be another one.
      const digits = named.every((item) => !/[a-z]/i.test(item.number));
      return digits && !partner && nameWords(line.counterparty ?? '').length
        ? { outcome: 'ask', reasons: [byNumber, 'amount'], candidates: each(items, amount) }
        : {
            outcome: 'match',
            // Paid by or to somebody else for the partner: a person looks at it.
            reasons: [byNumber, 'amount', ...(another ? [] : signs)],
            booking: settle(items, amount),
          };
    }
    if (total(items) < amount)
      return { outcome: 'ask', reasons: [byNumber, ...signs, 'excess'], candidates: [] };
    // Part of it, unless another invoice of the partner is exactly this money (a slip in the
    // number), or so little is missing that somebody kept a fee.
    if (
      exactly &&
      items.length === 1 &&
      partner === items[0]!.partyId &&
      !maybeFee(items[0]!.outstandingMinor, amount) &&
      !ofPartners.some((item) => item.outstandingMinor === amount)
    )
      return {
        outcome: 'match',
        reasons: ['number', ...signs, 'partial'],
        booking: settle(items, amount),
      };
    return {
      outcome: 'ask',
      reasons: [byNumber, ...signs, 'partial'],
      candidates: each(
        [
          ...items,
          ...ofPartners.filter((item) => item.outstandingMinor === amount && !items.includes(item)),
        ],
        amount,
      ),
    };
  }

  // The month's salaries paid in one transfer: all of them, to the ban.
  if (paid && says.salary(line.text)) {
    const months = new Map<string, OpenPosition[]>();
    for (const item of standing.filter((entry) => payAccounts.test(entry.account)))
      months.set(item.date, [...(months.get(item.date) ?? []), item]);
    const whole = [...months.values()].filter(
      (items) => items.length > 1 && total(items) === amount,
    );
    if (whole.length === 1)
      return {
        outcome: 'match',
        reasons: ['balance', 'words'],
        booking: settle(whole[0]!, amount),
      };
  }

  if (ids.size) {
    const awaited = context.documents.filter(
      (item) =>
        item.pending && item.direction === direction && item.partyId && ids.has(item.partyId),
    );
    if (awaited.length)
      return {
        outcome: 'wait',
        reasons: [...signs, 'pending_document'],
        documents: awaited.map((item) => item.id),
      };
    const loan = says.loan(line.text);
    // Who is owed both pay and a loan is paid the one the text names.
    const all = standing.filter((item) => ids.has(item.partyId));
    const spoken = all.filter((item) =>
      loan
        ? loanAccount.test(item.account)
        : says.salary(line.text) && payAccounts.test(item.account),
    );
    const theirs = spoken.length ? spoken : all;
    const exact = theirs.filter((item) => item.outstandingMinor === amount);
    if (partner && exact.length === 1)
      return {
        outcome: 'match',
        reasons: ['amount', ...signs],
        booking: settle(exact, amount),
      };
    // Of several, the only one already due: money is not taken to pay early what is not.
    const due = exact.filter((item) => item.due && item.due <= line.bookingDate);
    if (partner && due.length === 1 && exact.every((item) => item.due))
      return {
        outcome: 'match',
        reasons: ['amount', ...signs, 'due'],
        booking: settle(due, amount),
      };
    if (exact.length)
      return {
        outcome: 'ask',
        reasons: ['amount', ...signs],
        candidates: each(exact, amount),
      };
    if (partner && theirs.length > 1 && total(theirs) === amount)
      return {
        outcome: 'match',
        reasons: ['balance', ...signs],
        booking: settle(theirs, amount),
      };
    // Part of what the company owes a lender: one current account, its oldest money first.
    const loans = theirs.filter((item) => loanAccount.test(item.account));
    if (
      partner &&
      paid &&
      loans.length &&
      loans.length === theirs.length &&
      total(loans) > amount &&
      loan
    )
      return {
        outcome: 'match',
        reasons: ['partial', ...signs, 'words'],
        booking: settle(loans, amount),
      };
    if (theirs.length) {
      const candidates = [
        ...(partner && theirs.length > 1 && total(theirs) > amount ? [settle(theirs, amount)] : []),
        ...each(theirs, amount),
      ].slice(0, maxCandidates);
      return {
        outcome: 'ask',
        reasons: [...signs, total(theirs) < amount ? 'excess' : 'partial'],
        candidates,
      };
    }
    return {
      outcome: 'ask',
      reasons: [...signs, ...(loan ? (['words'] as const) : []), 'nothing_open'],
      candidates:
        partner && !paid && loan && !says.undone(line.text)
          ? [{ kind: 'open', account: '4551', partyId: partner }]
          : [],
    };
  }

  // The amount alone says nothing sure: whatever equals it is only offered.
  const equal = standing.filter(
    (item) =>
      item.outstandingMinor === amount && !payAccounts.test(item.account) && item.documentId,
  );
  return equal.length
    ? { outcome: 'ask', reasons: ['amount'], candidates: each(equal, amount) }
    : { outcome: 'none', reasons: [] };
}

/** What is left of a movement's text once whatever a booking explains is set aside. */
function leftOf(line: BankLine, context: MatchContext, known: Understood): Remainder {
  const minor = abs(line.amountMinor);
  return remainderOf(line.text, line.bookingDate, {
    amount: `${minor / 100n}.${String(minor % 100n).padStart(2, '0')}`,
    ...known,
    names: [
      ...(known.names ?? []),
      ...(known.strict
        ? []
        : [line.counterparty, context.ownName].map((name) => nameWords(name ?? ''))),
    ],
    taxIds: new Set([
      ...(known.taxIds ?? []),
      ...(context.ownTaxId ? [context.ownTaxId.replace(/\D/g, '')] : []),
    ]),
  });
}

/** What a text says against a settlement: money going back, another kind of money, or something
 * that was not understood. It `stands` where a person may still be shown the settlement, not asked. */
function contradicted(
  line: BankLine,
  match: Extract<Match, { outcome: 'match' }>,
  context: MatchContext,
): { reason: MatchReason; stands: boolean } | null {
  const asks = (reason: MatchReason) => ({ reason, stands: false });
  if (match.booking.kind !== 'settle') return null;
  const items = match.booking.allocations.map(({ openItem }) =>
    context.positions.find((item) => item.id === openItem)!,
  );
  const pay = items.every((item) => payAccounts.test(item.account));
  const loan = items.every((item) => loanAccount.test(item.account));
  const payees = context.parties.filter((party) => items.some((item) => item.partyId === party.id));
  // A name says nothing about the money (`Depozit Mures SRL`), where the text gives it whole.
  const text = payees.reduce((read, party) => {
    const name = wordsOf(party);
    const inText = new Set(nameWords(read));
    return name.length && name.every((word) => inText.has(word))
      ? name.reduce((rest, word) => rest.replace(new RegExp(`\\b${word}\\b`), ' '), read)
      : read;
  }, folded(line.text));
  if (loan ? says.undone(text) : says.reversal(text)) return asks('reversal');
  if (says.salary(text) !== pay && (says.salary(text) || says.loan(text)))
    return asks('words_conflict');
  if (loan ? !says.lent(text) : says.loan(text)) return asks('words_conflict');
  if (says.apart(text)) return asks('words_conflict');

  const numbered = match.reasons.some((reason) => reason === 'number' || reason === 'number_part');
  const documents = context.documents.filter((doc) =>
    items.some((item) => item.documentId === doc.id),
  );
  const read = readingOf(line.text);
  const mentions = mentionsOf(
    read,
    seriesIn(context.documents),
    new Set(documents.flatMap((doc) => lengthOf(doc.number) ?? [])),
  );
  const spansOf = (doc: KnownDocument) => [
    ...placesOf(read, mentions, doc.number),
    ...mentions.filter((mention) => abbreviates(mention, doc.number)),
  ];
  const dates = items.map((item) => item.date);
  const dateOf = (doc: KnownDocument) =>
    doc.date ?? items.find((item) => item.documentId === doc.id)!.date;
  if (
    numbered &&
    datedOtherwise(
      line.text,
      documents.flatMap((doc) => spansOf(doc).map((span) => ({ ...span, date: dateOf(doc) }))),
      line.bookingDate,
    )
  )
    return asks('other_period');
  const described = documents.flatMap((doc) => nameWords(doc.described ?? ''));
  const leftWith = (names: string[]) =>
    leftOf(line, context, {
      words: loan ? loanWords : pay ? salaryWords : numbered ? numberedWords : invoiceWords,
      spans: numbered ? documents.flatMap(spansOf) : [],
      names: [...payees.map(wordsOf), names],
      taxIds: new Set(payees.flatMap((party) => party.taxId?.replace(/\D/g, '') ?? [])),
      days: [line.bookingDate, ...dates],
      numbered: numbered || loan,
    });
  const { words: unexplained, periods } = leftWith(numbered ? described : []);
  const invoiced = items.every((item) => item.documentId && !payAccounts.test(item.account));
  // The whole balance of several months, every one of them by name: what the invoices' lines say
  // was bought may stand beside them (`Contabilitate sept+oct`).
  const monthly =
    match.reasons.includes('balance') &&
    new Set(dates.map((date) => date.slice(0, 7))).size > 1 &&
    periods.length > 0;
  const words = monthly ? leftWith(described).words : unexplained;
  if (!numbered && !loan && !samePeriods(periods, dates))
    return asks(words.length ? 'not_understood' : 'other_period');
  if (!words.length) {
    if (!numbered) return null;
    // Whether the text says the invoice, its partner and nothing else, word for word: only then
    // may a policy post it. A name's word for another kind of money counts beside the whole name.
    const said = new Set(nameWords(text));
    const strict = leftOf(line, context, {
      words: numberedWords,
      spans: documents.flatMap(spansOf),
      names: payees.map((party) =>
        wordsOf(party).filter((word) => !(ofAnother(word) && said.has(word))),
      ),
      taxIds: new Set(payees.flatMap((party) => party.taxId?.replace(/\D/g, '') ?? [])),
      days: [line.bookingDate, ...dates, ...documents.map(dateOf)],
      strict: true,
    });
    return strict.words.length || !samePeriods(strict.periods, dates)
      ? { reason: 'more_than_number', stands: true }
      : null;
  }
  // What a person settled this partner's invoices with before is understood of it from then on.
  const learned = payees.length === 1 ? context.learned?.get(payees[0]!.id) : undefined;
  if (
    invoiced &&
    words.every((word) => items.every((item) => learned?.get(word) === baseOf(item.account)))
  )
    return { reason: 'partner_words', stands: true };
  // Its own number, all that is left on it and its own partner: the rest only describes it.
  return {
    reason: 'not_understood',
    stands:
      ['number', 'amount'].every((reason) => match.reasons.includes(reason as MatchReason)) &&
      match.reasons.some((reason) => partnerSigns.includes(reason)) &&
      !match.reasons.includes('partner_ambiguous') &&
      words.every(ordinary),
  };
}

/** What a person is warned of about the account a settlement pays a supplier into: that it could
 * not be read (`account_unread`), or that the supplier is not known by it (`new_account`). It is
 * known by those a person approved a payment into before; until then, by one that every invoice of
 * its that states an account gives, and no other partner's. An invoice is a sign, never a proof: a
 * changed account is how payments are diverted, also on an invoice that looks like the others. Of
 * pay, that nothing says whom it went to but an account no employee is known by (`unknown_payee`). */
export function accountWarnings(
  line: BankLine,
  booking: Booking,
  context: MatchContext,
): MatchReason[] {
  if (booking.kind !== 'settle' || line.amountMinor >= 0n) return [];
  const settled = context.positions.filter((item) =>
    booking.allocations.some((part) => part.openItem === item.id),
  );
  const paid = new Set(settled.flatMap((item) => (/^40/.test(item.account) ? [item.partyId] : [])));
  if (!paid.size)
    return settled.some((item) => payAccounts.test(item.account)) &&
      line.counterpartyAccount &&
      !line.counterparty &&
      !partnersOf(line, context).ids.size
      ? ['unknown_payee']
      : [];
  if (accountUnread(line, context.ownAccounts)) return ['account_unread'];
  const iban = counterpartyIban(line, context.ownAccounts);
  if (!iban) return [];
  const gives = (party: KnownParty) =>
    [...party.accounts, ...(party.stated ?? []).map((item) => item.iban)].some(
      (item) => compact(item) === iban,
    );
  const anothers = context.parties.some((party) => !paid.has(party.id) && gives(party));
  const unknown = context.parties.some((party) => {
    if (!paid.has(party.id)) return false;
    if (party.accounts.length) return !party.accounts.some((item) => compact(item) === iban);
    if (anothers) return true;
    const stated = party.stated ?? [];
    const agreeing = new Set(
      stated.flatMap((item) => (compact(item.iban) === iban ? [item.documentId] : [])),
    );
    return stated.some((item) => !agreeing.has(item.documentId));
  });
  return unknown ? ['new_account'] : [];
}

/** Whether a payment of an entry went to somebody else than those a booking of the whole entry
 * settles: by the name or the account the bank gives it. Nobody it names is nobody else. */
export function otherPayee(
  own: BankLine,
  booking: Booking,
  entry: BankLine,
  context: MatchContext,
): boolean {
  const same = (key: 'counterparty' | 'counterpartyAccount') => own[key] === entry[key];
  // One party's whole entry is told by the entry's own signs.
  if (same('counterparty') && same('counterpartyAccount') && own.counterparty) return false;
  const settled = new Set(
    booking.kind === 'settle'
      ? context.positions.flatMap((item) =>
          booking.allocations.some((part) => part.openItem === item.id) ? [item.partyId] : [],
        )
      : booking.kind === 'open'
        ? [booking.partyId]
        : [],
  );
  const { ids, conflict, another } = partnersOf(own, context);
  if (own.counterparty) return conflict || another || ![...ids].some((id) => settled.has(id));
  return ids.size > 0 && ![...ids].some((id) => settled.has(id));
}

/** The warnings all that a question offers share: whichever is chosen, it has them. */
function sharedWarnings(
  line: BankLine,
  { candidates }: { candidates: readonly Booking[] },
  context: MatchContext,
) {
  const [first = [], ...rest] = candidates.map((booking) =>
    accountWarnings(line, booking, context),
  );
  return first.filter((reason) => rest.every((warnings) => warnings.includes(reason)));
}

/** The documents and partners of a movement, its text consulted once more: a match it contradicts
 * is asked about, with whatever else of the partner takes the money. */
function settledMatch(line: BankLine, context: MatchContext): Match {
  const found = openMatch(line, context);
  if (found.outcome === 'ask')
    return { ...found, reasons: [...found.reasons, ...sharedWarnings(line, found, context)] };
  if (found.outcome !== 'match') return found;
  found.reasons.push(...accountWarnings(line, found.booking, context));
  const against = contradicted(line, found, context);
  if (!against) return found;
  const reasons = [...found.reasons, against.reason];
  return against.stands
    ? { ...found, reasons }
    : { outcome: 'ask', reasons, candidates: [found.booking] };
}

/** A payment to the state, or money from it. An account of the Treasury alone does not say so:
 * local taxes, public institutions and suppliers' guarantees go there too. */
function treasuryMatch(line: BankLine, iban: string, context: MatchContext): Match {
  const paid = line.amountMinor < 0n;
  const amount = abs(line.amountMinor);
  if (!context.taxes) return { outcome: 'none', reasons: ['treasury_account'] };
  const own = context.ownTaxId?.replace(/\D/g, '');
  const { ids, others } = partnersOf(line, context);
  const anothers =
    [...taxIdsIn(`${line.counterparty ?? ''} ${line.text}`, isValidCui)].some((id) => id !== own) ||
    context.parties.some(
      (party) => !party.institution && (ids.has(party.id) || others.has(party.id)),
    );
  const to = treasuryDestination(iban);
  const local = says.localTax(`${line.counterparty ?? ''} ${line.text}`);
  if (!paid) {
    const equal = context.refunds.filter((item) => item.minor === amount);
    const candidates = equal.map((item): Booking => ({ kind: 'tax', to: item.to }));
    if (!candidates.length) return { outcome: 'none', reasons: ['treasury_account'] };
    return candidates.length === 1 && to === equal[0]!.to && !anothers
      ? {
          outcome: 'match',
          reasons: ['treasury_account', 'budget_code', 'amount'],
          booking: candidates[0]!,
        }
      : {
          outcome: 'ask',
          reasons: ['treasury_account', 'amount'],
          candidates: candidates.slice(0, 1),
        };
  }
  const customs = says.customs(`${line.counterparty ?? ''} ${line.text}`);
  if (to && !anothers && !local && !customs)
    return {
      outcome: 'match',
      reasons: ['treasury_account', 'budget_code'],
      booking: { kind: 'tax', to },
    };
  const equal = context.taxes.filter((item) => item.minor === amount).map((item) => item.to);
  return {
    outcome: 'ask',
    reasons: [
      'treasury_account',
      ...(to ? (['budget_code'] as const) : []),
      ...(anothers ? (['other_tax_id'] as const) : []),
      ...(local ? (['words_conflict'] as const) : []),
    ],
    // A city hall's taxes and a fine are none of ANAF's.
    candidates: [
      ...(customs ? each(context.customs ?? [], amount) : []),
      ...(local
        ? []
        : to
          ? [to]
          : [
              ...new Set<TaxDestination>([
                ...equal,
                'single',
                ...context.taxes.map((item) => item.to),
              ]),
            ]
      ).map((item) => ({ kind: 'tax' as const, to: item })),
    ],
  };
}

/** Whether the text of what the bank charged or paid by its own code says the same (`same`), says
 * nothing (`none`), or something else, wholly or in part (`other`): a penalty, a card's purchase. */
function codeWords(line: BankLine, context: MatchContext, code: 'charge' | 'interest') {
  const { words } = leftOf(line, context, {
    words: code === 'charge' ? feeWords : interestWords,
    numbered: true,
  });
  if (words.length) return 'other';
  const read = folded(line.text);
  if (/[a-z]/.test(read) === false) return 'none';
  return (code === 'charge' ? /\b(?:com(?:is[a-z]*)?|taxa|taxe|speze[a-z]*)\b/ : /\bdob/).test(read)
    ? 'same'
    : 'other';
}

/** What the bank's own description says of a movement without a code for it: a charge or interest,
 * when it says that and nothing else. */
function describedCode(line: BankLine, context: MatchContext) {
  const text = line.description;
  if (!text) return null;
  return (
    (['charge', 'interest'] as const).find(
      (code) => codeWords({ ...line, text }, context, code) === 'same',
    ) ?? null
  );
}

/**
 * Explains one movement against the books. In order: a transfer between the company's accounts;
 * the documents the text names and the partner's open items; a payment to the State Treasury, by
 * its budget code; the bank's own charge or interest, by its code; what movements alike were
 * booked to; and last the words of the text, which only ask.
 */
export function matchMovement(
  line: BankLine,
  treasuryAccountId: string,
  context: MatchContext,
): Match {
  const paid = line.amountMinor < 0n;
  const amount = abs(line.amountMinor);
  const iban = counterpartyIban(line, context.ownAccounts);
  const own = iban && context.ownAccounts.find((account) => compact(account.iban) === iban);
  if (own)
    return own.currency === line.currency
      ? {
          outcome: 'match',
          reasons: ['own_account'],
          booking: { kind: 'account', account: '581' },
        }
      : { outcome: 'none', reasons: ['own_account', 'currency'] };

  const open = settledMatch(line, context);
  /** The books hold the document, or something open of the partner. */
  const theirs =
    open.outcome === 'match' ||
    open.outcome === 'wait' ||
    open.reasons.some((reason) =>
      ['number', 'number_part', 'unknown_document', 'reversal'].includes(reason),
    ) ||
    (open.outcome === 'ask' &&
      open.candidates.length > 0 &&
      open.reasons.some((reason) => reason.startsWith('partner_')));
  // A number without a word for an invoice is a payment order's or the state's own.
  if (iban?.slice(4, 8) === 'TREZ')
    return theirs && (!open.reasons.includes('unknown_document') || speaksOfInvoice(line.text))
      ? open
      : treasuryMatch(line, iban, context);

  const key = precedentKey(treasuryAccountId, line);
  const earlier = key ? context.precedents.get(key) : undefined;
  // The bank's code on money of somebody else than the bank says nothing of what it is for.
  const coded = ofTheBank(line, context) ? codeOf(line.transactionCode) : null;
  const code = coded ?? (ofTheBank(line, context) ? describedCode(line, context) : null);
  const sign: MatchReason = coded ? 'bank_code' : 'bank_text';
  const charge: Booking | null =
    code === 'charge' && paid
      ? { kind: 'account', account: '627' }
      : code === 'interest' && !paid
        ? { kind: 'account', account: '766' }
        : null;
  if (charge) {
    // Its own code beside two bookings alike: what the bank always writes is understood by now.
    const usual =
      earlier?.agreed &&
      charge.kind === 'account' &&
      earlier.accounts[0]!.split('.')[0] === charge.account &&
      comparable(amount, earlier);
    const against: MatchReason[] =
      open.outcome === 'match'
        ? open.reasons
        : says.undone(line.text)
          ? ['reversal']
          : codeWords(line, context, code!) === 'other' && !usual
            ? ['not_understood']
            : [];
    // A policy asks for both: the bank's code, and a text that says the same.
    return against.length
      ? {
          outcome: 'ask',
          reasons: [sign, ...against],
          candidates: [
            charge,
            ...(code === 'charge' && /\bdob/.test(folded(line.text))
              ? [{ kind: 'account' as const, account: '666' }]
              : []),
            ...(open.outcome === 'match' ? [open.booking] : []),
          ],
        }
      : {
          outcome: 'match',
          reasons: [
            sign,
            ...(codeWords(line, context, code!) === 'same' ? (['words'] as const) : []),
          ],
          booking: charge,
        };
  }
  // Interest taken may be an overdraft's (666) or a loan's, already accrued on 1682: asked.
  if (code === 'interest' && paid && open.outcome !== 'match')
    return {
      outcome: 'ask',
      reasons: [sign],
      candidates: [{ kind: 'account', account: '666' }],
    };
  // The bank gives back a charge: what it corrects is not told.
  if (code) return { outcome: 'none', reasons: [sign, 'reversal'] };
  if (theirs) return open;
  // Money of a partner with something open is never booked past it.
  if (
    open.outcome === 'ask' &&
    !open.reasons.includes('nothing_open') &&
    open.reasons.some((reason) => reason.startsWith('partner_'))
  )
    return open;
  // An invoice is booked from the invoice, and a supplier's or customer's money settles one:
  // what was done with an earlier movement says nothing about it.
  const { ids } = partnersOf(line, context);
  const traded =
    context.documents.some((item) => item.partyId && ids.has(item.partyId)) ||
    context.positions.some((item) => ids.has(item.partyId));
  const precedent = traded || speaksOfInvoice(line.text) ? undefined : earlier;
  if (precedent) {
    const candidates = precedent.accounts.map((account): Booking => ({ kind: 'account', account }));
    // Without a counterparty only the bank itself is known: its charges and interest. Anything else
    // rests on the text alone, which asks; so does what was booked once, or in two ways.
    if (
      precedent.agreed &&
      comparable(amount, precedent) &&
      (line.counterparty || bankAccounts.test(precedent.accounts[0]!))
    )
      return { outcome: 'match', reasons: ['precedent'], booking: candidates[0]! };
    if (candidates.length)
      return {
        outcome: 'ask',
        reasons: ['precedent', ...(line.counterparty ? [] : (['words'] as const))],
        candidates: [...candidates, ...(open.outcome === 'ask' ? open.candidates : [])],
      };
  }
  if (open.outcome === 'ask') return open;
  const words = folded(line.text);
  const hinted =
    paid && /\bcomision/.test(words) ? '627' : !paid && /\bdobanda/.test(words) ? '766' : null;
  return hinted
    ? {
        outcome: 'ask',
        reasons: ['words'],
        candidates: [{ kind: 'account', account: hinted }],
      }
    : open;
}

/** What each payment of a batch is, by its number from 1 (`matchParts`). */
export type PartMatch = { part: number; line: BankLine; match: Match };

/** The payments of an entry as lines of their own. */
export const partLines = (line: BankLine, parts: readonly BankPart[]) =>
  parts.map((part): BankLine => ({
    ...line,
    amountMinor: part.amountMinor ?? line.amountMinor,
    text: part.text,
    counterparty: part.counterparty,
    counterpartyAccount: part.counterpartyAccount,
    // The entry's code, description and account are the batch's, not a payment's.
    transactionCode: null,
    description: null,
    accountUnread: false,
  }));

/**
 * Explains the payments a bank booked as one entry, each by itself, against what the others leave
 * open: those whose text names an invoice first, so that an amount alone never takes it from them.
 * `fixed` are those a person explained. Null when the entry does not state each payment's amount,
 * or they are not together its own.
 */
export function matchParts(
  line: BankLine,
  parts: readonly BankPart[],
  treasuryAccountId: string,
  context: MatchContext,
  fixed: ReadonlyMap<number, (line: BankLine, context: MatchContext) => Booking | null> = new Map(),
): PartMatch[] | null {
  if (
    parts.length < 2 ||
    parts.some(
      (part) => part.amountMinor === null || part.amountMinor > 0n !== line.amountMinor > 0n,
    ) ||
    parts.reduce((sum, part) => sum + part.amountMinor!, 0n) !== line.amountMinor
  )
    return null;
  const lines = partLines(line, parts);
  let positions = context.positions;
  const found = new Map<number, Match>();
  const take = (at: number, match: Match) => {
    found.set(at, match);
    if (match.outcome !== 'match' || match.booking.kind !== 'settle') return;
    const taken = new Map(match.booking.allocations.map((item) => [item.openItem, item.minor]));
    positions = positions.map((item) =>
      taken.has(item.id)
        ? { ...item, outstandingMinor: item.outstandingMinor - taken.get(item.id)! }
        : item,
    );
  };
  for (const [at, explain] of fixed) {
    const own = lines[at - 1];
    const booking = own && explain(own, { ...context, positions });
    if (booking) take(at, { outcome: 'match', reasons: [], booking });
  }
  const look = (own: BankLine) => matchMovement(own, treasuryAccountId, { ...context, positions });
  const each = (wanted: (match: Match) => boolean) =>
    lines.forEach((own, index) => {
      if (found.has(index + 1)) return;
      const match = look(own);
      if (wanted(match)) take(index + 1, match);
    });
  each((match) => match.outcome === 'match' && match.reasons.includes('number'));
  each((match) => match.outcome === 'match');
  // What is left is asked about on what all the others leave.
  each(() => true);
  return lines.map((own, index) => ({ part: index + 1, line: own, match: found.get(index + 1)! }));
}

/** What a posting policy may be allowed to post of the engine's own proposals (its `prepared`
 * condition): nothing that rests on an earlier booking, on a part of an amount or on words alone. */
export const preparedKinds = ['bank_fee', 'own_transfer', 'exact_invoice'] as const;
export type PreparedKind = (typeof preparedKinds)[number];

/** Which of them a proposal is, by its treatment, the reasons kept with it and the accounts it
 * books: a fee the bank's code and its text both name, a transfer between the company's accounts,
 * invoices named by their exact numbers and paid to the ban to their own partner. Null for anything
 * else. Whether a payment's account is one a person approved before is looked up when a policy is
 * about to post it, as it may change after the proposal (`paidBefore`, engine). */
export function preparedKindOf(
  treatment: string,
  reasons: readonly string[],
  accounts: readonly string[],
): PreparedKind | null {
  if (treatment !== 'bank.settle') return null;
  if (reasons.length === 2 && reasons.includes('bank_code') && reasons.includes('words'))
    return accounts.some((account) => /^627(\.|$)/.test(account)) ? 'bank_fee' : null;
  if (reasons.length === 1 && reasons[0] === 'own_account') return 'own_transfer';
  // An account only the partner's invoice gives proves nothing: whoever sent it wrote it.
  const partner: readonly string[] = partnerSigns.filter(
    (sign) => sign !== 'partner_stated_account',
  );
  return reasons.includes('number') &&
    reasons.includes('amount') &&
    reasons.some((reason) => partner.includes(reason)) &&
    reasons.every((reason) => ['number', 'amount', ...partner].includes(reason))
    ? 'exact_invoice'
    : null;
}
