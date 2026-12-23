import { divRound } from 'xfactura-core/money';
import type { D406FiledTransaction } from 'xfactura-core/ro/saft/read';
import type { LocalDate } from 'xfactura-core/time';
import { add, amount, decimal } from '../compare/decimal';
import type { DifferenceClass } from '../compare/differences';
import type { SagaDocuments, SagaInvoice } from '../read/saga-documents';
import type { MigrationJournalInput } from '../treatments/journal';
import { money, negate } from './amounts';
import type { OpeningBalance } from './opening';

type TaxEntry = MigrationJournalInput['taxEntries'][number];

/**
 * Why a transaction's deferred VAT names no invoice, each with the class of the differences it
 * causes:
 * - `DEFERRED_INVOICE_UNKNOWN`: no SAGA invoice is booked or settled by the note, or the
 *   invoice's own deferral names no invoice in the replayed books;
 * - `DEFERRED_INVOICE_SHARED`: the note books several invoices, or settles several whose VAT
 *   on collection (SAGA's TVAINC) does not split its 4428 lines exactly;
 * - `DEFERRED_INVOICE_MISMATCH`: the note's deferred VAT does not reconcile with the invoice's,
 *   rate by rate (VAT and base), direction or VAT on collection, or a release takes more than
 *   the invoice still defers or does not move it whole to 4426 or 4427;
 * - `DEFERRED_INVOICE_DOCUMENT`: the invoice is found but its document cannot be recorded (its
 *   partner has no fiscal code, its lines no VAT rate, the engine refused it);
 * - `OPENING_DEFERRED_CARRIED`: the note releases an invoice booked before the opening, whose
 *   deferral the opening carried as `CARRIED`.
 */
export const deferredCauses = {
  DEFERRED_INVOICE_UNKNOWN: 'missing-evidence',
  DEFERRED_INVOICE_SHARED: 'unsupported',
  DEFERRED_INVOICE_MISMATCH: 'source-inconsistency',
  DEFERRED_INVOICE_DOCUMENT: 'unsupported',
  OPENING_DEFERRED_CARRIED: 'unsupported',
} as const satisfies Record<string, Exclude<DifferenceClass, 'unclassified'>>;
export type DeferredCause = keyof typeof deferredCauses;

/**
 * The clearing account without a control that the opening carry posts against, as the
 * migration guide (docs/MIGRATION.md) has the general opening hold the carried items' net.
 */
export const carryCounterAccount = '473';

const invoiceKey = (invoice: SagaInvoice) => `${invoice.direction}:${invoice.id}`;
const rateOfCode = (code: string) => {
  const rate = /^S-(\d{1,2}(?:\.\d{1,2})?)$/.exec(code)?.[1];
  return rate === undefined ? null : amount(rate);
};
const positive = (value: string | null) => {
  const parsed = value === null ? null : decimal(value);
  return parsed !== null && parsed.units > 0n;
};
const push = <K, V>(map: Map<K, V[]>, key: K, value: V) => {
  const list = map.get(key);
  if (list) {
    if (!list.includes(value)) list.push(value);
  } else map.set(key, [value]);
};
/** An amount in bani, from lei with at most two decimals; null otherwise. */
const bani = (value: string | null | undefined): bigint | null => {
  const text = money(value ?? undefined);
  return text === null ? null : BigInt(text.replace('.', ''));
};
const lei = (value: bigint) => {
  const absolute = value < 0n ? -value : value;
  const text = `${absolute / 100n}.${String(absolute % 100n).padStart(2, '0')}`;
  return value < 0n ? `-${text}` : text;
};
const synthetic = (account: string | undefined) => account?.split('.')[0];

/** What a note releases of one invoice, as SAGA's NOTE_FACTURI states it. */
export type SagaRelease = {
  invoice: SagaInvoice;
  /** SAGA's TVAINC for the invoice in the note, in bani; null when SAGA does not state it. */
  vat: bigint | null;
};

/** SAGA's invoices by the notes that book and settle them. */
export class SagaInvoiceIndex {
  private readonly booked = new Map<string, SagaInvoice[]>();
  private readonly settled = new Map<string, SagaInvoice[]>();

  constructor(readonly documents: SagaDocuments) {
    for (const invoice of documents.invoices) {
      if (invoice.booking) push(this.booked, invoice.booking.noteId, invoice);
      for (const settlement of [...invoice.settlements, ...invoice.settlementsAfterAsOf])
        push(this.settled, settlement.noteId, invoice);
    }
  }

  bookedBy(noteId: string | undefined): SagaInvoice[] {
    return noteId ? (this.booked.get(noteId) ?? []) : [];
  }

  /**
   * The invoices under VAT on collection a note settles and the VAT it releases of each (the
   * sum of SAGA's TVAINC over the note's rows for the invoice): those whose TVAINC is zero
   * release nothing and are left out.
   */
  releasesBy(noteId: string | undefined): SagaRelease[] {
    const releases: SagaRelease[] = [];
    for (const invoice of noteId ? (this.settled.get(noteId) ?? []) : []) {
      if (invoice.cashVat !== true) continue;
      const rows = [...invoice.settlements, ...invoice.settlementsAfterAsOf].filter(
        (settlement) => settlement.noteId === noteId,
      );
      const amounts = rows.map((row) => (row.tvainc === null ? null : bani(row.tvainc)));
      const vat = amounts.some((value) => value === null)
        ? null
        : amounts.reduce((sum, value) => sum! + value!, 0n);
      if (vat === 0n) continue;
      releases.push({ invoice, vat });
    }
    return releases;
  }

  /**
   * The invoices booked by `asOf` whose VAT is deferred (SAGA's TVAI) and which were unpaid that
   * day, as `readSagaDocuments` read them with that `asOf`; `unknown` counts those whose unpaid
   * amount the reader could not state.
   */
  unpaidDeferred(asOf: string): { invoices: SagaInvoice[]; unknown: number } {
    const invoices: SagaInvoice[] = [];
    let unknown = 0;
    for (const invoice of this.documents.invoices) {
      if (invoice.cashVat !== true || !invoice.bookingDate || invoice.bookingDate > asOf) continue;
      if (invoice.unpaidAsOf === null) unknown++;
      else if (positive(invoice.unpaidAsOf)) invoices.push(invoice);
    }
    return { invoices, unknown };
  }

  /**
   * The last day some of `invoices` stays unpaid, by their settlements: null when one is still
   * unpaid in the dump or one of its settlements has no date.
   */
  openUntil(invoices: readonly SagaInvoice[]): string | null | undefined {
    let last: string | undefined;
    for (const invoice of invoices) {
      if (invoice.unpaid === null || positive(invoice.unpaid)) return null;
      for (const settlement of invoice.settlementsAfterAsOf) {
        if (settlement.date === null) return null;
        if (last === undefined || settlement.date > last) last = settlement.date;
      }
    }
    return last;
  }
}

/** How a purchase carried at the opening is deducted, as its release notes in the filings show. */
export type ReleaseDeduction = 'full' | 'noRelease' | 'partial';

/**
 * How a purchase under VAT on collection is deducted, read from the notes that release it in the
 * replayed filings (its booking note lies before them): `full` when every such note moves to
 * 4426 the whole VAT it takes from 4428, each 4428 credit matched by a 4426 debit of the same
 * amount, and its 4428 credits are the VAT SAGA releases with it (TVAINC of the note's
 * invoices); `noRelease` when no note of the filings releases it yet; `partial` otherwise.
 */
export function releaseDeduction(
  invoice: SagaInvoice,
  index: SagaInvoiceIndex,
  filed: ReadonlyMap<string, readonly D406FiledTransaction[]>,
  accountOf: (sourceAccount: string | undefined) => string | undefined,
): ReleaseDeduction {
  const notes = [
    ...new Set(
      invoice.settlementsAfterAsOf
        .filter((settlement) => settlement.tvainc === null || bani(settlement.tvainc) !== 0n)
        .map((settlement) => settlement.noteId),
    ),
  ].filter((note) => filed.has(note));
  if (!notes.length) return 'noRelease';
  for (const note of notes) {
    const transactions = filed.get(note)!;
    const credits: bigint[] = [];
    const debits: bigint[] = [];
    for (const transaction of transactions)
      for (const line of transaction.lines) {
        const value = bani(line.amount?.amount);
        const family = synthetic(accountOf(line.account));
        if (value === null) return 'partial';
        if (family === '4428' && line.side === 'credit') credits.push(value);
        else if (family === '4428') credits.push(-value);
        else if (family === '4426' && line.side === 'debit') debits.push(value);
      }
    const released = index.releasesBy(note);
    if (released.some((item) => item.vat === null)) return 'partial';
    const total = released.reduce((sum, item) => sum + item.vat!, 0n);
    if (credits.reduce((sum, value) => sum + value, 0n) !== total || !total) return 'partial';
    const left = [...debits];
    for (const credit of credits) {
      const at = left.indexOf(credit);
      if (at < 0) return 'partial';
      left.splice(at, 1);
    }
  }
  return 'full';
}

/** How a purchase carried at the opening is deducted, as its booking note in SAGA shows it. */
export type BookingDeduction =
  'full' | 'bookingNoteMissing' | 'bookingNoteShared' | 'bookingNoteDiffers';

/**
 * How a purchase under VAT on collection is deducted, read from its booking note in SAGA's own
 * REGISTRU, which the dump keeps from before the filings: `full` when the note books this invoice
 * alone, every row credits the invoice's supplier account, the rows debiting 4428 hold exactly the
 * invoice's VAT and the others exactly its base, so that none of its VAT goes to another account;
 * `bookingNoteMissing` without the note's rows; `bookingNoteShared` when it books other invoices
 * too; `bookingNoteDiffers` otherwise.
 */
export function bookingDeduction(invoice: SagaInvoice, index: SagaInvoiceIndex): BookingDeduction {
  const noteId = invoice.booking?.noteId;
  const note = noteId === undefined ? undefined : index.documents.notes[noteId];
  if (!note?.rows.length) return 'bookingNoteMissing';
  if (index.bookedBy(noteId).length !== 1) return 'bookingNoteShared';
  const vat = bani(invoice.vat);
  const base = bani(invoice.base);
  if (vat === null || base === null || vat <= 0n || !invoice.partnerAccount)
    return 'bookingNoteDiffers';
  let deferred = 0n;
  let rest = 0n;
  for (const row of note.rows) {
    const value = bani(row.amount);
    if (value === null || row.creditAccount !== invoice.partnerAccount) return 'bookingNoteDiffers';
    if (synthetic(row.debitAccount ?? undefined) === '4428') deferred += value;
    else rest += value;
  }
  return deferred === vat && rest === base ? 'full' : 'bookingNoteDiffers';
}

/** A party as an invoice document names it. */
export type DocumentParty = { name: string; taxId: string; country: string };

/** What `evidence.record` and `documents.record` take for one SAGA invoice. */
export type InvoiceDocumentInput = {
  kind: 'invoice.received' | 'invoice.issued';
  filename: string;
  text: string;
  body: Record<string, unknown>;
  citations: Record<string, { page: number; line: number; text: string }>;
};

/**
 * One SAGA invoice as an extracted document: a text file stating the SAGA rows it comes from
 * (the INTRARI or IESIRI header, the INTR_DET or IES_DET lines), the partner as the mapping
 * created it and the company as the D406 header states it, and the body read from them, each
 * field cited to its line. Amounts are SAGA's own; the tax breakdown adds the lines of each rate.
 * A line without a positive VAT rate, an amount with more than two decimals or a negative total
 * is not read (credit notes and exempt lines are not recorded this way).
 */
export function invoiceDocument(
  invoice: SagaInvoice,
  partnerParty: DocumentParty,
  companyParty: DocumentParty,
): InvoiceDocumentInput | { code: string } {
  // One fact per line: free text keeps no line break of its own.
  const flat = (text: string) => text.replace(/\s+/g, ' ').trim();
  const partner = { ...partnerParty, name: flat(partnerParty.name) };
  const company = { ...companyParty, name: flat(companyParty.name) };
  const number = flat(invoice.number ?? '');
  const purchase = invoice.direction === 'purchase';
  const table = purchase ? 'INTRARI' : 'IESIRI';
  const id = purchase ? 'ID_INTRARE' : 'ID_IESIRE';
  const lines: string[] = [];
  const citations: InvoiceDocumentInput['citations'] = {};
  const line = (text: string, cited: Record<string, string> = {}) => {
    lines.push(text);
    for (const [field, value] of Object.entries(cited))
      citations[field] = { page: 1, line: lines.length, text: value };
  };
  const net = money(invoice.base ?? undefined);
  const tax = money(invoice.vat ?? undefined);
  const gross = money(invoice.total ?? undefined);
  if (!number || !invoice.bookingDate) return { code: 'DOCUMENT_FIELDS' };
  if (net === null || tax === null || gross === null) return { code: 'DOCUMENT_AMOUNT' };
  if ([net, tax, gross].some((value) => value.startsWith('-'))) return { code: 'DOCUMENT_CREDIT' };
  line(`SAGA ${table} ${id}=${invoice.id}`);
  line(`${purchase ? 'NR_INTRARE' : 'NR_IESIRE'}=${number}`, { number });
  line(`DATA=${invoice.bookingDate}`, { issueDate: invoice.bookingDate });
  const due = invoice.dueDate && invoice.dueDate >= invoice.bookingDate ? invoice.dueDate : null;
  if (due) line(`SCADENT=${due}`, { dueDate: due });
  line(`TVAI=${invoice.tvai ?? ''}`);
  line(`BAZA_TVA=${net}`, { 'totals.net': net });
  line(`TVA=${tax}`, { 'totals.tax': tax });
  line(`TOTAL=${gross}`, { 'totals.gross': gross });
  const role = purchase ? 'supplier' : 'customer';
  const own = purchase ? 'customer' : 'supplier';
  line(
    `PARTENER COD=${invoice.partnerCode ?? ''} DENUMIRE=${partner.name} COD_FISCAL=${partner.taxId} TARA=${partner.country}`,
    {
      [`${role}.name`]: partner.name,
      [`${role}.taxId`]: partner.taxId,
      [`${role}.country`]: partner.country,
    },
  );
  line(`COMPANIE DENUMIRE=${company.name} COD_FISCAL=${company.taxId}`, {
    [`${own}.name`]: company.name,
    [`${own}.taxId`]: company.taxId,
  });
  const detail = purchase ? 'INTR_DET' : 'IES_DET';
  const bodyLines: Record<string, unknown>[] = [];
  const rates = new Map<string, { base: string; tax: string }>();
  for (const [index, item] of invoice.lines.entries()) {
    const value = money(item.net ?? undefined);
    const vat = money(item.vat ?? undefined);
    const rate = item.rate === null ? null : amount(item.rate);
    if (value === null || vat === null) return { code: 'DOCUMENT_AMOUNT' };
    if (rate === null || !positive(rate) || !/^[1-9]\d{0,2}(\.\d{1,4})?$/.test(rate))
      return { code: 'DOCUMENT_LINE_RATE' };
    const text = flat(item.text ?? '').slice(0, 1000);
    line(
      `${detail} ID_U=${item.id ?? ''} DENUMIRE=${text} VALOARE=${value} TVA_ART=${rate} TVA_DED=${vat}`,
      {
        ...(text.trim() ? { [`lines.${index}.description`]: text } : {}),
        [`lines.${index}.net`]: `VALOARE=${value}`,
        [`lines.${index}.vatRate`]: `TVA_ART=${rate}`,
      },
    );
    bodyLines.push({ description: text, net: value, vatCategory: 'S', vatRate: rate });
    const sum = rates.get(rate) ?? { base: '0', tax: '0' };
    rates.set(rate, { base: add(sum.base, value)!, tax: add(sum.tax, vat)! });
  }
  if (!bodyLines.length) return { code: 'DOCUMENT_LINES' };
  const taxes = [...rates].map(([rate, sum]) => ({
    base: money(sum.base),
    tax: money(sum.tax),
    category: 'S',
    rate,
    exemptionReason: null,
  }));
  if (taxes.some((item) => item.base === null || item.tax === null || item.base.startsWith('-')))
    return { code: 'DOCUMENT_CREDIT' };
  const parties = { [role]: partner, [own]: company };
  return {
    kind: purchase ? 'invoice.received' : 'invoice.issued',
    filename: `saga-${table.toLowerCase()}-${invoice.id}.txt`,
    text: `${lines.join('\n')}\n`,
    body: {
      number,
      issueDate: invoice.bookingDate,
      ...(due ? { dueDate: due } : {}),
      currency: 'RON',
      supplier: parties.supplier,
      customer: parties.customer,
      ...(invoice.cashVat === true ? { vatOnCollection: true } : {}),
      lines: bodyLines,
      taxes,
      totals: { net, tax, gross },
    },
    citations,
  };
}

/** A recorded invoice document: its id, party and the attributes its tax entries carry. */
export type RecordedInvoice = {
  documentId: string;
  partyId: string;
  /** As the engine's recognition writes them (`vatEntry` and VAT on collection). */
  attributes: Record<string, string>;
};

/** Records an invoice's document for a party, once, or says why it cannot. */
export type InvoiceRecorder = (
  invoice: SagaInvoice,
  partyId: string,
) => Promise<RecordedInvoice | { code: string }>;

/** The attributes of a recorded invoice document's tax entries (core `vatEntry`). */
export function nativeAttributes(
  invoice: SagaInvoice,
  documentId: string,
  partner: DocumentParty,
): Record<string, string> {
  return {
    documentType: 'invoice',
    number: invoice.number ?? '',
    counterpartyTaxId: partner.taxId,
    counterpartyCountry: partner.country,
    cashVat: invoice.direction === 'purchase' ? 'supplier' : 'own',
    invoice: documentId,
  };
}
/** Base, VAT and deductible VAT, in bani. */
type Share = { base: bigint; tax: bigint; deductible: bigint };
const none = (): Share => ({ base: 0n, tax: 0n, deductible: 0n });

/** One rate of an invoice's deferral in the replayed books, and what was released of it. */
type Category = {
  key: string;
  code: string;
  /** The invoice's tax point; null for an invoice the opening carried as a balance. */
  taxPoint: LocalDate | null;
  deferred: Share;
  released: Share;
};

/**
 * An invoice's deferred entries as its categories, one per code: the entries of one code (a
 * booking note's blocks, one per expense line) merged into one category holding their base, VAT
 * and deductible VAT summed, as the engine's own invoice holds one entry per rate. A merged
 * category keeps its first entry's key and tax point, which a release names as its origin.
 */
function categoriesOf(
  entries: readonly {
    key: string;
    code: string;
    taxPoint: LocalDate;
    base: string;
    amount: string;
    deductible: string;
  }[],
): Category[] {
  const byCode = new Map<string, Category>();
  for (const entry of entries) {
    const deferred = {
      base: bani(entry.base) ?? 0n,
      tax: bani(entry.amount) ?? 0n,
      deductible: bani(entry.deductible) ?? 0n,
    };
    const category = byCode.get(entry.code);
    if (!category) {
      byCode.set(entry.code, {
        key: entry.key,
        code: entry.code,
        taxPoint: entry.taxPoint,
        deferred,
        released: none(),
      });
      continue;
    }
    category.deferred.base += deferred.base;
    category.deferred.tax += deferred.tax;
    category.deferred.deductible += deferred.deductible;
  }
  return [...byCode.values()];
}

/** An invoice's deferral in the replayed books: its entry, document and rates. */
type Origin = {
  entryId: string | null;
  documentId: string | null;
  partyId: string | null;
  direction: 'input' | 'output';
  attributes: Record<string, string>;
  categories: Category[];
  /** Held by the opening's 4428 as `CARRIED`, without an entry or VAT period of its own. */
  carried: boolean;
};

/**
 * What one share of a rate releases: the VAT the note takes from 4428, and the base and
 * deductible VAT that go with it, rounded cumulatively as the engine's release rounds its share
 * (round(deferred × released so far / deferred VAT) less what was released before), so that the
 * last release takes exactly what is left. Null when it releases nothing or more than is left.
 */
function shareOf(category: Category, tax: bigint): Share | null {
  const after = category.released.tax + tax;
  if (tax <= 0n || after > category.deferred.tax) return null;
  const cumulative = (field: 'base' | 'deductible') =>
    divRound(category.deferred[field] * after, category.deferred.tax, 'halfAwayFromZero');
  return {
    base: cumulative('base') - category.released.base,
    tax,
    deductible: cumulative('deductible') - category.released.deductible,
  };
}

/**
 * Parts on lines: each part goes whole on one line of its code (a line without a code of its
 * own takes any), and every line holds exactly its amount. Backtracking over a handful of parts;
 * null when no such placing exists.
 */
function place(
  parts: readonly { code: string; amount: bigint }[],
  slots: readonly { amount: bigint; code: string | undefined }[],
): number[] | null {
  if (parts.length > 12) return null;
  const left = slots.map((slot) => slot.amount);
  const placed: number[] = [];
  const step = (index: number): boolean => {
    if (index === parts.length) return left.every((value) => value === 0n);
    const part = parts[index]!;
    for (const [at, slot] of slots.entries()) {
      if (slot.code !== undefined && slot.code !== part.code) continue;
      if (left[at]! < part.amount) continue;
      left[at] = left[at]! - part.amount;
      placed[index] = at;
      if (step(index + 1)) return true;
      left[at] = left[at]! + part.amount;
    }
    return false;
  };
  return step(0) ? placed : null;
}

/**
 * An invoice whose release the replay left under a cause, so that the engine still defers it:
 * its direction, earliest tax point and the release's month, and the base and VAT (deductible
 * for a purchase) the release takes of it, in lei, as the engine's release would have taken them
 * (`shareOf`): from the note's 4428 lines for a note settling one invoice (by their codes for an
 * invoice of several rates), from SAGA's TVAINC for an invoice of one rate among several. Absent
 * when neither states it.
 */
export type LeftOpen = {
  direction: 'purchase' | 'sale';
  taxPoint: string;
  month: string;
  base?: string;
  vat?: string;
};

/** How a transaction's deferral or release ended. */
export type DeferredOutcome = 'linked' | 'carried' | DeferredCause | 'TRANSACTION_REFUSED';
export type DeferredKind = 'booking' | 'release';

/** What a transaction's deferred VAT became. */
export type Linked = {
  input: MigrationJournalInput;
  /** The first cause of the transaction, `OPENING_DEFERRED_CARRIED` for a carried release. */
  cause?: DeferredCause;
  /** The invoices the transaction books or releases, by SAGA direction and id (private). */
  invoices: string[];
  notes: string[];
  /**
   * What the transaction leaves for the VAT return without its invoice: `deferred`, the VAT
   * periods of its deferred entries naming no invoice (D300_DEFERRED from then on); `deducted`,
   * those of release entries deducting VAT that is no VAT of the period (D300_DEDUCTED).
   */
  unattributed: { effect: 'deferred' | 'deducted'; month: string }[];
  /**
   * The invoices a release left under a cause still defers in the engine, as the replay booked
   * them: by direction, earliest tax point and the release's month, and what the release would
   * have taken of each (`LeftOpen`).
   */
  leftOpen: LeftOpen[];
  /** The transaction books (debits 4428 by an operation) or releases (another 4428 line). */
  kinds: Partial<Record<DeferredKind, DeferredOutcome>>;
  /** Counts the transaction posted, and its links in the run's state. */
  commit: (entryId: string) => void;
  /** Counts the transaction refused by the engine: a link it would have made is not made. */
  refuse: () => void;
};

const deferredRelease = (invoice: SagaInvoice) =>
  invoice.direction === 'purchase' ? 'payment' : 'collection';
/** The replay's trace of the filed block an entry comes from. */
const traceAttributes = ['saftTaxType', 'saftTaxCode', 'role', 'sourceLine', 'sourceBlock'];

/**
 * The replay's links between SAGA's invoices and the deferred VAT of the notes it replays.
 * Every transaction with a line on 4428 is a candidate: a booking when an operation books the
 * line, a release otherwise (a marker, a release code, or no block). A booking whose
 * TransactionID books exactly one SAGA invoice under VAT on collection, whose VAT reconciles with
 * the invoice's rate by rate, gets the invoice's document on its deferred entries, as the
 * engine's recognition writes them. A release whose TransactionID settles invoices the books
 * know (SAGA's NOTE_FACTURI), each with the VAT SAGA releases of it (TVAINC), gets per invoice
 * and rate the engine's two release entries: the chargeable side on 4426 or 4427, exigible, and
 * the deferred side on 4428, each naming the invoice, its party and the deferral it takes from.
 * Anything else keeps its entries as filed and is counted under a cause; each candidate ends
 * linked, carried or under exactly one cause.
 */
export class DeferredLinks {
  private readonly origins = new Map<string, Origin>();
  private readonly causes = new Map<string, DeferredCause>();
  private readonly carried = new Map<string, SagaInvoice>();
  readonly counts = {
    bookings: { candidates: 0, linked: 0, causes: {} as Record<string, number> },
    releases: { candidates: 0, linked: 0, carried: 0, causes: {} as Record<string, number> },
    documentRefusals: {} as Record<string, number>,
  };

  constructor(readonly index: SagaInvoiceIndex) {}

  /** Each kind's candidates against its outcomes: true when every candidate has one. */
  balanced(): boolean {
    const sum = (map: Record<string, number>) => Object.values(map).reduce((a, b) => a + b, 0);
    const { bookings, releases } = this.counts;
    return (
      bookings.candidates === bookings.linked + sum(bookings.causes) &&
      releases.candidates === releases.linked + releases.carried + sum(releases.causes)
    );
  }

  /** Counts a candidate the translation refused, before any link: its kind as its lines say. */
  refusedBeforeLink(kind: DeferredKind) {
    this.outcome(kind, 'TRANSACTION_REFUSED');
  }

  private outcome(kind: DeferredKind, outcome: DeferredOutcome) {
    const counts = kind === 'booking' ? this.counts.bookings : this.counts.releases;
    counts.candidates++;
    if (outcome === 'linked') counts.linked++;
    else if (outcome === 'carried' && kind === 'release') this.counts.releases.carried++;
    else counts.causes[outcome] = (counts.causes[outcome] ?? 0) + 1;
  }

  /** The deferral the opening carry posted for an invoice, by the carry's entry and taxes. */
  carriedByTreatment(
    invoice: SagaInvoice,
    recorded: RecordedInvoice,
    entryId: string,
    taxes: {
      key: string;
      code: string;
      taxPoint: string;
      base: string;
      amount: string;
      deductible: string;
      attributes: Record<string, string>;
    }[],
  ) {
    const own = taxes.filter((tax) => tax.attributes.invoice === recorded.documentId);
    this.origins.set(invoiceKey(invoice), {
      entryId,
      documentId: recorded.documentId,
      partyId: recorded.partyId,
      direction: invoice.direction === 'purchase' ? 'input' : 'output',
      attributes: recorded.attributes,
      categories: categoriesOf(own.map((tax) => ({ ...tax, taxPoint: tax.taxPoint as LocalDate }))),
      carried: false,
    });
  }

  /** The document the replay recorded for an invoice's deferral, null when it recorded none. */
  documentOf(invoice: SagaInvoice): string | null {
    return this.origins.get(invoiceKey(invoice))?.documentId ?? null;
  }

  /** Invoices booked before the opening whose deferral the opening carried as `CARRIED`. */
  carriedAsBalance(invoices: readonly SagaInvoice[]) {
    for (const invoice of invoices) this.carried.set(invoiceKey(invoice), invoice);
  }

  /**
   * An invoice the opening carried as a balance, as SAGA's lines state it rate by rate: its
   * releases take from no entry, their deferred side in no VAT period, as `CARRIED` is.
   */
  private carriedOrigin(invoice: SagaInvoice): Origin | null {
    const key = invoiceKey(invoice);
    const known = this.origins.get(key);
    if (known) return known;
    const rates = new Map<string, Share>();
    for (const line of invoice.lines) {
      const net = bani(line.net);
      const vat = bani(line.vat);
      const rate = line.rate === null ? null : amount(line.rate);
      if (net === null || vat === null || rate === null) return null;
      if (vat === 0n) continue;
      const sum = rates.get(rate) ?? none();
      rates.set(rate, {
        base: sum.base + net,
        tax: sum.tax + vat,
        deductible: sum.deductible + vat,
      });
    }
    if (!rates.size) return null;
    const origin: Origin = {
      entryId: null,
      documentId: null,
      partyId: null,
      direction: invoice.direction === 'purchase' ? 'input' : 'output',
      attributes: {},
      categories: [...rates].map(([rate, deferred]) => ({
        key: '',
        code: `S-${rate}`,
        taxPoint: null,
        deferred,
        released: none(),
      })),
      carried: true,
    };
    this.origins.set(key, origin);
    return origin;
  }

  async link(
    transactionId: string | undefined,
    input: MigrationJournalInput,
    linkedInvoices: number,
    record: InvoiceRecorder,
    when: { date: LocalDate; month: string },
  ): Promise<Linked> {
    let taxes: TaxEntry[] = input.taxEntries.map((entry) => ({
      ...entry,
      attributes: { ...entry.attributes },
    }));
    const lines = input.lines.map((line) => ({ ...line }));
    const newItems = input.newItems.map((item) => ({ ...item }));
    const notes: string[] = [];
    const invoices: string[] = [];
    const commits: ((entryId: string) => void)[] = [];
    const kinds: Linked['kinds'] = {};

    // The invoice the note books: its deferred entries name it.
    const bookings = taxes.filter(
      (entry) =>
        entry.attributes.role === 'operation' &&
        entry.exigibility === null &&
        entry.taxPeriod !== null,
    );
    if (bookings.length) {
      const booked = this.index.bookedBy(transactionId);
      const invoice = booked.length === 1 && linkedInvoices <= 1 ? booked[0]! : undefined;
      let cause: DeferredCause | undefined;
      if (linkedInvoices > 1 || booked.length > 1) cause = 'DEFERRED_INVOICE_SHARED';
      else if (!invoice) cause = 'DEFERRED_INVOICE_UNKNOWN';
      else if (!this.reconciles(invoice, bookings)) cause = 'DEFERRED_INVOICE_MISMATCH';
      else {
        // The invoice's partner is the one party of the note's lines.
        const parties = new Set(lines.flatMap((line) => line.partyId ?? []));
        const recorded =
          parties.size === 1 ? await record(invoice, [...parties][0]!) : { code: 'PARTY' };
        if ('code' in recorded) {
          this.counts.documentRefusals[recorded.code] =
            (this.counts.documentRefusals[recorded.code] ?? 0) + 1;
          cause = 'DEFERRED_INVOICE_DOCUMENT';
        } else {
          for (const entry of bookings) {
            entry.documentId = recorded.documentId;
            entry.partyId = recorded.partyId;
            Object.assign(entry.attributes, recorded.attributes);
          }
          // The invoice's open item carries its document, as the engine's recognition opens it.
          const refs = new Set(
            lines
              .filter((line) => line.partyId === recorded.partyId)
              .flatMap((line) => line.newItem ?? []),
          );
          if (refs.size === 1) {
            const item = newItems.find((candidate) => candidate.ref === [...refs][0]);
            if (item) item.documentId = recorded.documentId;
          }
          const key = invoiceKey(invoice);
          commits.push((entryId) =>
            this.origins.set(key, {
              entryId,
              documentId: recorded.documentId,
              partyId: recorded.partyId,
              direction: bookings[0]!.direction,
              attributes: recorded.attributes,
              categories: categoriesOf(bookings),
              carried: false,
            }),
          );
        }
      }
      if (invoice) invoices.push(invoiceKey(invoice));
      if (cause) for (const item of booked) this.causes.set(invoiceKey(item), cause);
      kinds.booking = cause ?? 'linked';
    }

    // The invoices the note settles: its releases name them.
    const deferredLines = lines.flatMap((line, l) =>
      synthetic(line.account) === '4428' &&
      !taxes.some((entry) => entry.line === l && entry.attributes.role === 'operation')
        ? [l]
        : [],
    );
    if (deferredLines.length) {
      const released = this.release(transactionId, lines, taxes, deferredLines, when);
      invoices.push(...released.invoices);
      if (released.carried) notes.push('CARRIED_RELEASE');
      if ('taxes' in released) {
        taxes = released.taxes;
        commits.push(released.commit);
      }
      kinds.release = released.outcome;
    }

    const causes = Object.values(kinds).filter(
      (outcome): outcome is DeferredCause => outcome in deferredCauses,
    );
    const cause =
      causes[0] ?? (kinds.release === 'carried' ? 'OPENING_DEFERRED_CARRIED' : undefined);
    const months = (filter: (entry: TaxEntry) => boolean) =>
      [...new Set(taxes.filter(filter).map((entry) => entry.taxPeriod!))].sort();
    const unattributed = causes.length
      ? [
          ...months(
            (entry) =>
              entry.exigibility === null && entry.taxPeriod !== null && !entry.attributes.invoice,
          ).map((month) => ({ effect: 'deferred' as const, month })),
          // A release left as filed deducts on its 4426 marker VAT that is no VAT of the period.
          ...months(
            (entry) =>
              entry.direction === 'input' &&
              entry.exigibility !== null &&
              entry.taxPeriod !== null &&
              bani(entry.amount) === 0n &&
              (bani(entry.deductible) ?? 0n) !== 0n,
          ).map((month) => ({ effect: 'deducted' as const, month })),
        ]
      : [];
    // A release under a cause leaves the deferral of each invoice the replay booked open.
    const leftOpen =
      kinds.release !== undefined && kinds.release in deferredCauses
        ? this.leftOpen(transactionId, lines, taxes, deferredLines, when.month)
        : [];
    const count = (refused: boolean) => {
      for (const [kind, outcome] of Object.entries(kinds) as [DeferredKind, DeferredOutcome][])
        this.outcome(
          kind,
          refused && (outcome === 'linked' || outcome === 'carried')
            ? 'TRANSACTION_REFUSED'
            : outcome,
        );
    };
    return {
      input: { ...input, lines, newItems, taxEntries: taxes },
      ...(cause ? { cause } : {}),
      invoices: [...new Set(invoices)],
      notes,
      unattributed,
      leftOpen,
      kinds,
      commit: (entryId) => {
        for (const commit of commits) commit(entryId);
        count(false);
      },
      refuse: () => count(true),
    };
  }

  /**
   * The invoices a release under a cause leaves deferred in the engine (`LeftOpen`): those the
   * replay booked, with what the release takes of each when the note or SAGA states it.
   */
  private leftOpen(
    transactionId: string | undefined,
    lines: readonly MigrationJournalInput['lines'][number][],
    taxes: readonly TaxEntry[],
    deferredLines: readonly number[],
    month: string,
  ): LeftOpen[] {
    const releasing = this.index.releasesBy(transactionId);
    // The VAT the note moves off 4428, by the code of each line's entries.
    const byCode = new Map<string, bigint>();
    let coded = true;
    for (const l of deferredLines) {
      const codes = new Set(taxes.filter((entry) => entry.line === l).map((entry) => entry.code));
      const value = bani(lines[l]!.amount) ?? 0n;
      const sale = releasing[0]?.invoice.direction === 'sale';
      // A purchase's release credits 4428, a sale's debits it.
      const released = (lines[l]!.side === 'C') !== sale ? value : -value;
      if (codes.size !== 1) coded = false;
      else byCode.set([...codes][0]!, (byCode.get([...codes][0]!) ?? 0n) + released);
    }
    const noteTotal = [...byCode.values()].reduce((sum, value) => sum + value, 0n);
    return releasing.flatMap(({ invoice, vat }) => {
      const origin = this.origins.get(invoiceKey(invoice));
      const points = (origin?.categories ?? []).flatMap((category) =>
        category.taxPoint ? [category.taxPoint] : [],
      );
      if (!origin || origin.carried || !points.length) return [];
      const item: LeftOpen = { direction: invoice.direction, taxPoint: points.sort()[0]!, month };
      let split: [Category, bigint][] | null = null;
      if (releasing.length === 1 && coded && byCode.size) {
        split =
          origin.categories.length === 1
            ? [[origin.categories[0]!, noteTotal]]
            : [...byCode].map(([code, tax]) => {
                const category = origin.categories.find((candidate) => candidate.code === code);
                return [category!, category ? tax : -1n];
              });
      } else if (vat !== null && origin.categories.length === 1)
        split = [[origin.categories[0]!, vat]];
      const shares = split?.map(([category, tax]) => (tax < 0n ? null : shareOf(category, tax)));
      if (!shares || shares.some((share) => share === null)) return [item];
      const sum = (field: keyof Share) =>
        shares.reduce((total, share) => total + share![field], 0n);
      return [
        {
          ...item,
          base: lei(sum('base')),
          vat: lei(invoice.direction === 'purchase' ? sum('deductible') : sum('tax')),
        },
      ];
    });
  }

  /**
   * A release: the invoices the note settles, the VAT it takes from each (the note's 4428 lines
   * for one invoice; SAGA's TVAINC of each when they add up to those lines), split by rate (one
   * rate; the codes of the 4428 lines for one invoice; what each rate has left when a shared note
   * releases all of an invoice), each share placed whole on the 4428 and the 4426 or 4427 lines
   * it moves between.
   */
  private release(
    transactionId: string | undefined,
    lines: readonly MigrationJournalInput['lines'][number][],
    taxes: readonly TaxEntry[],
    deferredLines: readonly number[],
    when: { date: LocalDate; month: string },
  ):
    | { outcome: DeferredOutcome; invoices: string[]; carried: boolean }
    | {
        outcome: DeferredOutcome;
        invoices: string[];
        carried: boolean;
        taxes: TaxEntry[];
        commit: () => void;
      } {
    const releasing = this.index.releasesBy(transactionId);
    const invoices = releasing.map((item) => invoiceKey(item.invoice));
    const fail = (outcome: DeferredCause) => ({ outcome, invoices, carried: false });
    if (!releasing.length) return fail('DEFERRED_INVOICE_UNKNOWN');
    const directions = new Set(releasing.map((item) => item.invoice.direction));
    if (directions.size !== 1) return fail('DEFERRED_INVOICE_MISMATCH');
    const sale = releasing[0]!.invoice.direction === 'sale';
    const direction = sale ? 'output' : 'input';
    const conflict = releasing.length > 1 ? 'DEFERRED_INVOICE_SHARED' : 'DEFERRED_INVOICE_MISMATCH';

    const origins: { origin: Origin; vat: bigint | null; invoice: SagaInvoice }[] = [];
    for (const item of releasing) {
      const key = invoiceKey(item.invoice);
      const origin = this.carried.has(key)
        ? this.carriedOrigin(item.invoice)
        : this.origins.get(key);
      if (!origin) return fail(this.causes.get(key) ?? 'DEFERRED_INVOICE_UNKNOWN');
      if (origin.direction !== direction) return fail('DEFERRED_INVOICE_MISMATCH');
      origins.push({ origin, vat: item.vat, invoice: item.invoice });
    }

    // A line's amount in the release's direction: debit-positive for input VAT.
    const signed = (l: number) => {
      const value = bani(lines[l]!.amount) ?? 0n;
      return (lines[l]!.side === 'D') === (direction === 'input') ? value : -value;
    };
    const own = (l: number) => taxes.filter((entry) => entry.line === l);
    const codeOf = (l: number) => {
      const codes = new Set(own(l).map((entry) => entry.code));
      return codes.size === 1 ? [...codes][0] : undefined;
    };
    const deferred = deferredLines.map((l) => ({ line: l, amount: -signed(l), code: codeOf(l) }));
    if (deferred.some((item) => item.amount <= 0n)) return fail('DEFERRED_INVOICE_MISMATCH');
    const total = deferred.reduce((sum, item) => sum + item.amount, 0n);

    // The VAT each invoice releases.
    let byInvoice: bigint[];
    if (origins.length === 1) {
      if (origins[0]!.vat !== null && origins[0]!.vat !== total)
        return fail('DEFERRED_INVOICE_MISMATCH');
      byInvoice = [total];
    } else {
      if (
        origins.some((item) => item.vat === null) ||
        origins.reduce((sum, item) => sum + item.vat!, 0n) !== total
      )
        return fail('DEFERRED_INVOICE_SHARED');
      byInvoice = origins.map((item) => item.vat!);
    }

    // Each rate's share.
    const parts: { origin: Origin; category: Category; share: Share; ledger: bigint }[] = [];
    for (const [i, { origin }] of origins.entries()) {
      let split: [Category, bigint][];
      if (origin.categories.length === 1) split = [[origin.categories[0]!, byInvoice[i]!]];
      else if (origins.length === 1) {
        const byCode = new Map<string, bigint>();
        for (const item of deferred) {
          if (!item.code) return fail('DEFERRED_INVOICE_MISMATCH');
          byCode.set(item.code, (byCode.get(item.code) ?? 0n) + item.amount);
        }
        split = [];
        for (const [code, tax] of byCode) {
          const category = origin.categories.find((candidate) => candidate.code === code);
          if (!category) return fail('DEFERRED_INVOICE_MISMATCH');
          split.push([category, tax]);
        }
      } else {
        // An invoice of several rates among others: only a payment releasing all it still
        // defers splits without a guess, each rate taking what it has left.
        const left = origin.categories.map(
          (category) => [category, category.deferred.tax - category.released.tax] as const,
        );
        if (left.reduce((sum, [, tax]) => sum + tax, 0n) !== byInvoice[i])
          return fail('DEFERRED_INVOICE_SHARED');
        split = left.filter(([, tax]) => tax !== 0n).map(([category, tax]) => [category, tax]);
      }
      for (const [category, tax] of split) {
        const share = shareOf(category, tax);
        if (!share) return fail('DEFERRED_INVOICE_MISMATCH');
        parts.push({
          origin,
          category,
          share,
          ledger: direction === 'input' ? share.deductible : share.tax,
        });
      }
    }

    // The lines each share moves between: 4428, and 4426 or 4427 holding a release (a marker, a
    // release code's side, or no entry).
    const deferredSet = new Set(deferredLines);
    const releaseSide = (entry: TaxEntry) =>
      entry.attributes.role === 'marker' ||
      (entry.attributes.role === 'operation' &&
        taxes.some(
          (other) =>
            other.attributes.role === 'deferred' &&
            other.line !== undefined &&
            deferredSet.has(other.line) &&
            other.attributes.sourceLine === entry.attributes.sourceLine &&
            other.attributes.sourceBlock === entry.attributes.sourceBlock,
        ));
    const chargeableLines = lines.flatMap((line, l) =>
      synthetic(line.account) === (sale ? '4427' : '4426') &&
      signed(l) > 0n &&
      own(l).every(releaseSide)
        ? [l]
        : [],
    );
    const placed = (slots: readonly number[], sign: 1n | -1n) => {
      const used = parts.flatMap((part, index) => (part.ledger === 0n ? [] : [index]));
      const at = place(
        used.map((index) => ({ code: parts[index]!.category.code, amount: parts[index]!.ledger })),
        slots.map((l) => ({ amount: signed(l) * sign, code: codeOf(l) })),
      );
      if (!at) return null;
      return new Map(used.map((index, k) => [index, slots[at[k]!]!]));
    };
    const deferredAt = placed(deferredLines, -1n);
    const chargeableAt = placed(chargeableLines, 1n);
    if (!deferredAt || !chargeableAt) return fail(conflict);

    // The engine's two entries per share, in place of the lines' own.
    const replaced = new Set([...deferredLines, ...chargeableLines]);
    const perLine = new Map<number, number>();
    for (const map of [deferredAt, chargeableAt])
      for (const l of map.values()) perLine.set(l, (perLine.get(l) ?? 0) + 1);
    const release = deferredRelease(origins[0]!.invoice);
    const entry = (
      index: number,
      side: 'chargeable' | 'deferred',
      line: number | undefined,
    ): TaxEntry => {
      const { origin, category, share, ledger } = parts[index]!;
      const sign = side === 'chargeable' ? 1n : -1n;
      const original = line === undefined ? [] : own(line);
      const trace =
        original.length === 1
          ? Object.fromEntries(
              traceAttributes.flatMap((name) =>
                original[0]!.attributes[name] === undefined
                  ? []
                  : [[name, original[0]!.attributes[name]!]],
              ),
            )
          : { role: 'release', ...(line === undefined ? {} : { sourceLine: String(line) }) };
      const key =
        line !== undefined && original.length === 1 && perLine.get(line) === 1
          ? original[0]!.key
          : `release-${line ?? 'none'}-${side}-${index}`;
      return {
        key,
        tax: 'VAT',
        code: category.code,
        direction,
        base: lei(share.base * sign),
        amount: lei(share.tax * sign),
        deductible: lei(direction === 'input' ? share.deductible * sign : 0n),
        booked: lei(ledger * sign),
        taxPoint: category.taxPoint ?? when.date,
        exigibility: side === 'chargeable' ? when.date : null,
        taxPeriod: side === 'deferred' && origin.carried ? null : when.month,
        ...(line === undefined ? {} : { line }),
        ...(origin.partyId ? { partyId: origin.partyId } : {}),
        ...(origin.documentId ? { documentId: origin.documentId } : {}),
        ...(origin.entryId ? { originTaxEntry: `${origin.entryId}:${category.key}` } : {}),
        attributes: {
          ...trace,
          ...origin.attributes,
          ...(origin.carried ? {} : { release }),
        },
      };
    };
    const rebuilt: TaxEntry[] = [
      ...taxes.filter((item) => item.line === undefined || !replaced.has(item.line)),
      ...parts.flatMap((_, index) => [
        entry(index, 'chargeable', chargeableAt.get(index)),
        entry(index, 'deferred', deferredAt.get(index)),
      ]),
    ];
    const carried = origins.some((item) => item.origin.carried);
    return {
      outcome: carried ? 'carried' : 'linked',
      invoices,
      carried,
      taxes: rebuilt,
      commit: () => {
        for (const { category, share } of parts) {
          category.released.base += share.base;
          category.released.tax += share.tax;
          category.released.deductible += share.deductible;
        }
      },
    };
  }

  /** Whether the deferred entries of a note are the invoice's VAT on collection, rate by rate. */
  private reconciles(invoice: SagaInvoice, entries: readonly TaxEntry[]): boolean {
    if (invoice.cashVat !== true) return false;
    const direction = invoice.direction === 'purchase' ? 'input' : 'output';
    const filed = new Map<string, { base: string; tax: string }>();
    for (const entry of entries) {
      const rate = rateOfCode(entry.code);
      if (entry.direction !== direction || rate === null) return false;
      const sum = filed.get(rate) ?? { base: '0', tax: '0' };
      filed.set(rate, { base: add(sum.base, entry.base)!, tax: add(sum.tax, entry.amount)! });
    }
    const saga = new Map<string, { base: string; tax: string }>();
    for (const line of invoice.lines) {
      if (line.vat === null || line.net === null || decimal(line.vat) === null) return false;
      if (decimal(line.vat)!.units === 0n) continue;
      const rate = line.rate === null ? null : amount(line.rate);
      if (rate === null) return false;
      const sum = saga.get(rate) ?? { base: '0', tax: '0' };
      saga.set(rate, { base: add(sum.base, line.net)!, tax: add(sum.tax, line.vat)! });
    }
    return (
      filed.size === saga.size &&
      [...filed].every(([rate, sum]) => {
        const other = saga.get(rate);
        return other !== undefined && other.base === sum.base && other.tax === sum.tax;
      })
    );
  }
}

/** One invoice the opening carry takes over: its open item's account, party and outstanding. */
export type CarriedItem = { account: string; party: string; outstanding: string; sale: boolean };

/**
 * The opening's balances as the general opening takes them before `vat.carryDeferred`: without
 * 4428, without the carried invoices' outstanding on their partners, and with the clearing
 * account holding what the carry will close (4428's balance and the carried items), so that the
 * general opening balances and the carry's counter line closes the clearing account exactly when
 * the invoices explain 4428. Only a 4428 balance can be carried this way; another VAT balance,
 * or a clearing account already used by the opening, keeps the opening as it was.
 */
export function carriedOpening(
  balances: readonly OpeningBalance[],
  items: readonly CarriedItem[],
): { balances: OpeningBalance[] } | { code: string } {
  const vat = balances.filter((item) => item.tax);
  if (vat.length !== 1 || vat[0]!.account !== '4428') return { code: 'CARRY_VAT_ACCOUNTS' };
  if (balances.some((item) => item.account.split('.')[0] === carryCounterAccount))
    return { code: 'CARRY_COUNTER_USED' };
  const signed = (item: CarriedItem) => (item.sale ? item.outstanding : negate(item.outstanding));
  let counter = vat[0]!.net;
  const adjusted: OpeningBalance[] = [];
  for (const balance of balances) {
    if (balance.tax) continue;
    const own = items.filter(
      (item) => item.account === balance.account && item.party === balance.party,
    );
    let net = balance.net;
    for (const item of own) {
      net = add(net, negate(signed(item)))!;
      counter = add(counter, signed(item))!;
    }
    if (amount(net) !== '0') adjusted.push({ ...balance, net });
  }
  for (const item of items)
    if (
      !balances.some((balance) => balance.account === item.account && balance.party === item.party)
    )
      return { code: 'CARRY_PARTNER_BALANCE' };
  if (amount(counter) !== '0')
    adjusted.push({ account: carryCounterAccount, net: counter, tax: false, sourceAccounts: [] });
  return { balances: adjusted };
}
