import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { DomainError, requireCondition } from 'xfactura-core/errors';
import {
  calculateInvoice,
  fromInvoicer,
  invoicerInvoiceSchema,
  writeInvoice,
  type InvoiceDraft,
} from 'xfactura-core/einvoice';
import { canonical, hashOf } from 'xfactura-core/hash';
import { documentIdentity } from 'xfactura-core/documents/schemas';
import { isValidCnp } from 'xfactura-core/ro/identifiers';
import { invoiceKinds } from 'xfactura-core/ro/treatments/invoices';
import {
  parseInvoiceXml,
  recordedAs,
  type InvoiceDocument,
} from 'xfactura-core/ubl/invoice-document';
import type { Transaction } from '../db/database';
import { companies, documents, evidence, parties } from '../db/schema';
import type { ObjectStore } from '../adapters/object-store';
import type { PartyIdentities } from '../db/identity';
import type { Actor, Commands, Ids } from '../kernel/commands';
import {
  cnpNamedBy,
  holdsNamedCnp,
  cnpsOfCode,
  holdsCnp,
  nameWithoutCnps,
  unnamedPerson,
} from '../kernel/personal';
import { joinIdentityGroup } from '../kernel/sources';
import { appendDetails } from './sales';

export const invoicerImportInput = z.object({ evidenceId: z.uuid() }).strict();

/**
 * What became of one exported record:
 * - `imported`: a sales document now exists, known only from the export (no SPV confirmation);
 * - `duplicate`: the same content as an imported record with the same number;
 * - `conflict`: records share a number but differ, so none of them is imported;
 * - `invalid`: the record cannot be an e-Factura, or its buyer cannot be a partner of the books
 *   (the code says why);
 * - `not_seller`: the company is not the seller;
 * - `existing`: an earlier import already holds this record.
 *
 * To a caller who may not read personal data a record whose buyer is named by CNP, or whose number
 * may be one, is `invalid`, with the code `PERSONAL_DATA`, whether or not the books hold it
 * (`refuseNamedCnp`).
 */
export type RecordOutcome = {
  id: string;
  number: string;
  state: 'imported' | 'duplicate' | 'conflict' | 'invalid' | 'not_seller' | 'existing';
  documentId?: string;
  code?: string;
  notes: string[];
};
export const invoicerImportView = z.object({
  adapter: z.literal('xfactura-web-export-1'),
  records: z.number(),
  states: z.record(z.string(), z.number()),
  outcomes: z.array(
    z.object({
      id: z.string(),
      number: z.string(),
      state: z.string(),
      documentId: z.string().optional(),
      code: z.string().optional(),
      notes: z.array(z.string()),
    }),
  ),
});

/** An exported record as converted: its draft and body when it can be a sales document, the
 * codes of the conversion's notes, and the refusal's code when it cannot. */
export type Converted = {
  id: string;
  number: string;
  date: string;
  draft?: InvoiceDraft;
  body?: InvoiceDocument;
  notes: string[];
  code?: string;
};

/** A value the export may hold, as text only when it is a string or a finite number. */
const plainText = (value: unknown) =>
  typeof value === 'string'
    ? value
    : typeof value === 'number' && Number.isFinite(value)
      ? String(value)
      : '';

/** A record's own outcome, whatever it holds: anything that can throw is read inside the
 * boundary, what names a refused record is only a string or a number it holds, and its code is
 * a refusal's (`DomainError`) or `INVALID_RECORD`, never read from whatever else was thrown. */
export function convert(record: unknown): Converted {
  let fallback: Converted = { id: '', number: '', date: '', notes: [] };
  try {
    const loose = (typeof record === 'object' && record !== null ? record : {}) as {
      id?: unknown;
      metadata?: unknown;
    };
    const metadata = (
      typeof loose.metadata === 'object' && loose.metadata !== null ? loose.metadata : {}
    ) as { number?: unknown };
    fallback = { ...fallback, id: plainText(loose.id), number: plainText(metadata.number) };
    const parsed = invoicerInvoiceSchema.parse(record);
    const { draft, notes } = fromInvoicer(parsed);
    const codes = notes.map((note) => note.code);
    // Thirteen digits are an individual's code, a CUI has at most ten: a Romanian buyer known by
    // them is a person with that CNP or, as the conversion read the issue date's rule, one who
    // gave no code. Any other such code names no partner the books can record (the database
    // refuses it, `inv:party_cnp`), so the record is refused on its own.
    const code = buyerCode(draft);
    if (
      draft.buyer.address.country === 'RO' &&
      /^\d{13}$/.test(code) &&
      !isValidCnp(code) &&
      !codes.includes('UNIDENTIFIED_PERSON')
    )
      return { ...fallback, notes: codes, code: 'BUYER_INVALID_CNP' };
    const body = parseInvoiceXml(new TextEncoder().encode(writeInvoice(calculateInvoice(draft))));
    return {
      id: parsed.id,
      number: draft.number,
      date: String(draft.issueDate),
      draft,
      body,
      notes: codes,
    };
  } catch (error) {
    let code = 'INVALID_RECORD';
    try {
      // What was thrown may be anything, even an object that throws when it is inspected.
      if (error instanceof DomainError) code = error.code;
    } catch {
      code = 'INVALID_RECORD';
    }
    return { ...fallback, code };
  }
}

/** The buyer's code as a partner is known by it, without the RO prefix. */
const buyerCode = (draft: InvoiceDraft) =>
  (draft.buyer.vatId ?? draft.buyer.legalId ?? '').replace(/^RO/i, '');

/**
 * The partner for a buyer: an individual is known by the keyed hash of the CNP, never the CNP,
 * the same identity an employee who is this person has. An individual who gave no code (the
 * conversion's `UNIDENTIFIED_PERSON`) is the partner the books invoice such a buyer as: an
 * individual without an identifier (`parties.create` without a code, `sales.issue` with
 * `b2c.identification: 'none'`). Nothing tells two of them apart, so each record has its own. Its
 * details are its name and address, without the thirteen-zero code or any identifier: the address
 * is what identifies a partner without a code in the D394. They are personal data, which
 * `parties.get` gives only to callers who may read it, and the export is `personal` evidence
 * (`evidenceClasses`). The buyer's code is read as an e-Factura's partner's is (`partyFor`): the
 * document keeps it as the conversion writes it, the XML the invoicer uploaded, and a CNP written
 * with a label, in groups or beside other characters (`CNP1800101400016`, `1800-1014-00016`) is
 * that person; a code holding several CNPs names no one person, and is an individual without an
 * identifier too. A new partner's name is kept without a CNP the buyer's name holds
 * (`nameWithoutCnps`), `Persoană fizică` when nothing else is left of it.
 */
async function buyerParty(
  tx: Transaction,
  actor: Actor,
  item: Converted,
  ids: Ids,
  identities: PartyIdentities,
): Promise<string> {
  const buyer = item.draft!.buyer;
  const code = buyerCode(item.draft!);
  const romanian = buyer.address.country === 'RO';
  const name = nameWithoutCnps(buyer.name, romanian ? cnpsOfCode(code) : []) || unnamedPerson;
  const cnp = romanian ? cnpNamedBy(code) : null;
  const individual = cnp !== null;
  if (item.notes.includes('UNIDENTIFIED_PERSON') || (romanian && !individual && holdsCnp(code))) {
    const id = ids();
    await tx.insert(parties).values({
      id,
      companyId: actor.companyId,
      kind: 'ro_individual',
      country: buyer.address.country,
      taxId: null,
      name,
      createdBy: actor.actorId,
    });
    await appendDetails(tx, actor, id, { name, address: buyer.address });
    return id;
  }
  const taxId = individual ? identities.ofCnp(actor.companyId, cnp) : code;
  const [existing] = await tx
    .select()
    .from(parties)
    .where(
      and(
        eq(parties.companyId, actor.companyId),
        eq(parties.country, buyer.address.country),
        eq(parties.taxId, taxId),
      ),
    );
  const id = existing?.id ?? ids();
  if (!existing)
    await tx.insert(parties).values({
      id,
      companyId: actor.companyId,
      kind: individual
        ? 'ro_individual'
        : buyer.address.country === 'RO'
          ? 'ro_legal_entity'
          : 'eu_taxable',
      country: buyer.address.country,
      taxId,
      name,
      createdBy: actor.actorId,
    });
  // A CNP buyer's details would carry the CNP, so none are kept; the CNP is recorded sealed
  // (`parties.recordCnp`). The details of a buyer who gave no code (above) hold no identifier and
  // are kept: like any individual's, they are personal data, read only by callers who may read
  // it (`parties.get`).
  if (!individual) await appendDetails(tx, actor, id, { ...buyer, name });
  return id;
}

/**
 * Whether the document an earlier import stored holds this record. A person buyer's CNP, or the
 * thirteen-zero code of a person who gave none, is written as the buyer's legal identifier
 * (BT-47); documents imported from an older conversion hold the same code as the VAT identifier,
 * `RO` and the code, when it was typed with the prefix or the VAT-payer toggle was on. That one
 * representation is the only difference allowed, besides the facts the reader did not keep then
 * (`recordedAs`); every other field compares exactly.
 */
export function sameRecord(stored: string, item: Converted): boolean {
  const body = item.body!;
  if (recordedAs(stored, body)) return true;
  const { customer } = body;
  const buyer = item.draft!.buyer;
  const person =
    customer.country === 'RO' &&
    !buyer.vatId &&
    buyer.legalId === customer.taxId &&
    (isValidCnp(customer.taxId) || item.notes.includes('UNIDENTIFIED_PERSON'));
  return (
    person &&
    recordedAs(stored, { ...body, customer: { ...customer, taxId: `RO${customer.taxId}` } })
  );
}

/**
 * Imports the browser invoicer's export (adapter `xfactura-web-export-1`) as the company's
 * past sales. The export file is the evidence; the documents are what it states, converted
 * exactly as the invoicer would now write them. SPV archives, when imported, are the authority.
 */
export class InvoicerImport {
  constructor(
    private readonly commands: Commands,
    private readonly objects: ObjectStore,
    private readonly identities: PartyIdentities,
  ) {}

  run(actor: Actor, key: string, input: z.infer<typeof invoicerImportInput>) {
    return this.commands.run(actor, key, 'invoices.importInvoicer', input, 'write', async (tx) => {
      const [source] = await tx
        .select()
        .from(evidence)
        .where(and(eq(evidence.companyId, actor.companyId), eq(evidence.id, input.evidenceId)));
      requireCondition(source, 'EVIDENCE', 'Documentul justificativ nu este disponibil.', 404);
      let raw: unknown;
      try {
        raw = JSON.parse(
          new TextDecoder('utf-8', { fatal: true }).decode(
            await this.objects.get(actor.companyId, source.hash),
          ),
        );
      } catch {
        throw new DomainError(
          'INVOICER_EXPORT',
          'Fișierul nu este un export JSON al facturierului.',
        );
      }
      const records = Array.isArray(raw)
        ? raw
        : Object.values((raw as { invoices?: Record<string, unknown> })?.invoices ?? {});
      requireCondition(
        records.length > 0 && records.length <= 20000,
        'INVOICER_EXPORT',
        'Exportul nu conține facturi sau depășește 20 000 de facturi.',
      );
      const [company] = await tx.select().from(companies).where(eq(companies.id, actor.companyId));

      // Oldest first, so a buyer's details are versioned in the order they were used.
      const converted = records
        .map(convert)
        .sort((a, b) => (a.date === b.date ? (a.id < b.id ? -1 : 1) : a.date < b.date ? -1 : 1));
      const outcomes: RecordOutcome[] = [];
      const personal = (await this.commands.readable(tx, actor))(['personal']);
      const groups = Map.groupBy(
        converted.filter((item) => item.body),
        (item) => item.number,
      );
      for (const item of converted) {
        const base = { id: item.id, number: item.number, notes: item.notes };
        if (!item.body || !item.draft) {
          outcomes.push({ ...base, state: 'invalid', code: item.code! });
          continue;
        }
        const seller = (item.draft.seller.vatId ?? item.draft.seller.legalId ?? '').replace(
          /^RO/i,
          '',
        );
        if (seller !== company!.cui) {
          outcomes.push({ ...base, state: 'not_seller' });
          continue;
        }
        if (!personal && holdsNamedCnp([item.draft.buyer, item.body])) {
          outcomes.push({ ...base, state: 'invalid', code: 'PERSONAL_DATA' });
          continue;
        }
        const group = groups.get(item.number)!;
        const contents = new Set(group.map((other) => canonical(other.body)));
        if (contents.size > 1) {
          outcomes.push({ ...base, state: 'conflict', code: 'NUMBER_CONFLICT' });
          continue;
        }
        if (group[0] !== item) {
          outcomes.push({ ...base, state: 'duplicate' });
          continue;
        }
        const sourceKey = `invoicer:${hashOf([company!.cui, item.number, item.date])}`;
        const content = canonical(item.body);
        const [existing] = await tx
          .select()
          .from(documents)
          .where(and(eq(documents.companyId, actor.companyId), eq(documents.sourceKey, sourceKey)));
        if (existing) {
          outcomes.push(
            sameRecord(existing.body, item)
              ? { ...base, state: 'existing', documentId: existing.id }
              : { ...base, state: 'conflict', code: 'DOCUMENT_CONFLICT', documentId: existing.id },
          );
          continue;
        }
        const documentId = this.commands.ids();
        const identityKey = documentIdentity(invoiceKinds.sale, item.body, company!.cui);
        await tx.insert(documents).values({
          id: documentId,
          companyId: actor.companyId,
          kind: invoiceKinds.sale,
          schema: item.body.parserVersion,
          body: content,
          bodyHash: hashOf(item.body),
          sourceKey,
          evidenceId: source.id,
          origin: 'invoicer-export',
          docDate: item.date,
          partyId: await buyerParty(tx, actor, item, this.commands.ids, this.identities),
          currency: item.body.currency,
          number: item.number,
          identityKey,
          authority: 'invoicer',
          createdBy: actor.actorId,
        });
        await joinIdentityGroup(tx, actor, { id: documentId, identityKey });
        outcomes.push({ ...base, state: 'imported', documentId });
      }
      const states: Record<string, number> = {};
      for (const outcome of outcomes) states[outcome.state] = (states[outcome.state] ?? 0) + 1;
      return {
        adapter: 'xfactura-web-export-1' as const,
        records: records.length,
        states,
        outcomes,
      };
    });
  }
}
