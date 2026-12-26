import { z } from 'zod';
import { requireCondition } from '../errors';
import { canonical } from '../hash';
import { mentionsCashVat } from '../ro/cash-vat';
import { sourceXml, type XmlElement as Element } from '../xml/source-xml';
import { Amount, dateSchema, moneySchema, signedMoneySchema, toBani } from '../values';

export const invoiceParserVersion = 'ubl-invoice-1';
/** An invoice or credit note an agent read from a PDF or a photo (`documents.record`), in the
 * shape the UBL parser gives, so the invoice treatments read it unchanged. */
export const extractedInvoiceVersion = 'extracted-invoice-1';
/** BG-5 and BG-8, as the document states them: the lines (BT-35, BT-36, BT-162), the city
 * (BT-37), the postal code (BT-38) and the subdivision (BT-39, `RO-CJ` in Romania). An address
 * that states only its country is no address. */
export const statedAddressSchema = z
  .object({
    lines: z.array(z.string().min(1).max(500)).min(1).max(3).optional(),
    city: z.string().min(1).max(200).optional(),
    postalCode: z.string().min(1).max(50).optional(),
    subdivision: z.string().min(1).max(200).optional(),
    country: z.string().regex(/^[A-Z]{2}$/),
  })
  .strict();
export type StatedAddress = z.infer<typeof statedAddressSchema>;
const partySchema = z
  .object({
    name: z.string().min(1).max(500),
    taxId: z.string().min(1).max(100),
    country: z.string().regex(/^[A-Z]{2}$/),
    address: statedAddressSchema.optional(),
  })
  .strict();
/** An identifier of a line's item and the scheme it is written in, when the document names one:
 * the standard identifier (BT-157, `0160` for GTIN), a classification (BT-158, `HS` or `TSP`). */
const itemCodeSchema = z
  .object({ code: z.string().min(1).max(200), scheme: z.string().min(1).max(50).nullable() })
  .strict();
const itemIdsSchema = z
  .object({
    /** BT-155 and BT-156: the seller's and the buyer's own code of the item. */
    seller: z.string().min(1).max(200).optional(),
    buyer: z.string().min(1).max(200).optional(),
    standard: itemCodeSchema.optional(),
    classifications: z.array(itemCodeSchema).min(1).max(20).optional(),
  })
  .strict();
const rateSchema = z
  .string()
  .regex(/^(0|[1-9]\d{0,2})(\.\d{1,4})?$/)
  .transform((value) => new Amount(value).toString());
const quantitySchema = z
  .string()
  .regex(/^-?(0|[1-9]\d{0,15})(\.\d{1,6})?$/)
  .transform((value) => new Amount(value).toFixed());
const priceSchema = z
  .string()
  .regex(/^(0|[1-9]\d{0,15})(\.\d{1,8})?$/)
  .transform((value) => new Amount(value).toFixed());
const negativeSourceSchema = z
  .object({
    typeCode: z.literal('380'),
    polarity: z.literal('negative'),
    lines: z
      .array(
        z
          .object({
            lineId: z.string().min(1).max(100),
            quantity: quantitySchema,
            unitCode: z.string().min(1).max(10),
            unitPrice: priceSchema,
            priceBaseQuantity: quantitySchema,
          })
          .strict(),
      )
      .min(1)
      .max(1000),
  })
  .strict();
const referenceSchema = z
  .object({ number: z.string().min(1).max(100), issueDate: dateSchema.nullable() })
  .strict();
export const invoiceDocumentSchema = z
  .object({
    parserVersion: z.enum([
      invoiceParserVersion,
      'ubl-invoice-2',
      'ubl-invoice-3',
      'ubl-invoice-4',
      /** A credit note or negative invoice that corrects several invoices, with what each line
       * says of its own (`lines[].invoiceReferences`, `lines[].note`). */
      'ubl-invoice-5',
      extractedInvoiceVersion,
    ]),
    sourceInvoice: negativeSourceSchema.optional(),
    documentAdjustments: z
      .array(
        z
          .object({
            charge: z.boolean(),
            amount: moneySchema,
            base: moneySchema.nullable(),
            percentage: rateSchema.nullable(),
            reason: z.string().min(1).max(1000).nullable(),
            reasonCode: z.string().min(1).max(20).nullable(),
            vatCategory: z.string().min(1).max(10),
            vatRate: rateSchema.nullable(),
          })
          .strict(),
      )
      .min(1)
      .max(100)
      .optional(),
    invoiceTypeCode: z.enum(['380', '381', '386']).optional(),
    /** BG-3, in document order; for a document correcting several invoices, every invoice it
     * names, its lines' own references after those of the document. */
    invoiceReferences: z.array(referenceSchema).max(100).optional(),
    documentType: z.enum(['invoice', 'credit_note']),
    /** A note (BT-22) carries the mention «TVA la încasare» (Codul fiscal art. 319 alin. (20)
     * lit. p); RO_CIUS places it there). Absent otherwise. */
    vatOnCollection: z.literal(true).optional(),
    number: z.string().min(1).max(100),
    issueDate: dateSchema,
    taxPointDate: dateSchema.nullable(),
    /** BT-72: the date the supply was made or completed, when the document states it. */
    deliveryDate: dateSchema.optional(),
    /** BG-14 (BT-73, BT-74): the period the document invoices, when it states one. */
    invoicePeriod: z
      .object({ start: dateSchema.nullable(), end: dateSchema.nullable() })
      .strict()
      .optional(),
    /** BT-9: the due date, when the document states it. */
    dueDate: dateSchema.optional(),
    /** The payee's accounts (BT-84) written as an IBAN, each once, in document order. */
    payeeIbans: z.array(z.string().min(15).max(42)).min(1).max(20).optional(),
    /** BT-83: what the payment is to name, so that the payee knows it. */
    paymentReference: z.string().min(1).max(500).optional(),
    /** BG-10: who is to be paid when it is not the supplier (a factor, a group's treasury): the
     * accounts above are then this party's. */
    payee: z
      .object({
        name: z.string().min(1).max(500).optional(),
        /** Its identifier (BT-60) or registration number (BT-61), as written. */
        id: z.string().min(1).max(200).optional(),
      })
      .strict()
      .optional(),
    /** The facts the document states in a form the reader does not know: not absent, unread. */
    unread: z
      .array(z.enum(['dueDate']))
      .min(1)
      .optional(),
    currency: z.string().regex(/^[A-Z]{3}$/),
    /** BT-6 and BT-111: the VAT accounting currency and the VAT total in it, when it differs
     * from the document currency. */
    vatCurrency: z
      .string()
      .regex(/^[A-Z]{3}$/)
      .optional(),
    vatAccountingTotal: moneySchema.optional(),
    supplier: partySchema,
    customer: partySchema,
    originalInvoiceNumber: z.string().max(100).nullable(),
    /** The date the document states for that one invoice (BT-26). */
    originalInvoiceDate: dateSchema.optional(),
    customizationId: z.string().max(1000),
    lines: z
      .array(
        z
          .object({
            id: z.string().min(1).max(100),
            description: z.string().max(1000),
            net: signedMoneySchema,
            vatCategory: z.string().min(1).max(10),
            vatRate: rateSchema.nullable(),
            /** Read only on a document correcting several invoices (`ubl-invoice-5`): the
             * invoices the line itself references (UBL's line BillingReference), and its note
             * (BT-127). */
            invoiceReferences: z.array(referenceSchema).min(1).max(10).optional(),
            note: z.string().min(1).max(1000).optional(),
            /** BT-129 and BT-130: the quantity invoiced, with the sign its line's `net` has here
             * (a negative invoice's are both turned), and its unit (UN/ECE Rec 20). */
            quantity: z
              .string()
              .regex(/^-?\d{1,16}(\.\d{1,12})?$/)
              .optional(),
            unitCode: z.string().min(1).max(20).optional(),
            itemIds: itemIdsSchema.optional(),
          })
          .strict(),
      )
      .min(1)
      .max(1000),
    taxes: z
      .array(
        z
          .object({
            base: moneySchema,
            tax: moneySchema,
            category: z.string().min(1).max(10),
            rate: rateSchema.nullable(),
            exemptionReason: z.string().max(1000).nullable(),
          })
          .strict(),
      )
      .min(1)
      .max(100),
    totals: z
      .object({
        lineNet: moneySchema,
        net: moneySchema,
        tax: moneySchema,
        gross: moneySchema,
        allowances: moneySchema,
        charges: moneySchema,
        prepaid: moneySchema,
        rounding: z.string().regex(/^-?\d+\.\d{2}$/),
        payable: moneySchema,
      })
      .strict(),
  })
  .strict();
export type InvoiceDocument = z.infer<typeof invoiceDocumentSchema>;
/** A document that corrects at most one invoice reads with the types it always had: a credit note
 * (381) with a negative line is refused, as before several invoices were read. */
const singleDocumentSchema = invoiceDocumentSchema.extend({
  invoiceTypeCode: z.enum(['380', '386']).optional(),
});

/**
 * A UBL document's body without the facts the reader kept from this list on: the due date, the
 * payment reference and accounts, the addresses, and each line's quantity, unit and identifiers.
 * It is, byte for byte, what the same file read as before the reader kept them, so a file read
 * again is recognized as the document recorded then (`recordedAs`).
 */
export function withoutStatedFacts(body: InvoiceDocument): InvoiceDocument {
  const {
    dueDate: _due,
    payeeIbans: _ibans,
    paymentReference: _reference,
    originalInvoiceDate: _original,
    payee: _payee,
    unread: _unread,
    ...rest
  } = body;
  const party = ({ address: _address, ...known }: InvoiceDocument['supplier']) => known;
  return {
    ...rest,
    supplier: party(body.supplier),
    customer: party(body.customer),
    lines: body.lines.map(
      ({ quantity: _quantity, unitCode: _unit, itemIds: _ids, ...line }) => line,
    ),
  };
}

/** Whether a stored body (its canonical text) is this reading of a UBL file: the same content, or
 * the content the reader gave before it kept the facts of `withoutStatedFacts`. */
export const recordedAs = (stored: string, body: InvoiceDocument) =>
  stored === canonical(body) || stored === canonical(withoutStatedFacts(body));

/** The numbers of the invoices a document references (BG-3, and its lines' own references when
 * it corrects several), each once, in the order it names them. */
export function referencedInvoices(
  body: Pick<InvoiceDocument, 'originalInvoiceNumber' | 'invoiceReferences' | 'lines'>,
): string[] {
  return [
    ...new Set([
      ...(body.originalInvoiceNumber ? [body.originalInvoiceNumber] : []),
      ...(body.invoiceReferences ?? []).map((reference) => reference.number),
      ...body.lines.flatMap((line) => (line.invoiceReferences ?? []).map((ref) => ref.number)),
    ]),
  ];
}

// What may stand inside an invoice number, so never delimits one: letters, digits and the
// separators series and numbers are written with.
const numberCharacter = /[\p{L}\p{N}\-/_#]/u;

/** A date as XML writes it, whose time zone (`2026-10-31+02:00`) changes nothing: it is a day. */
function statedDate(text: string | null | undefined) {
  const day = text?.replace(/(?:Z|[+-]\d{2}:\d{2})$/, '');
  return dateSchema.safeParse(day).success ? day! : undefined;
}

/**
 * Whether a text (a line's name or note, an allowance's reason) names an invoice number as a word
 * of its own: «Avans încasat (V-AV1)» names V-AV1, «XF-0001» does not name 0001, nor does
 * «V-AV10» name V-AV1. Letters are compared without case; a full stop ends the number only when
 * nothing of a number follows it. A number of fewer than four digits alone names nothing: in
 * «Servicii 2 ore» or «Avans 15%» it is a quantity, not invoice 2 or 15.
 */
export function namesInvoice(text: string, number: string): boolean {
  const haystack = text.toUpperCase();
  const needle = number.trim().toUpperCase();
  if (!needle || (needle.length < 4 && /^\p{N}+$/u.test(needle))) return false;
  for (let at = haystack.indexOf(needle); at >= 0; at = haystack.indexOf(needle, at + 1)) {
    const before = haystack[at - 1];
    const after = haystack[at + needle.length];
    const next = haystack[at + needle.length + 1];
    const opens = before === undefined || (!numberCharacter.test(before) && before !== '.');
    const closes =
      after === undefined ||
      (after === '.'
        ? next === undefined || !numberCharacter.test(next)
        : !numberCharacter.test(after));
    if (opens && closes) return true;
  }
  return false;
}

// Fixed input scales permit exact rational half-up rounding, even at maximum precision.
function negativeLineBani(quantity: string, unitPrice: string, baseQuantity: string) {
  const scaled = (value: string, places: number) => {
    const [whole, fraction = ''] = value.split('.');
    return BigInt(whole + fraction.padEnd(places, '0'));
  };
  const numerator = -scaled(quantity, 6) * scaled(unitPrice, 8),
    denominator = scaled(baseQuantity, 6) * 1_000_000n;
  return -((2n * numerator + denominator) / (2n * denominator));
}

const cbc = 'urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2';
const cac = 'urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2';

function children(node: Element, local: string, uri = cac) {
  return node.children.filter((child) => child.local === local && child.uri === uri);
}
function one(node: Element, local: string, uri = cac, optional = false): Element | undefined {
  const matches = children(node, local, uri);
  requireCondition(
    matches.length <= 1 && (optional || matches.length === 1),
    'XML_FIELD',
    `Câmp lipsă sau repetat: ${local}.`,
  );
  return matches[0];
}
function value(node: Element, local: string, optional = false) {
  const child = one(node, local, cbc, optional);
  if (!child) return null;
  requireCondition(child.children.length === 0, 'XML_FIELD', `Câmp compus neacceptat: ${local}.`);
  return child.text.trim();
}
function amount(node: Element, local: string, currency: string, optional = false, signed = false) {
  const child = one(node, local, cbc, optional);
  if (!child) return '0.00';
  requireCondition(
    child.children.length === 0 && child.attributes.currencyID === currency,
    'XML_CURRENCY',
    `Moneda lipsește sau diferă la ${local}.`,
  );
  return (signed ? signedMoneySchema : moneySchema).parse(child.text.trim());
}
function rounding(node: Element, currency: string) {
  const child = one(node, 'PayableRoundingAmount', cbc, true);
  if (!child) return '0.00';
  requireCondition(
    child.children.length === 0 && child.attributes.currencyID === currency,
    'XML_CURRENCY',
    'Moneda rotunjirii diferă.',
  );
  requireCondition(
    /^-?(0|[1-9]\d{0,15})(\.\d{1,2})?$/.test(child.text.trim()),
    'XML_AMOUNT',
    'Rotunjire invalidă.',
  );
  return new Amount(child.text.trim()).toFixed(2);
}
/*
 * The facts the books keep but compute nothing from. An e-Factura is what it is and nobody can
 * correct it, so one of these written in a form the reader does not know, or repeated where one
 * is expected, is left out: it never refuses the document.
 */

/** The text of a node's only child of that name; undefined when absent, empty, repeated or too
 * long. */
function stated(node: Element | undefined, local: string, max: number, uri = cbc) {
  const found = node ? children(node, local, uri) : [];
  const text = found.length === 1 && !found[0]!.children.length ? found[0]!.text.trim() : '';
  return text && text.length <= max ? text : undefined;
}
const only = (node: Element | undefined, local: string) => {
  const found = node ? children(node, local) : [];
  return found.length === 1 ? found[0] : undefined;
};
const present = <T extends object>(value: T) =>
  Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as {
    [K in keyof T]?: Exclude<T[K], undefined>;
  };

function statedAddress(address: Element, country: string): StatedAddress | undefined {
  const lines = [
    stated(address, 'StreetName', 500),
    stated(address, 'AdditionalStreetName', 500),
    stated(only(address, 'AddressLine'), 'Line', 500),
  ].filter((line) => line !== undefined);
  const known = present({
    lines: lines.length ? lines : undefined,
    city: stated(address, 'CityName', 200),
    postalCode: stated(address, 'PostalZone', 50),
    subdivision: stated(address, 'CountrySubentity', 200),
  });
  return Object.keys(known).length ? { ...known, country } : undefined;
}

/** The due date (BT-9, which a credit note writes with its payment means), the payment reference
 * (BT-83) and the payee's IBANs (BT-84). Two different dates or references state neither. */
function statedPayment(root: Element, credit: boolean) {
  const means = children(root, 'PaymentMeans');
  const single = (values: (string | undefined)[]) => {
    const distinct = [...new Set(values.filter((item) => item !== undefined))];
    return distinct.length === 1 ? distinct[0] : undefined;
  };
  const due = credit
    ? means.flatMap((node) => children(node, 'PaymentDueDate', cbc))
    : children(root, 'DueDate', cbc);
  const days = new Set(due.map((node) => statedDate(node.text.trim())));
  const [dueDate] = days.size === 1 ? days : [];
  const ibans = means.flatMap((node) =>
    children(node, 'PayeeFinancialAccount').flatMap((account) => {
      const id = stated(account, 'ID', 100)?.replace(/\s+/g, '').toUpperCase() ?? '';
      return /^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(id) ? [id] : [];
    }),
  );
  const accounts = [...new Set(ibans)].slice(0, 20);
  return present({
    dueDate,
    unread: due.length && !dueDate ? ['dueDate' as const] : undefined,
    payeeIbans: accounts.length ? accounts : undefined,
    paymentReference: single(means.map((node) => stated(node, 'PaymentID', 500))),
  });
}

/** The payee the document names beside its supplier (BG-10). */
function statedPayee(root: Element) {
  const node = only(root, 'PayeeParty');
  const payee = present({
    name:
      stated(only(node, 'PartyName'), 'Name', 500) ??
      stated(only(node, 'PartyLegalEntity'), 'RegistrationName', 500),
    id:
      stated(only(node, 'PartyIdentification'), 'ID', 200) ??
      stated(only(node, 'PartyLegalEntity'), 'CompanyID', 200),
  });
  return Object.keys(payee).length ? { payee } : {};
}

/** What a line says of the goods or services it invoices: how many, in what unit, which item. */
function statedItem(node: Element, item: Element, credit: boolean, negative: boolean) {
  const [quantity, ...others] = children(
    node,
    credit ? 'CreditedQuantity' : 'InvoicedQuantity',
    cbc,
  );
  const written = quantity && !others.length ? quantity.text.trim() : '';
  // xs:decimal: `.5`, `5.` and `+5` are numbers too.
  const known = /^[+-]?(?:\d{1,16}(?:\.\d{0,12})?|\.\d{1,12})$/.test(written);
  const amount = known
    ? new Amount(
        written
          .replace(/^\+/, '')
          .replace(/^(-?)\./, '$10.')
          .replace(/\.$/, ''),
      )
    : undefined;
  const unitCode = known ? quantity?.attributes.unitCode?.trim() : undefined;
  const code = (parent: Element | undefined, local: string, scheme: string) => {
    const text = stated(parent, local, 200);
    const named = text && children(parent!, local, cbc)[0]!.attributes[scheme]?.trim();
    return text ? { code: text, scheme: named && named.length <= 50 ? named : null } : undefined;
  };
  const classifications = children(item, 'CommodityClassification')
    .flatMap((entry) => code(entry, 'ItemClassificationCode', 'listID') ?? [])
    .slice(0, 20);
  const itemIds = present({
    seller: stated(only(item, 'SellersItemIdentification'), 'ID', 200),
    buyer: stated(only(item, 'BuyersItemIdentification'), 'ID', 200),
    standard: code(only(item, 'StandardItemIdentification'), 'ID', 'schemeID'),
    classifications: classifications.length ? classifications : undefined,
  });
  return present({
    quantity: amount && (negative && !amount.isZero() ? amount.negated() : amount).toFixed(),
    unitCode: unitCode && unitCode.length <= 20 ? unitCode : undefined,
    itemIds: Object.keys(itemIds).length ? itemIds : undefined,
  });
}
function party(root: Element, role: string) {
  const node = one(one(root, role)!, 'Party')!;
  const legal = one(node, 'PartyLegalEntity', cac, true);
  const tax = one(node, 'PartyTaxScheme', cac, true);
  const nameNode = one(node, 'PartyName', cac, true);
  const address = one(node, 'PostalAddress')!;
  const country = value(one(address, 'Country')!, 'IdentificationCode')!;
  const located = statedAddress(address, country);
  return {
    name: legal
      ? (value(legal, 'RegistrationName', true) ?? (nameNode ? value(nameNode, 'Name') : ''))
      : nameNode
        ? value(nameNode, 'Name')
        : '',
    taxId: tax ? value(tax, 'CompanyID')! : legal ? value(legal, 'CompanyID')! : '',
    country,
    ...(located ? { address: located } : {}),
  };
}
const sum = (values: string[]) => values.reduce((total, value) => total.plus(value), new Amount(0));

export function parseInvoiceXml(bytes: Uint8Array): InvoiceDocument {
  return invoiceDocumentFromXml(sourceXml(bytes));
}

export function invoiceDocumentFromXml(root: Element): InvoiceDocument {
  requireCondition(
    (root.local === 'Invoice' || root.local === 'CreditNote') &&
      root.uri === `urn:oasis:names:specification:ubl:schema:xsd:${root.local}-2`,
    'XML_INVOICE',
    'Este necesară o factură UBL Invoice sau CreditNote.',
  );
  const credit = root.local === 'CreditNote';
  const typeCode = value(root, credit ? 'CreditNoteTypeCode' : 'InvoiceTypeCode');
  requireCondition(
    credit ? typeCode === '381' : typeCode === '380' || typeCode === '386',
    'INVOICE_TYPE',
    'Tipul facturii necesită un tratament separat.',
  );
  const currency = value(root, 'DocumentCurrencyCode')!;
  const taxTotal = children(root, 'TaxTotal').filter(
    (node) => one(node, 'TaxAmount', cbc, true)?.attributes.currencyID === currency,
  );
  requireCondition(
    taxTotal.length === 1,
    'XML_TAX',
    'Totalul TVA în moneda facturii lipsește sau este ambiguu.',
  );
  const vatCurrency = value(root, 'TaxCurrencyCode', true);
  const accountingTotal =
    vatCurrency && vatCurrency !== currency
      ? children(root, 'TaxTotal').filter(
          (node) => one(node, 'TaxAmount', cbc, true)?.attributes.currencyID === vatCurrency,
        )
      : [];
  requireCondition(
    !vatCurrency || vatCurrency === currency || accountingTotal.length === 1,
    'XML_TAX',
    'Totalul TVA în moneda de contabilizare a TVA lipsește sau este ambiguu.',
  );
  const totals = one(root, 'LegalMonetaryTotal')!;
  const negative =
    !credit &&
    typeCode === '380' &&
    new Amount(amount(totals, 'TaxExclusiveAmount', currency, false, true)).lt(0);
  const sourceLines: z.infer<typeof negativeSourceSchema>['lines'] = [];
  function monetary(node: Element, local: string, optional = false) {
    const raw = amount(node, local, currency, optional, negative);
    requireCondition(
      !negative || new Amount(raw).lte(0),
      'NEGATIVE_INVOICE_SIGN',
      'Factura storno necesită sume negative sau zero consecvente.',
    );
    return negative ? new Amount(raw).negated().toFixed(2) : raw;
  }
  if (negative)
    requireCondition(
      children(root, 'AllowanceCharge').length === 0 &&
        ['AllowanceTotalAmount', 'ChargeTotalAmount', 'PrepaidAmount'].every(
          (field) => amount(totals, field, currency, true, true) === '0.00',
        ) &&
        rounding(totals, currency) === '0.00',
      'UNSUPPORTED_NEGATIVE_INVOICE',
      'Stornările cu ajustări globale, avansuri sau rotunjiri necesită un tratament separat.',
    );
  const adjustmentNodes = children(root, 'AllowanceCharge');
  requireCondition(
    adjustmentNodes.length <= 100,
    'XML_ALLOWANCE_LIMIT',
    'Prea multe reduceri sau majorări la nivelul facturii.',
  );
  const adjustments = adjustmentNodes.map((node) => {
    const indicator = value(node, 'ChargeIndicator'),
      category = one(node, 'TaxCategory')!,
      baseNode = one(node, 'BaseAmount', cbc, true),
      percentage = value(node, 'MultiplierFactorNumeric', true),
      reason = value(node, 'AllowanceChargeReason', true),
      reasonCode = value(node, 'AllowanceChargeReasonCode', true);
    requireCondition(
      indicator === 'true' || indicator === 'false' || indicator === '1' || indicator === '0',
      'XML_ALLOWANCE',
      'Indicatorul reducerii sau majorării este invalid.',
    );
    requireCondition(
      !!reason || !!reasonCode,
      'XML_ALLOWANCE_REASON',
      'Documentați motivul reducerii sau majorării.',
    );
    requireCondition(
      value(one(category, 'TaxScheme')!, 'ID') === 'VAT',
      'XML_TAX',
      'Schema de taxare nu este TVA.',
    );
    requireCondition(
      !!baseNode === (percentage !== null),
      'XML_ALLOWANCE_PERCENTAGE',
      'Baza și procentul reducerii sau majorării se furnizează împreună.',
    );
    const row = {
      charge: indicator === 'true' || indicator === '1',
      amount: amount(node, 'Amount', currency),
      base: baseNode ? amount(node, 'BaseAmount', currency) : null,
      percentage: percentage === null ? null : rateSchema.parse(percentage),
      reason,
      reasonCode,
      vatCategory: value(category, 'ID')!,
      vatRate: value(category, 'Percent', true),
    };
    requireCondition(
      row.base === null ||
        new Amount(row.base)
          .mul(row.percentage!)
          .div(100)
          .toDecimalPlaces(2, Amount.ROUND_HALF_UP)
          .eq(row.amount),
      'XML_ALLOWANCE_PERCENTAGE',
      'Suma reducerii sau majorării nu corespunde bazei și procentului.',
    );
    return row;
  });
  // BT-72 and BG-14, read only when the document states each once (UBL admits several).
  const deliveryDates = [
    ...new Set(
      children(root, 'Delivery').flatMap((node) => value(node, 'ActualDeliveryDate', true) ?? []),
    ),
  ];
  const periods = children(root, 'InvoicePeriod').map((node) => ({
    start: value(node, 'StartDate', true),
    end: value(node, 'EndDate', true),
  }));
  const invoicePeriod =
    periods.length === 1 && (periods[0]!.start || periods[0]!.end) ? periods[0] : undefined;
  const references = children(root, 'BillingReference').map((billing) => {
    const original = one(billing, 'InvoiceDocumentReference')!;
    return { number: value(original, 'ID')!, issueDate: value(original, 'IssueDate', true) };
  });
  // A credit note or a negative invoice may correct several invoices. Only then are each line's
  // own references (UBL's line BillingReference, outside EN 16931's core) and its note (BT-127)
  // read, for the engine to tie each line to the invoice it corrects; a document that names one
  // invoice reads as it always has.
  const correcting = credit || negative;
  const lineNodes = children(root, credit ? 'CreditNoteLine' : 'InvoiceLine');
  // A line's BillingReference that names no invoice (another kind of document) is not read, as
  // it was not before.
  const lineReferences = lineNodes.map((node) =>
    correcting
      ? children(node, 'BillingReference').flatMap((billing) => {
          const original = one(billing, 'InvoiceDocumentReference', cac, true);
          return original
            ? [{ number: value(original, 'ID')!, issueDate: value(original, 'IssueDate', true) }]
            : [];
        })
      : [],
  );
  const allReferences = [...references, ...lineReferences.flat()];
  const several = correcting && new Set(allReferences.map((item) => item.number)).size > 1;
  // Each corrected invoice once, with the date a reference to it gives: two dates for one number
  // leave the invoice ambiguous.
  const corrected = [...new Set(allReferences.map((item) => item.number))].map((number) => ({
    number,
    dates: [
      ...new Set(
        allReferences.flatMap((item) =>
          item.number === number && item.issueDate !== null ? [item.issueDate] : [],
        ),
      ),
    ],
  }));
  requireCondition(
    references.length <= 100 &&
      (!credit || references.length <= 1 || several) &&
      (!several ||
        (corrected.every((item) => item.dates.length <= 1) &&
          lineReferences.every((items) => items.length <= 10))),
    'XML_REFERENCE',
    'Referințele facturilor sunt prea multe sau ambigue.',
  );
  requireCondition(
    !negative ||
      (several
        ? corrected.every((item) => item.dates.length === 1)
        : references.length === 1 && references[0].issueDate !== null),
    'NEGATIVE_INVOICE_REFERENCE',
    several
      ? 'Factura storno trebuie să identifice numărul și data fiecărei facturi pe care o corectează.'
      : 'Factura storno trebuie să identifice numărul și data unei singure facturi originale.',
  );
  const lines = lineNodes.map((node, index) => {
    const item = one(node, 'Item')!;
    const category = one(item, 'ClassifiedTaxCategory')!;
    requireCondition(
      value(one(category, 'TaxScheme')!, 'ID') === 'VAT',
      'XML_TAX',
      'Schema de taxare nu este TVA.',
    );
    const net = amount(node, 'LineExtensionAmount', currency, false, true);
    if (negative) {
      const quantityNode = one(node, 'InvoicedQuantity', cbc)!,
        price = one(node, 'Price')!,
        quantity = quantitySchema.parse(value(node, 'InvoicedQuantity')),
        unitCode = quantityNode.attributes.unitCode,
        base = one(price, 'BaseQuantity', cbc, true),
        priceBaseQuantity = base ? quantitySchema.parse(value(price, 'BaseQuantity')) : '1',
        priceNode = one(price, 'PriceAmount', cbc)!,
        unitPrice = priceSchema.parse(value(price, 'PriceAmount'));
      requireCondition(
        children(node, 'AllowanceCharge').length === 0 &&
          children(price, 'AllowanceCharge').length === 0 &&
          priceNode.attributes.currencyID === currency &&
          !!unitCode &&
          (!base?.attributes.unitCode || base.attributes.unitCode === unitCode) &&
          new Amount(quantity).lt(0) &&
          new Amount(unitPrice).gt(0) &&
          new Amount(priceBaseQuantity).gt(0) &&
          new Amount(net).lt(0) &&
          negativeLineBani(quantity, unitPrice, priceBaseQuantity) === toBani(net),
        'NEGATIVE_INVOICE_LINE',
        'Stornarea necesită cantități negative, prețuri pozitive și valori de linie reconciliate, fără ajustări de linie.',
      );
      sourceLines.push({
        lineId: value(node, 'ID')!,
        quantity,
        unitCode,
        unitPrice,
        priceBaseQuantity,
      });
    }
    const own = several
      ? lineReferences[index]!.filter(
          (item, at, all) => all.findIndex((other) => other.number === item.number) === at,
        )
      : [];
    const note = several
      ? children(node, 'Note', cbc)
          .map((child) => child.text.trim())
          .filter(Boolean)
          .join(' ')
      : '';
    requireCondition(note.length <= 1000, 'XML_FIELD', 'Nota liniei este prea lungă.');
    return {
      id: value(node, 'ID')!,
      description: value(item, 'Name')!,
      net: negative ? new Amount(net).negated().toFixed(2) : net,
      vatCategory: value(category, 'ID')!,
      vatRate: value(category, 'Percent', true),
      ...(own.length
        ? {
            invoiceReferences: own.map((item) => ({
              number: item.number,
              issueDate: corrected.find((entry) => entry.number === item.number)!.dates[0] ?? null,
            })),
          }
        : {}),
      ...(note ? { note } : {}),
      ...statedItem(node, item, credit, negative),
    };
  });
  const document = (several ? invoiceDocumentSchema : singleDocumentSchema).parse({
    parserVersion: several
      ? 'ubl-invoice-5'
      : negative
        ? 'ubl-invoice-4'
        : adjustments.length
          ? 'ubl-invoice-3'
          : typeCode === '386' ||
              references.length > 1 ||
              lines.some((line) => new Amount(line.net).lt(0))
            ? 'ubl-invoice-2'
            : invoiceParserVersion,
    ...(adjustments.length ? { documentAdjustments: adjustments } : {}),
    ...(negative
      ? { sourceInvoice: { typeCode: '380', polarity: 'negative', lines: sourceLines } }
      : {}),
    ...(several
      ? {
          invoiceTypeCode: typeCode,
          invoiceReferences: corrected.map((item) => ({
            number: item.number,
            issueDate: item.dates[0] ?? null,
          })),
        }
      : negative ||
          typeCode === '386' ||
          references.length > 1 ||
          lines.some((line) => new Amount(line.net).lt(0))
        ? { invoiceTypeCode: typeCode, invoiceReferences: references }
        : {}),
    documentType: credit || negative ? 'credit_note' : 'invoice',
    ...(children(root, 'Note', cbc).some((node) => mentionsCashVat(node.text))
      ? { vatOnCollection: true as const }
      : {}),
    number: value(root, 'ID'),
    issueDate: value(root, 'IssueDate'),
    taxPointDate: value(root, 'TaxPointDate', true),
    ...(deliveryDates.length === 1 ? { deliveryDate: deliveryDates[0] } : {}),
    ...(invoicePeriod ? { invoicePeriod } : {}),
    ...statedPayment(root, credit),
    ...statedPayee(root),
    currency,
    ...(accountingTotal[0]
      ? {
          vatCurrency: vatCurrency!,
          // Normalized like every other amount: a negative invoice states its totals as positive.
          vatAccountingTotal: new Amount(
            amount(accountingTotal[0], 'TaxAmount', vatCurrency!, false, negative),
          )
            .abs()
            .toFixed(2),
        }
      : {}),
    supplier: party(root, 'AccountingSupplierParty'),
    customer: party(root, 'AccountingCustomerParty'),
    // Several corrected invoices: none of them is the original, so nothing reads one by mistake.
    originalInvoiceNumber: several ? null : (references[0]?.number ?? null),
    ...(!several && statedDate(references[0]?.issueDate)
      ? { originalInvoiceDate: statedDate(references[0]!.issueDate) }
      : {}),
    customizationId: value(root, 'CustomizationID')!,
    lines,
    taxes: children(taxTotal[0], 'TaxSubtotal').map((node) => {
      const category = one(node, 'TaxCategory')!;
      requireCondition(
        value(one(category, 'TaxScheme')!, 'ID') === 'VAT',
        'XML_TAX',
        'Schema de taxare nu este TVA.',
      );
      return {
        base: monetary(node, 'TaxableAmount'),
        tax: monetary(node, 'TaxAmount'),
        category: value(category, 'ID'),
        rate: value(category, 'Percent', true),
        exemptionReason:
          value(category, 'TaxExemptionReasonCode', true) ??
          value(category, 'TaxExemptionReason', true),
      };
    }),
    totals: {
      lineNet: monetary(totals, 'LineExtensionAmount'),
      net: monetary(totals, 'TaxExclusiveAmount'),
      tax: monetary(taxTotal[0], 'TaxAmount'),
      gross: monetary(totals, 'TaxInclusiveAmount'),
      allowances: amount(totals, 'AllowanceTotalAmount', currency, true),
      charges: amount(totals, 'ChargeTotalAmount', currency, true),
      prepaid: amount(totals, 'PrepaidAmount', currency, true),
      rounding: rounding(totals, currency),
      payable: monetary(totals, 'PayableAmount'),
    },
  });
  const t = document.totals;
  requireCondition(
    !adjustments.length ||
      (sum(adjustments.filter((row) => !row.charge).map((row) => row.amount)).eq(t.allowances) &&
        sum(adjustments.filter((row) => row.charge).map((row) => row.amount)).eq(t.charges)),
    'INVOICE_ALLOWANCE_TOTALS',
    'Reducerile și majorările nu se reconciliază cu totalurile XML.',
  );
  requireCondition(
    new Set(lines.map((line) => line.id)).size === lines.length,
    'XML_LINE_ID',
    'Identificator de linie repetat.',
  );
  requireCondition(
    sum(document.lines.map((line) => line.net)).eq(t.lineNet) &&
      new Amount(t.lineNet).minus(t.allowances).plus(t.charges).eq(t.net) &&
      new Amount(t.net).plus(t.tax).eq(t.gross) &&
      new Amount(t.gross).minus(t.prepaid).plus(t.rounding).eq(t.payable) &&
      sum(document.taxes.map((tax) => tax.base)).eq(t.net) &&
      sum(document.taxes.map((tax) => tax.tax)).eq(t.tax),
    'INVOICE_TOTALS',
    'Totalurile XML nu se reconciliază.',
  );
  return document;
}
