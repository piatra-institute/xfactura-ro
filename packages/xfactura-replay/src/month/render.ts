/*
 * What the engine is given for one SAGA invoice: a private text file rendered from the invoice's
 * rows, which is the evidence, and the document read from it with a citation of the rendered
 * line for every field. Amounts are SAGA's own, in lei, as exact decimals; a VAT breakdown adds
 * up the lines of each category and nothing is rounded or computed beyond that sum.
 */
import { decimal, decimalText, subtract, type Decimal } from '../compare/decimal';
import type { SagaInvoice, SagaJournalRow } from '../read/saga-documents';
import { money } from '../run/amounts';
import type { ZeroRateChoice } from './assumptions';
import type { DriverCode } from './outcomes';

export type Party = { name: string; taxId: string; country: string };
/** A party as the evidence shows it: its tax id as SAGA's partner row writes it. */
export type ShownParty = Party & { printedTaxId: string };
export type Citation = { page: 1; line: number; text: string };
export type DocumentKind =
  | 'invoice.received'
  | 'invoice.issued'
  | 'creditNote.received'
  | 'creditNote.issued'
  | 'receipt.received';

/** An allocation of `invoices.recognize` or `invoices.credit`: a VAT category's part on an
 * account; a deducted advance's names the advance's open item. */
export type InvoiceAllocation = { account: string; vat: string; amount: string; advance?: string };

/** An open advance of the invoice's partner: received on 419, or paid on 4091 or 4092. */
export type OpenAdvance = { account: string; openItem: string };
/** An allocation of `receipts.recognize`: a rate's part on an account, VAT included. */
export type ReceiptAllocation = { account: string; rate: string; amount: string };

export interface Rendering {
  filename: string;
  text: string;
}

export type InvoiceReading = {
  kind: DocumentKind;
  evidence: Rendering;
  body: Record<string, unknown>;
  citations: Record<string, Citation>;
} & (
  | { treatment: 'invoices.recognize' | 'invoices.credit'; allocations: InvoiceAllocation[] }
  | { treatment: 'receipts.recognize'; allocations: ReceiptAllocation[] }
);

export type Unread = { state: 'question' | 'gap'; code: DriverCode };

const zero: Decimal = { units: 0n, scale: 0 };
const plus = (a: Decimal, b: Decimal) => subtract(a, { ...b, units: -b.units });
const negative = (value: Decimal) => value.units < 0n;
/** Lei with two decimals, or null past what the engine's amounts hold. */
const lei = (value: Decimal) => money(decimalText(value));
/** Text on one rendered line: SAGA's padding and line breaks collapsed. */
export const oneLine = (value: string) => value.replace(/\s+/g, ' ').trim();
const shown = (value: Decimal) => lei(value) ?? decimalText(value);
const rateText = (value: string) => {
  const parsed = decimal(value);
  return parsed && parsed.units >= 0n ? decimalText(parsed) : null;
};

/**
 * The category a direction's choice gives a 0% line on `account`, and how the record lists the
 * choice it used (`zeroRate.purchase=E`, `zeroRate.purchase.byAccount.612=E`,
 * `zeroRate.purchase.default=O`); null when it gives none.
 */
export function zeroRateOf(
  choice: ZeroRateChoice | undefined,
  account: string,
  direction: 'purchase' | 'sale',
): { category: 'O' | 'E'; used: string } | null {
  if (choice === undefined) return null;
  if (typeof choice === 'string')
    return { category: choice, used: `zeroRate.${direction}=${choice}` };
  const prefix = Object.keys(choice.byAccount)
    .filter((key) => account.startsWith(key))
    .sort((a, b) => b.length - a.length)[0];
  if (prefix !== undefined) {
    const category = choice.byAccount[prefix]!;
    return { category, used: `zeroRate.${direction}.byAccount.${prefix}=${category}` };
  }
  return choice.default
    ? { category: choice.default, used: `zeroRate.${direction}.default=${choice.default}` }
    : null;
}

/**
 * Whether a negative line on `account` may deduct an advance: a revenue account for a sale, an
 * expense account for a purchase, but the commercial discounts' (709 granted, 609 received).
 */
export function deductsOn(direction: 'purchase' | 'sale', account: string): boolean {
  return (direction === 'purchase' ? /^6(?!09)/ : /^7(?!09)/).test(account);
}

/**
 * The negative lines of an invoice that may deduct an advance (`deductsOn`), by their index among
 * SAGA's lines: each with its amount, positive, and whether it nets its engine account and rate to
 * nothing, as an advance invoiced and deducted on one revenue account does.
 */
export function advanceDeductions(
  invoice: SagaInvoice,
  accountOf: (code: string) => string = (code) => code,
): { index: number; amount: string; nets: boolean }[] {
  const read = invoice.lines.map((line) => {
    const net = line.net === null || money(line.net) === null ? null : decimal(line.net);
    const rate = line.rate === null ? null : rateText(line.rate);
    return net && rate !== null && line.account
      ? { net, key: `${accountOf(line.account)}\u0000${rate}`, account: line.account }
      : null;
  });
  const sums = new Map<string, Decimal>();
  for (const line of read) if (line) sums.set(line.key, plus(sums.get(line.key) ?? zero, line.net));
  return read.flatMap((line, index) =>
    line && negative(line.net) && deductsOn(invoice.direction, line.account)
      ? [
          {
            index,
            amount: decimalText({ ...line.net, units: -line.net.units }),
            nets: sums.get(line.key)!.units === 0n,
          },
        ]
      : [],
  );
}

/** Whether SAGA's header states a negative total: a storno invoice, read as a credit note. */
export function isNegative(invoice: SagaInvoice): boolean {
  const total = invoice.total === null ? null : decimal(invoice.total);
  return total !== null && negative(total);
}

/** A text file the engine reads line by line, and the citations of the fields it shows. */
class Page {
  readonly lines: string[] = [];
  readonly citations: Record<string, Citation> = {};

  line(text: string) {
    this.lines.push(oneLine(text));
  }

  /** A line `label: value` citing `cited` (the value itself by default) for `field`; nothing is cited for an empty value. */
  cite(field: string, label: string, value: string, cited = value) {
    this.line(`${label}: ${value}`);
    if (cited.trim()) this.citations[field] = { page: 1, line: this.lines.length, text: cited };
  }

  get text() {
    return `${this.lines.join('\n')}\n`;
  }
}

const tables = (invoice: SagaInvoice) =>
  invoice.direction === 'purchase' ? 'INTRARI și INTR_DET' : 'IESIRI și IES_DET';

const kindNames: Record<DocumentKind, string> = {
  'invoice.received': 'factură primită',
  'invoice.issued': 'factură emisă',
  'creditNote.received': 'factură storno primită',
  'creditNote.issued': 'factură storno emisă',
  'receipt.received': 'bon fiscal primit',
};

/** The header lines every rendering of an invoice starts with. */
function header(page: Page, invoice: SagaInvoice, kind: DocumentKind) {
  page.line(
    `Text redat din exportul SAGA (tabelele ${tables(invoice)}, înregistrarea ${invoice.id}); nu este documentul original.`,
  );
  page.line(`Felul documentului: ${kindNames[kind]}`);
  if (invoice.tip === 'C')
    page.line(
      `Tipul în SAGA (TIP): C, citit ca ${kind === 'receipt.received' ? 'bon fiscal' : 'factură'} după ipoteza tipC`,
    );
}

const roles = {
  supplier: ['Furnizor', 'furnizorului'],
  customer: ['Client', 'clientului'],
  seller: ['Vânzător', 'vânzătorului'],
} as const;

function party(page: Page, field: keyof typeof roles, value: ShownParty): Party {
  const [role, of] = roles[field];
  page.cite(`${field}.name`, role, value.name);
  page.cite(`${field}.taxId`, `Codul fiscal al ${of}`, value.printedTaxId);
  page.cite(`${field}.country`, `Țara ${of}`, value.country);
  return { name: value.name, taxId: value.taxId, country: value.country };
}

type Line = {
  id: string;
  description: string;
  account: string;
  rate: string;
  net: Decimal;
  vat: Decimal;
  total: Decimal | null;
  raw: { net: string; vat: string; total: string | null };
};

/** SAGA's lines, as the driver reads them, or why it cannot. */
function sagaLines(invoice: SagaInvoice): Line[] | Unread {
  if (!invoice.lines.length) return { state: 'question', code: 'INVOICE_WITHOUT_LINES' };
  const lines: Line[] = [];
  for (const [index, line] of invoice.lines.entries()) {
    if (!line.account) return { state: 'question', code: 'LINE_ACCOUNT_MISSING' };
    const rate = line.rate === null ? null : rateText(line.rate);
    if (rate === null) return { state: 'question', code: 'LINE_RATE_MISSING' };
    const net = line.net === null || money(line.net) === null ? null : decimal(line.net);
    const vat = line.vat === null || money(line.vat) === null ? null : decimal(line.vat);
    if (!net || !vat) return { state: 'question', code: 'AMOUNT_UNREADABLE' };
    if (invoice.direction === 'purchase' && line.tipDed !== null && line.tipDed !== '')
      return { state: 'question', code: 'LINE_DEDUCTION_UNREAD' };
    const total = line.total === null ? null : decimal(line.total);
    lines.push({
      id: line.id ?? String(index + 1),
      description: oneLine(line.text ?? ''),
      account: line.account,
      rate,
      net,
      vat,
      total,
      raw: { net: line.net!, vat: line.vat!, total: line.total },
    });
  }
  return lines;
}

/** The header's base, VAT and total, as SAGA states them. */
function headerTotals(invoice: SagaInvoice) {
  const read = (value: string | null) =>
    value === null || money(value) === null ? null : decimal(value);
  const base = read(invoice.base);
  const vat = read(invoice.vat);
  const total = read(invoice.total);
  return base && vat && total ? { base, vat, total } : null;
}

/** The date the document bears and the SAGA field it is read from: the document's own date
 * (DATA_DOC) or, when SAGA leaves it empty, the invoice's date (DATA), which the record lists as
 * the assumption `documentDate=DATA`. */
export function documentDate(
  invoice: SagaInvoice,
): { date: string; field: 'DATA_DOC' | 'DATA' } | null {
  if (invoice.documentDate) return { date: invoice.documentDate, field: 'DATA_DOC' };
  return invoice.bookingDate ? { date: invoice.bookingDate, field: 'DATA' } : null;
}

const dateFields = {
  DATA_DOC: 'cea din câmpul DATA_DOC al facturii în SAGA',
  DATA: 'cea din câmpul DATA al facturii în SAGA; câmpul DATA_DOC este gol',
} as const;

/**
 * The invoice or credit note the engine records for a SAGA invoice, with its allocations: each
 * VAT category's lines on the accounts they name. A negative invoice becomes a credit note of
 * `original`, its amounts with the opposite sign; a category is `S` at the line's rate, and a 0%
 * line takes the category the stated `zeroRate` gives its account.
 */
export function readInvoice(input: {
  invoice: SagaInvoice;
  company: ShownParty;
  partner: ShownParty;
  zeroRate: ZeroRateChoice | undefined;
  original: string | null;
  /** The engine account a SAGA line account is allocated to: SAGA's own unless the driver
   * opened another for it. */
  accountOf?: (code: string) => string;
  /** When the invoice deducts an advance on a revenue account (6xx for a purchase): the indexes
   * of SAGA's lines that deduct it (`advanceDeductions`), and the partner's open advance that
   * takes them, or null when it holds none. Left out, every line stays on its account. */
  advance?: { lines: number[]; item: OpenAdvance | null };
}): InvoiceReading | Unread {
  const { invoice, company, partner } = input;
  const credit = input.original !== null;
  const number = invoice.number;
  if (!number) return { state: 'question', code: 'DOCUMENT_NUMBER_MISSING' };
  const dated = documentDate(invoice);
  if (!dated) return { state: 'question', code: 'DOCUMENT_DATE_MISSING' };
  const issueDate = dated.date;
  const totals = headerTotals(invoice);
  if (!totals) return { state: 'question', code: 'AMOUNT_UNREADABLE' };
  const lines = sagaLines(invoice);
  if (!Array.isArray(lines)) return lines;
  const sign = (value: Decimal) => (credit ? { ...value, units: -value.units } : value);

  const categoryOf = (rate: string, account: string) =>
    decimal(rate)!.units !== 0n
      ? { category: 'S', rate }
      : zeroRateOf(input.zeroRate, account, invoice.direction)?.category;
  const categories: { key: string; category: string; rate: string | null }[] = [];
  const keys = new Map<string, { base: Decimal; tax: Decimal; index: number }>();
  const parts = new Map<
    string,
    { account: string; vat: string; amount: Decimal; advance?: string }
  >();
  // An advance deducted by a negative line on a revenue account (an expense account for a
  // purchase), as SAGA writes it: the engine allocates that part to the advance's open item.
  const deductsAdvance = (index: number) =>
    !credit && input.advance?.lines.includes(index) === true;
  const read: { line: Line; category: string; rate: string | null; key: string }[] = [];
  for (const [index, line] of lines.entries()) {
    const found = categoryOf(line.rate, line.account);
    if (!found) return { state: 'question', code: 'ZERO_RATE_CATEGORY' };
    const category = typeof found === 'string' ? found : found.category;
    const rate = typeof found === 'string' ? (found === 'E' ? '0' : null) : found.rate;
    const key = category === 'S' ? `S-${rate}` : category;
    let sums = keys.get(key);
    if (!sums) {
      sums = { base: zero, tax: zero, index: categories.length };
      keys.set(key, sums);
      categories.push({ key, category, rate });
    }
    sums.base = plus(sums.base, sign(line.net));
    sums.tax = plus(sums.tax, sign(line.vat));
    const advance = deductsAdvance(index) ? input.advance!.item : null;
    const account = advance?.account ?? input.accountOf?.(line.account) ?? line.account;
    const partKey = `${account}\u0000${key}`;
    const part = parts.get(partKey) ?? {
      account,
      vat: key,
      amount: zero,
      ...(advance ? { advance: advance.openItem } : {}),
    };
    part.amount = plus(part.amount, sign(line.net));
    parts.set(partKey, part);
    read.push({ line, category, rate, key });
  }
  // A document states each category with one sign; a credit note credits each account.
  if ([...keys.values()].some((sums) => negative(sums.base) || negative(sums.tax)))
    return { state: 'gap', code: 'SIGN_MIXED' };
  if (credit && [...parts.values()].some((part) => negative(part.amount)))
    return { state: 'gap', code: 'SIGN_MIXED' };
  const net = sign(totals.base);
  const tax = sign(totals.vat);
  const gross = sign(totals.total);
  if (negative(net) || negative(tax) || negative(gross))
    return { state: 'gap', code: 'SIGN_MIXED' };
  // An advance deducted on the revenue account it was invoiced on nets that account to nothing,
  // a line the engine refuses: without an open advance to take it, a person says what it is.
  if (!credit && input.advance?.lines.length && input.advance.item === null)
    return { state: 'question', code: 'ADVANCE_NOT_OPEN' };

  const purchase = invoice.direction === 'purchase';
  const kind: DocumentKind = purchase
    ? credit
      ? 'creditNote.received'
      : 'invoice.received'
    : credit
      ? 'creditNote.issued'
      : 'invoice.issued';
  const page = new Page();
  header(page, invoice, kind);
  page.cite('number', 'Număr', number);
  page.cite('issueDate', 'Data documentului', issueDate);
  page.line(`Data documentului este ${dateFields[dated.field]}`);
  if (invoice.bookingDate) page.line(`Data înregistrării în SAGA: ${invoice.bookingDate}`);
  const dueDate = invoice.dueDate;
  if (dueDate) page.cite('dueDate', 'Data scadenței', dueDate);
  const supplier = party(page, 'supplier', purchase ? partner : company);
  const customer = party(page, 'customer', purchase ? company : partner);
  if (credit) page.cite('originalInvoiceNumber', 'Factura stornată', input.original!);
  if (invoice.cashVat) page.line('TVA la încasare (TVAI): da');
  page.cite('currency', 'Moneda', 'RON (SAGA ține sumele în lei)', 'RON');
  page.line(
    'Categoria TVA a unei linii este S la cota ei; la cota 0 este cea din ipoteza zeroRate.',
  );
  const bodyLines = read.map(({ line, category, rate }, index) => {
    const at = `Linia ${index + 1}`;
    if (line.description)
      page.cite(`lines.${index}.description`, `${at}, denumirea`, line.description);
    page.line(`${at}, contul: ${line.account}`);
    page.cite(`lines.${index}.vatCategory`, `${at}, categoria TVA`, category);
    page.cite(`lines.${index}.vatRate`, `${at}, cota TVA`, line.rate, rate ?? '');
    page.cite(`lines.${index}.net`, `${at}, valoarea fără TVA`, line.raw.net);
    page.line(`${at}, TVA: ${line.raw.vat}`);
    return {
      id: line.id,
      description: line.description,
      net: lei(sign(line.net))!,
      vatCategory: category,
      vatRate: rate,
    };
  });
  const taxes = categories.map(({ key, category, rate }, index) => {
    const sums = keys.get(key)!;
    const at = `Defalcarea TVA ${index + 1}`;
    page.cite(`taxes.${index}.category`, `${at}, categoria`, category);
    if (rate !== null) page.cite(`taxes.${index}.rate`, `${at}, cota`, rate);
    // SAGA's sign: a storno invoice's breakdown is negative, as its lines are.
    page.cite(`taxes.${index}.base`, `${at}, baza (suma liniilor)`, shown(sign(sums.base)));
    page.cite(`taxes.${index}.tax`, `${at}, TVA (suma liniilor)`, shown(sign(sums.tax)));
    return { base: lei(sums.base), tax: lei(sums.tax), category, rate, exemptionReason: null };
  });
  page.cite('totals.net', 'Total fără TVA', invoice.base!);
  page.cite('totals.tax', 'Total TVA', invoice.vat!);
  page.cite('totals.gross', 'Total de plată', invoice.total!);
  const amounts = [
    ...bodyLines.map((line) => line.net),
    ...taxes.flatMap((item) => [item.base, item.tax]),
    lei(net),
    lei(tax),
    lei(gross),
    ...[...parts.values()].map((part) => lei(part.amount)),
  ];
  if (amounts.some((value) => value === null))
    return { state: 'question', code: 'AMOUNT_UNREADABLE' };
  if (Object.keys(page.citations).length > 400) return { state: 'gap', code: 'CITATION_LIMIT' };

  const body = {
    number,
    issueDate,
    ...(dueDate ? { dueDate } : {}),
    currency: 'RON',
    supplier,
    customer,
    ...(credit ? { originalInvoiceNumber: input.original } : {}),
    ...(invoice.cashVat ? { vatOnCollection: true } : {}),
    lines: bodyLines,
    taxes,
    totals: { net: lei(net), tax: lei(tax), gross: lei(gross) },
  };
  return {
    kind,
    evidence: { filename: `saga-${invoice.direction}-${invoice.id}.txt`, text: page.text },
    body,
    citations: page.citations,
    treatment: credit ? 'invoices.credit' : 'invoices.recognize',
    allocations: [...parts.values()].map((part) => ({
      account: part.account,
      vat: part.vat,
      amount: lei(part.amount)!,
      ...(part.advance ? { advance: part.advance } : {}),
    })),
  };
}

/**
 * The fiscal receipt the engine records for a SAGA purchase read as one (`tipC: receipt`): its
 * lines with VAT, its totals per rate, paid in cash when `paid` says so.
 */
export function readReceipt(input: {
  invoice: SagaInvoice;
  partner: ShownParty;
  paid: boolean;
  /** As for `readInvoice`. */
  accountOf?: (code: string) => string;
}): InvoiceReading | Unread {
  const { invoice, partner } = input;
  if (!invoice.number) return { state: 'question', code: 'DOCUMENT_NUMBER_MISSING' };
  const dated = documentDate(invoice);
  if (!dated) return { state: 'question', code: 'DOCUMENT_DATE_MISSING' };
  const issueDate = dated.date;
  const totals = headerTotals(invoice);
  if (!totals) return { state: 'question', code: 'AMOUNT_UNREADABLE' };
  if (negative(totals.total)) return { state: 'gap', code: 'RECEIPT_NEGATIVE' };
  const lines = sagaLines(invoice);
  if (!Array.isArray(lines)) return lines;
  const rates = new Map<string, { gross: Decimal; tax: Decimal }>();
  const parts = new Map<string, { account: string; rate: string; amount: Decimal }>();
  const grossOf = (line: Line) => line.total ?? plus(line.net, line.vat);
  for (const line of lines) {
    const sums = rates.get(line.rate) ?? { gross: zero, tax: zero };
    sums.gross = plus(sums.gross, grossOf(line));
    sums.tax = plus(sums.tax, line.vat);
    rates.set(line.rate, sums);
    const account = input.accountOf?.(line.account) ?? line.account;
    const key = `${account}\u0000${line.rate}`;
    const part = parts.get(key) ?? { account, rate: line.rate, amount: zero };
    part.amount = plus(part.amount, grossOf(line));
    parts.set(key, part);
  }
  if (
    [...rates.values()].some((sums) => negative(sums.gross) || negative(sums.tax)) ||
    [...parts.values()].some((part) => negative(part.amount))
  )
    return { state: 'gap', code: 'SIGN_MIXED' };

  const page = new Page();
  header(page, invoice, 'receipt.received');
  page.cite('number', 'Număr', invoice.number);
  page.cite('issueDate', 'Data documentului', issueDate);
  page.line(`Data documentului este ${dateFields[dated.field]}`);
  if (invoice.bookingDate) page.line(`Data înregistrării în SAGA: ${invoice.bookingDate}`);
  const seller = party(page, 'seller', partner);
  page.cite('currency', 'Moneda', 'RON (SAGA ține sumele în lei)', 'RON');
  const bodyLines = lines.map((line, index) => {
    const at = `Linia ${index + 1}`;
    if (line.description)
      page.cite(`lines.${index}.description`, `${at}, denumirea`, line.description);
    page.line(`${at}, contul: ${line.account}`);
    page.cite(`lines.${index}.vatRate`, `${at}, cota TVA`, line.rate);
    page.cite(
      `lines.${index}.gross`,
      `${at}, valoarea cu TVA`,
      line.raw.total ?? shown(grossOf(line)),
    );
    return { description: line.description, gross: lei(grossOf(line)), vatRate: line.rate };
  });
  const taxes = [...rates.entries()].map(([rate, sums], index) => {
    const at = `Totalul pe cota ${rate}`;
    page.cite(`taxes.${index}.rate`, `${at}, cota`, rate);
    page.cite(`taxes.${index}.gross`, `${at}, cu TVA (suma liniilor)`, shown(sums.gross));
    page.cite(`taxes.${index}.tax`, `${at}, TVA (suma liniilor)`, shown(sums.tax));
    return { rate, gross: lei(sums.gross), tax: lei(sums.tax) };
  });
  page.cite('totals.gross', 'Total de plată', invoice.total!);
  page.cite('totals.tax', 'Total TVA', invoice.vat!);
  if (input.paid)
    page.cite('payment', 'Plata', 'numerar (cash), după nota de casă din SAGA', 'cash');
  const amounts = [
    ...bodyLines.map((line) => line.gross),
    ...taxes.flatMap((item) => [item.gross, item.tax]),
    lei(totals.total),
    lei(totals.vat),
    ...[...parts.values()].map((part) => lei(part.amount)),
  ];
  if (amounts.some((value) => value === null))
    return { state: 'question', code: 'AMOUNT_UNREADABLE' };
  if (Object.keys(page.citations).length > 400) return { state: 'gap', code: 'CITATION_LIMIT' };
  return {
    kind: 'receipt.received',
    evidence: { filename: `saga-${invoice.direction}-${invoice.id}.txt`, text: page.text },
    body: {
      seller,
      number: invoice.number,
      issueDate,
      currency: 'RON',
      lines: bodyLines,
      taxes,
      totals: { gross: lei(totals.total), tax: lei(totals.vat) },
      ...(input.paid ? { payment: 'cash' } : {}),
    },
    citations: page.citations,
    treatment: 'receipts.recognize',
    allocations: [...parts.values()].map((part) => ({
      account: part.account,
      rate: part.rate,
      amount: lei(part.amount)!,
    })),
  };
}

/**
 * The evidence of a cash note: the rows of SAGA's journal note (REGISTRU) that move the cash
 * account, and the amounts NOTE_FACTURI gives each invoice it settles (none for a transfer
 * through 581).
 */
export function renderCashNote(input: {
  noteId: string;
  date: string;
  number: string;
  direction: 'receipt' | 'payment';
  rows: readonly Pick<SagaJournalRow, 'debitAccount' | 'creditAccount' | 'amount'>[];
  settles: readonly { invoice: SagaInvoice; amount: string }[];
}): Rendering {
  const page = new Page();
  page.line(
    `Text redat din exportul SAGA (tabelele REGISTRU și NOTE_FACTURI, nota ${input.noteId}); nu este documentul original.`,
  );
  page.line(
    `Felul documentului: ${input.direction === 'receipt' ? 'încasare în numerar' : 'plată în numerar'}`,
  );
  page.line(`Numărul documentului de casă (NDP): ${input.number}`);
  page.line(`Data: ${input.date}`);
  for (const [index, row] of input.rows.entries())
    page.line(
      `Rândul ${index + 1} al notei: debit ${row.debitAccount ?? '-'}, credit ${row.creditAccount ?? '-'}, suma ${row.amount ?? '-'}`,
    );
  for (const { invoice, amount } of input.settles)
    page.line(
      `Achită factura ${invoice.number ?? '-'} (înregistrarea ${invoice.id} din ${invoice.direction === 'purchase' ? 'INTRARI' : 'IESIRI'}): ${amount}`,
    );
  return { filename: `saga-note-${input.noteId}.txt`, text: page.text };
}
