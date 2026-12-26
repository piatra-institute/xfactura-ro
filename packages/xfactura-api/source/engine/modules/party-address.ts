import { and, desc, eq, inArray } from 'drizzle-orm';
import { z } from 'zod';
import { euVatPrefixes } from 'xfactura-core/ro/geo';
import { isValidCui } from 'xfactura-core/ro/identifiers';
import { invoiceKinds } from 'xfactura-core/ro/treatments/invoices';
import {
  parseInvoiceXml,
  statedAddressSchema,
  type InvoiceDocument,
} from 'xfactura-core/ubl/invoice-document';
import type { ObjectStore } from '../adapters/object-store';
import type { Transaction } from '../db/database';
import { documents, evidence } from '../db/schema';

/*
 * A partner's address as its own invoices state it: an extracted fact, read from the structured
 * invoice (e-Factura, issued or uploaded as XML) that states it, and named with that document. It
 * is never written into the partner's details, which a person records (`parties.recordDetails`,
 * `partyVersions`) and which come first wherever an address is needed.
 */

export const partyAddressFact = z.object({
  address: statedAddressSchema,
  documentId: z.string(),
  /** The date of that document. */
  date: z.string(),
});
export type PartyAddressFact = z.infer<typeof partyAddressFact>;

const structured = ['efactura', 'issued', 'ubl_upload'] as const;
const kinds = [
  invoiceKinds.sale,
  invoiceKinds.saleCredit,
  invoiceKinds.purchase,
  invoiceKinds.purchaseCredit,
];
/** How many of a partner's invoices are read for its address, the most likely first. */
const readAtMost = 5;

/** The partner of an invoice of this kind: the buyer of the company's own, else the supplier. */
const partnerIn = (kind: string, body: InvoiceDocument) =>
  kind === invoiceKinds.sale || kind === invoiceKinds.saleCredit ? body.customer : body.supplier;

/**
 * The address each of these partners' invoices state: from the latest one dated up to `until`, or
 * else the earliest after it, that states a city. An invoice recorded before its body kept
 * addresses is read again from its retained XML. Partners whose invoices state none are absent.
 */
export async function statedAddresses(
  tx: Transaction,
  objects: ObjectStore,
  companyId: string,
  partyIds: readonly string[],
  until = '9999-12-31',
): Promise<Map<string, PartyAddressFact>> {
  const found = new Map<string, PartyAddressFact>();
  for (const partyId of new Set(partyIds)) {
    const rows = await tx
      .select({
        id: documents.id,
        kind: documents.kind,
        date: documents.docDate,
        hash: evidence.hash,
        mediaType: evidence.mediaType,
      })
      .from(documents)
      .leftJoin(
        evidence,
        and(eq(evidence.companyId, documents.companyId), eq(evidence.id, documents.evidenceId)),
      )
      .where(
        and(
          eq(documents.companyId, companyId),
          eq(documents.partyId, partyId),
          inArray(documents.authority, [...structured]),
          inArray(documents.kind, kinds),
        ),
      )
      .orderBy(desc(documents.docDate), desc(documents.id));
    const ordered = [
      ...rows.filter((row) => row.date <= until),
      ...rows.filter((row) => row.date > until).reverse(),
    ].slice(0, readAtMost);
    for (const row of ordered) {
      const [stored] = await tx
        .select({ body: documents.body })
        .from(documents)
        .where(and(eq(documents.companyId, companyId), eq(documents.id, row.id)));
      let address = partnerIn(row.kind, JSON.parse(stored!.body) as InvoiceDocument).address;
      if (!address && row.hash && row.mediaType === 'application/xml')
        try {
          address = partnerIn(
            row.kind,
            parseInvoiceXml(await objects.get(companyId, row.hash)),
          ).address;
        } catch {
          // A file that no longer reads states nothing; the next invoice may.
        }
      if (!address?.city) continue;
      found.set(partyId, { address, documentId: row.id, date: row.date });
      break;
    }
  }
  return found;
}

/**
 * Whether a code an invoice names a party by is a company's: a CUI with its check digit, or a VAT
 * code with its Member State's prefix. Any other may be a person's (a CNP, the thirteen zeros of a
 * buyer who gave none, a consumer abroad), whose address and accounts are personal data.
 */
export function namesCompany(party: { taxId: string; country: string }) {
  const code = party.taxId.toUpperCase().replace(/\s+/g, '');
  if (party.country === 'RO') return isValidCui(code.replace(/^RO/, ''));
  const prefix = euVatPrefixes[party.country];
  return prefix !== undefined && code.startsWith(prefix) && code.length > prefix.length + 1;
}

/**
 * An invoice's body for a reader who may not read personal data: without the address of a party
 * that may be a person, nor the accounts and the payment reference of such a supplier or payee
 * (a payee's code is all that tells: without a CUI, it may be a person). Other
 * bodies are returned as they are.
 */
export function withoutPersonalFacts(body: unknown): { body: unknown; withheld: boolean } {
  const invoice = body as Partial<InvoiceDocument> | null;
  if (!invoice?.supplier || !invoice.customer) return { body, withheld: false };
  const shown = { ...invoice };
  for (const role of ['supplier', 'customer'] as const) {
    const party = invoice[role]!;
    if (party.address && !namesCompany(party)) {
      const { address: _address, ...rest } = party;
      shown[role] = rest;
    }
  }
  const payee = invoice.payee;
  const paysCompany =
    !payee || (payee.id !== undefined && namesCompany({ taxId: payee.id, country: 'RO' }));
  if (!namesCompany(invoice.supplier) || !paysCompany) {
    delete shown.payeeIbans;
    delete shown.paymentReference;
  }
  if (!paysCompany) delete shown.payee;
  return {
    body: shown,
    withheld:
      shown.supplier !== invoice.supplier ||
      shown.customer !== invoice.customer ||
      shown.payeeIbans !== invoice.payeeIbans ||
      shown.payee !== invoice.payee ||
      shown.paymentReference !== invoice.paymentReference,
  };
}
