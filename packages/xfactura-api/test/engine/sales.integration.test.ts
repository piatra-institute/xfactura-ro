import { afterAll, describe, expect, test } from 'bun:test';
import { $ } from 'bun';
import { and, eq } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  calculateInvoice,
  fromInvoicer,
  readInvoice,
  verifyInvoice,
  writeInvoice,
  type InvoicerInvoice,
  type Party,
} from 'xfactura-core/einvoice';
import { canonical, hashOf } from 'xfactura-core/hash';
import { invoiceKinds } from 'xfactura-core/ro/treatments/invoices';
import { parseInvoiceXml } from 'xfactura-core/ubl/invoice-document';
import { documents } from '../../source/engine/db/schema';
import { convert, sameRecord, type Converted } from '../../source/engine/modules/invoicer-import';
import { previewView } from '../../source/engine/modules/sales';
import {
  AnafKits,
  DukIntegrator,
  saftKitId,
  type DeclarationValidator,
} from '../../source/engine/adapters/declaration-validator';
import type { ProposalView } from '../../source/engine/kernel/views';
import { scenario, type Scenario } from './scenario';
import {
  buyerDetails,
  salesCompany,
  sellerDetails,
  service,
  type Issued,
  type Preview,
} from './fixtures/sales';

const open: Scenario[] = [];
afterAll(async () => {
  await Promise.all(open.map((s) => s.dispose()));
});

/** A VAT-registered company with its invoicing details, one buyer and series XF. */
async function company() {
  const s = await scenario();
  open.push(s);
  return { s, ...(await salesCompany(s)) };
}

const balance = async (s: Scenario, account: string) =>
  (await s.trialBalance()).rows.find((row) => row.account === account)?.closing;

describe('issuing', () => {
  test('numbers at issue, keeps the e-Factura XML and recognizes the sale', async () => {
    const { s, issue, proposal, series } = await company();
    const first = await issue();
    const second = await issue({ issueDate: '2026-03-11', lines: [service('250.50')] });
    expect([first.number, second.number]).toEqual(['XF0001', 'XF0002']);
    expect(first.totals.payable).toBe('121.00');

    const { bytes } = await s.engine.evidence.read(s.owner, first.evidenceId);
    const xml = readInvoice(bytes);
    expect(xml).toMatchObject({
      number: 'XF0001',
      issueDate: '2026-03-10',
      seller: { vatId: 'RO12345678' },
      buyer: { vatId: 'RO14399840' },
    });
    expect(verifyInvoice(xml)).toEqual([]);

    const recognized = await proposal(first.recognition.proposalId!);
    expect(recognized.status).toBe('proposed');
    await s.post(await s.approve(recognized));
    expect(await balance(s, '4111')).toEqual({ debit: '121.00', credit: '0.00' });
    expect(await balance(s, '704')).toEqual({ debit: '0.00', credit: '100.00' });
    expect(await balance(s, '4427')).toEqual({ debit: '0.00', credit: '21.00' });

    const [listed] = await s.list<{ nextNumber: string }>(s.owner, 'sales.series.list');
    expect(listed!.nextNumber).toBe('XF0003');
    expect(series.nextNumber).toBe('XF0001');
  });

  test('concurrent issues receive consecutive numbers', async () => {
    const { issue } = await company();
    const issued = await Promise.all(Array.from({ length: 6 }, () => issue()));
    expect(issued.map((item) => item.number).sort()).toEqual([
      'XF0001',
      'XF0002',
      'XF0003',
      'XF0004',
      'XF0005',
      'XF0006',
    ]);
  });

  test('a retry returns the same invoice and consumes no number', async () => {
    const { s, issue } = await company();
    const key = randomUUID();
    const first = await issue({}, key);
    expect(await issue({}, key)).toEqual(first);
    expect((await issue()).number).toBe('XF0002');
    expect((await s.refused(issue({ lines: [service('5')] }, key)))?.code).toBe(
      'IDEMPOTENCY_CONFLICT',
    );
  });

  test('refuses an invoice that would be invalid, without using a number', async () => {
    const { s, issue, preview, buyer } = await company();
    const problems = async (input: Record<string, unknown>) =>
      (await preview(input)).problems.map((problem) => problem.code);
    // 19% stopped being the standard rate on 2025-08-01.
    expect(await problems({ lines: [service('100', '19')] })).toEqual(['VAT_RATE']);
    // The reduced rate needs the supply of art. 291 alin. (2) that justifies it.
    expect(await problems({ lines: [service('100', '11')] })).toEqual(['REDUCED_RATE_BASIS']);
    expect(
      await problems({
        lines: [service('100', '11')],
        reducedRateBasis: 'art. 291 alin. (2) lit. h): cazare în sectorul hotelier',
      }),
    ).toEqual([]);
    expect(await problems({ currency: 'EUR' })).toEqual(['VAT_CURRENCY']);
    // The standard rate is reviewed only through 30 June 2027.
    expect(await problems({ issueDate: '2027-01-04' })).toEqual([]);
    expect(await problems({ issueDate: '2027-07-01' })).toEqual(['RULE_GAP']);
    expect(await problems({ typeCode: '381' })).toEqual(['CREDIT_REFERENCE']);
    expect((await preview()).xml).toContain('<cbc:ID>XF0001</cbc:ID>');

    expect((await s.refused(issue({ lines: [service('100', '19')] })))?.code).toBe('VAT_RATE');
    await issue({ issueDate: '2026-03-20' });
    expect(await problems({ issueDate: '2026-03-19' })).toEqual(['SERIES_DATE']);

    await s.invoke(s.owner, 'parties.recordDetails', {
      partyId: buyer.id,
      details: buyerDetails('14399840', 'București', 'RO-B'),
    });
    expect(await problems({ issueDate: '2026-03-20' })).toEqual(['RO_SECTOR']);
    expect((await preview({ issueDate: '2026-03-20' })).number).toBe('XF0002');
  });

  test('requires the details of both parties and how an individual identified (B2C)', async () => {
    const { s, preview } = await company();
    const stranger = await s.party('Fără Date SRL', '18547290');
    expect((await preview({ buyerId: stranger.id })).problems.map((p) => p.code)).toEqual([
      'BUYER_DETAILS',
    ]);
    const person = await s.invoke<{ id: string }>(s.owner, 'parties.create', {
      kind: 'ro_individual',
      country: 'RO',
      name: 'Ion Popescu',
    });
    expect((await preview({ buyerId: person.id })).problems.map((p) => p.code)).toContain(
      'B2C_IDENTIFICATION',
    );
    expect(
      (
        await s.refused(
          s.invoke(s.owner, 'parties.recordDetails', {
            partyId: stranger.id,
            details: buyerDetails('99999999'),
          }),
        )
      )?.code,
    ).toBe('PARTY_IDENTITY');
    expect(
      (
        await s.refused(
          s.invoke(s.owner, 'sales.seller.record', {
            details: { ...sellerDetails, vatId: 'RO14399840' },
          }),
        )
      )?.code,
    ).toBe('SELLER_IDENTITY');
  });

  test('a credit note corrects one issued invoice and reverses its recognition', async () => {
    const { s, issue, proposal } = await company();
    const invoice = await issue();
    await s.post(await s.approve(await proposal(invoice.recognition.proposalId!)));
    const credit = await issue({
      typeCode: '381',
      issueDate: '2026-04-02',
      precedingDocumentIds: [invoice.documentId],
    });
    expect(credit.number).toBe('XF0002');
    const { bytes } = await s.engine.evidence.read(s.owner, credit.evidenceId);
    expect(readInvoice(bytes)).toMatchObject({
      typeCode: '381',
      precedingInvoices: [{ number: 'XF0001', issueDate: '2026-03-10' }],
    });
    const reversed = await proposal(credit.recognition.proposalId!);
    expect(reversed.issues.filter((issue) => issue.severity === 'block')).toEqual([]);
    await s.post(await s.approve(reversed));
    expect(await balance(s, '4111')).toEqual({ debit: '0.00', credit: '0.00' });
    expect(await balance(s, '704')).toEqual({ debit: '0.00', credit: '0.00' });
  });

  test('a posting policy posts issued invoices as they are issued', async () => {
    const { s, issue, proposal } = await company();
    const sample = await proposal((await issue()).recognition.proposalId!);
    await s.invoke(s.reviewer, 'policies.create', {
      name: 'Facturi emise din seria XF',
      treatments: ['invoices.recognize'],
      rulesHashes: [sample.rulesHash],
      preconditions: [
        { kind: 'noWarnings' },
        { kind: 'accountsWithin', prefixes: ['4111', '704', '4427'] },
      ],
      validFrom: '2026-01-01',
      expiresAt: new Date(Date.now() + 30 * 86_400_000).toISOString(),
    });
    const automatic = await issue({ issueDate: '2026-03-12' });
    expect((await proposal(automatic.recognition.proposalId!)).status).toBe('posted');
    expect(await balance(s, '4111')).toEqual({ debit: '121.00', credit: '0.00' });
  });

  test('only people with write permission issue; only owners configure', async () => {
    const { s, issue } = await company();
    expect((await s.refused(issue({}, undefined, s.viewer)))?.code).toBe('FORBIDDEN');
    expect((await issue({}, undefined, s.reviewer)).number).toBe('XF0001');
    expect(
      (
        await s.refused(
          s.invoke(s.reviewer, 'sales.series.create', { code: 'B', revenueAccount: '704' }),
        )
      )?.code,
    ).toBe('FORBIDDEN');
    const issueOperation = s.engine.operations.get('sales.issue');
    expect([issueOperation.agent, issueOperation.approval]).toEqual([false, 'human']);
    expect(s.engine.operations.get('sales.preview').agent).toBe(true);
  });
});

describe('invoicer export import', () => {
  const party = (vatNumber: string, extra: Record<string, unknown> = {}) => ({
    name: 'Client Export SRL',
    vatNumber,
    address: 'Str. Exemplu 2',
    city: 'Cluj-Napoca',
    county: 'Cluj',
    country: 'România',
    ...extra,
  });
  const seller = party('RO12345678', { name: 'Pilot SRL' });
  const record = (
    id: string,
    number: string,
    price: number,
    extra: Record<string, unknown> = {},
  ) => ({
    id,
    seller,
    buyer: party('RO14399840'),
    metadata: {
      number,
      currency: 'RON',
      issueDate: Date.parse('2025-09-10T09:00:00Z'),
      dueDate: Date.parse('2025-10-10T09:00:00Z'),
    },
    products: [{ name: 'Servicii', price, quantity: 1, vatRate: 21, vatIncluded: false }],
    ...extra,
  });
  const exported = {
    exportedAt: Date.parse('2026-10-26T00:00:00Z'),
    defaultSeller: 'RO12345678',
    companies: {},
    inventory: {},
    invoices: Object.fromEntries(
      [
        record('a', '20250001', 1000),
        record('a-again', '20250001', 1000),
        record('b-first', '20250002', 500),
        record('b-second', '20250002', 550),
        record('no-sector', '20250003', 100, {
          buyer: party('RO14399840', { county: 'București', city: 'București' }),
        }),
        record('person', '20250004', 200, {
          buyer: party('1800101400016', { name: 'Ion Popescu' }),
        }),
        record('other-seller', '20250005', 100, { seller: party('RO18547290') }),
      ].map((item) => [item.id, item]),
    ),
  };

  test('gives every record one outcome and imports only what it can trust', async () => {
    const { s } = await company();
    const { id: evidenceId } = await s.invoke<{ id: string }>(s.owner, 'evidence.record', {
      filename: 'xfactura-ro-export.json',
      mediaType: 'application/json',
      base64: Buffer.from(JSON.stringify(exported)).toString('base64'),
    });
    type Report = {
      states: Record<string, number>;
      outcomes: { id: string; state: string; code?: string; documentId?: string }[];
    };
    const report = await s.invoke<Report>(s.owner, 'invoices.importInvoicer', { evidenceId });
    const state = Object.fromEntries(
      report.outcomes.map((item) => [item.id, [item.state, item.code]]),
    );
    expect(state).toEqual({
      a: ['imported', undefined],
      'a-again': ['duplicate', undefined],
      'b-first': ['conflict', 'NUMBER_CONFLICT'],
      'b-second': ['conflict', 'NUMBER_CONFLICT'],
      'no-sector': ['invalid', 'INVOICER_SECTOR'],
      person: ['imported', undefined],
      'other-seller': ['not_seller', undefined],
    });

    const documents = await s.list<{ number: string; kind: string; totals: { gross: string } }>(
      s.owner,
      'documents.list',
    );
    expect(documents.map((item) => [item.number, item.kind, item.totals.gross]).sort()).toEqual([
      ['20250001', 'invoice.issued', '1210.00'],
      ['20250004', 'invoice.issued', '242.00'],
    ]);
    const partners = await s.list<{ id: string; kind: string; taxId: string }>(
      s.owner,
      'parties.list',
    );
    const person = partners.find((item) => item.kind === 'ro_individual')!;
    // A keyed hash of the CNP, never the CNP nor its plain SHA-256.
    expect(person.taxId).toMatch(/^cnp:k1:[a-f0-9]{64}$/);
    // The export names an individual by CNP: the file is personal data.
    expect(
      (await s.list<{ id: string; dataClasses: string[] }>(s.owner, 'evidence.list')).find(
        (item) => item.id === evidenceId,
      )?.dataClasses,
    ).toEqual(['evidence', 'personal']);
    expect(
      (await s.invoke<{ details: unknown }>(s.owner, 'parties.get', { partyId: person.id }))
        .details,
    ).toBeNull();
    const client = partners.find((item) => item.taxId === '14399840')!;
    expect(
      (
        await s.invoke<{ details: { address: { subdivision: string } } }>(s.owner, 'parties.get', {
          partyId: client.id,
        })
      ).details.address.subdivision,
    ).toBe('RO-CJ');

    // Importing the same export again adds nothing.
    const again = await s.invoke<Report>(s.owner, 'invoices.importInvoicer', { evidenceId });
    expect(again.states).toEqual({
      existing: 2,
      duplicate: 1,
      conflict: 2,
      invalid: 1,
      not_seller: 1,
    });
  });

  /** Records an export of these invoices as evidence. */
  const exportOf = async (s: Scenario, items: InvoicerInvoice[]) =>
    (
      await s.invoke<{ id: string }>(s.owner, 'evidence.record', {
        filename: 'xfactura-ro-export.json',
        mediaType: 'application/json',
        base64: Buffer.from(JSON.stringify(items)).toString('base64'),
      })
    ).id;
  /** Imports an export: each record's state and code. */
  const imported = async (s: Scenario, evidenceId: string) =>
    Object.fromEntries(
      (
        await s.invoke<{ outcomes: { id: string; state: string; code?: string }[] }>(
          s.owner,
          'invoices.importInvoicer',
          { evidenceId },
        )
      ).outcomes.map((item) => [item.id, [item.state, item.code]]),
    );
  /** A record issued on a date the register gives the thirteen-zero code for. */
  const inOctober = (id: string, number: string, price: number, buyer: Record<string, unknown>) =>
    record(id, number, price, {
      buyer,
      metadata: {
        number,
        currency: 'RON',
        issueDate: Date.parse('2026-10-10T09:00:00Z'),
        dueDate: Date.parse('2026-11-10T09:00:00Z'),
      },
    }) as InvoicerInvoice;
  /** The conversion's draft and body of a record, as the importer holds them. */
  const converted = (source: InvoicerInvoice): Converted => {
    const { draft, notes } = fromInvoicer(source);
    const body = parseInvoiceXml(new TextEncoder().encode(writeInvoice(calculateInvoice(draft))));
    return {
      id: source.id,
      number: draft.number,
      date: String(draft.issueDate),
      draft,
      body,
      notes: notes.map((note) => note.code),
    };
  };
  /** The document an import stored from the same conversion with the buyer's identifiers as
   * `stored` gives them; by default the earlier form, `RO` and the legal identifier as the VAT
   * identifier. */
  const storeEarlier = async (
    s: Scenario,
    source: InvoicerInvoice,
    evidenceId: string,
    stored: (buyer: Party) => Party = ({ legalId, ...buyer }) => ({
      ...buyer,
      vatId: `RO${legalId}`,
    }),
  ) => {
    const { draft } = fromInvoicer(source);
    const body = parseInvoiceXml(
      new TextEncoder().encode(
        writeInvoice(calculateInvoice({ ...draft, buyer: stored(draft.buyer) })),
      ),
    );
    // The row the importer writes, under its key: the company's CUI, the number and the date.
    const date = String(draft.issueDate);
    const sourceKey = `invoicer:${hashOf(['12345678', draft.number, date])}`;
    await s.db.write((tx) =>
      tx.insert(documents).values({
        id: randomUUID(),
        companyId: s.company.id,
        kind: invoiceKinds.sale,
        schema: body.parserVersion,
        body: canonical(body),
        bodyHash: hashOf(body),
        sourceKey,
        evidenceId,
        origin: 'invoicer-export',
        docDate: date,
        currency: body.currency,
        number: draft.number,
        authority: 'invoicer',
        createdBy: s.owner.actorId,
      }),
    );
    return { sourceKey, body: canonical(body), taxId: body.customer.taxId };
  };

  test('a person buyer imported with the earlier VAT-identifier form imports again as existing', async () => {
    const { s } = await company();
    // The repository's synthetic CNP, and the thirteen-zero code of a person who gave none, on a
    // date the register gives that code for; both typed with RO and the VAT-payer toggle on.
    const person = record('person', '20260020', 300, {
      buyer: party('RO1800101400016', { name: 'Ion Exemplu', vatPayer: true }),
    }) as InvoicerInvoice;
    const unidentified = inOctober(
      'unidentified',
      '20260021',
      150,
      party('RO0000000000000', { name: 'Client fără cod', vatPayer: true }),
    );
    const first = await exportOf(s, [person, unidentified]);
    const stored = [
      await storeEarlier(s, person, first),
      await storeEarlier(s, unidentified, first),
    ];
    expect(stored.map((item) => item.taxId)).toEqual(['RO1800101400016', 'RO0000000000000']);

    expect(await imported(s, first)).toEqual({
      person: ['existing', undefined],
      unidentified: ['existing', undefined],
    });
    // The stored documents keep their body and evidence.
    for (const { sourceKey, body } of stored) {
      const [row] = await s.db.read((tx) =>
        tx
          .select()
          .from(documents)
          .where(and(eq(documents.companyId, s.company.id), eq(documents.sourceKey, sourceKey))),
      );
      expect([row!.body, row!.evidenceId]).toEqual([body, first]);
    }

    // Any other difference is still a conflict.
    const changed = await exportOf(s, [
      { ...person, products: [{ ...person.products[0]!, price: 301 }] },
      { ...unidentified, buyer: { ...unidentified.buyer, name: 'Alt client' } },
    ]);
    expect(await imported(s, changed)).toEqual({
      person: ['conflict', 'DOCUMENT_CONFLICT'],
      unidentified: ['conflict', 'DOCUMENT_CONFLICT'],
    });
  });

  test('a buyer’s CNP written with a label imports as the person, and the document keeps the code as the invoicer wrote it', async () => {
    const { s } = await company();
    const labelled = (id: string, number: string, code: string) =>
      inOctober(id, number, 100, party(code, { name: 'Ion Exemplu' }));
    const spaced = labelled('spaced', '20260131', 'CNP 1800101400016');
    const colon = labelled('colon', '20260132', 'CNP: 1800101400016');
    const evidenceId = await exportOf(s, [spaced, colon]);
    expect(await imported(s, evidenceId)).toEqual({
      spaced: ['imported', undefined],
      colon: ['imported', undefined],
    });
    // The document is the conversion's, the XML the invoicer uploaded: the code as it wrote it.
    const stored = await s.db.read((tx) =>
      tx
        .select()
        .from(documents)
        .where(and(eq(documents.companyId, s.company.id), eq(documents.origin, 'invoicer-export'))),
    );
    const bodies = Object.fromEntries(stored.map((row) => [row.number, row.body]));
    expect(bodies).toEqual({
      '20260131': canonical(converted(spaced).body!),
      '20260132': canonical(converted(colon).body!),
    });
    expect([converted(spaced), converted(colon)].map((item) => item.body!.customer.taxId)).toEqual([
      'CNP1800101400016',
      'CNP:1800101400016',
    ]);
    // Only the partner reads the code: both records name the one person, by the keyed CNP.
    const partners = await s.list<{ kind: string; taxId: string }>(s.owner, 'parties.list');
    expect(
      partners.filter((item) => item.kind === 'ro_individual').map((item) => item.taxId),
    ).toEqual([expect.stringMatching(/^cnp:k1:[a-f0-9]{64}$/)]);
    expect(new Set(stored.map((row) => row.partyId)).size).toBe(1);
    // Imported again, the records are existing; any other difference is still a conflict.
    expect(await imported(s, evidenceId)).toEqual({
      spaced: ['existing', undefined],
      colon: ['existing', undefined],
    });
    const changed = await exportOf(s, [
      { ...spaced, products: [{ ...spaced.products[0]!, price: 101 }] },
    ]);
    expect(await imported(s, changed)).toEqual({ spaced: ['conflict', 'DOCUMENT_CONFLICT'] });
  });

  test('only a person buyer’s code may differ by its RO prefix from the stored document', async () => {
    const { s } = await company();
    // A foreign buyer whose code passes the CNP check, and an ordinary company without its VAT
    // code, each stored as `RO` and the code; a company with its VAT code stored without `RO`.
    const foreign = record('foreign', '20250031', 100, {
      buyer: party('1800101400016', { country: 'Germania', county: '', city: 'Berlin' }),
    }) as InvoicerInvoice;
    const company14 = record('company', '20250032', 100, {
      buyer: party('14399840', { vatPayer: false }),
    }) as InvoicerInvoice;
    const prefixed = record('prefixed', '20250033', 100) as InvoicerInvoice;
    const evidenceId = await exportOf(s, [foreign, company14, prefixed]);
    expect(
      [
        await storeEarlier(s, foreign, evidenceId),
        await storeEarlier(s, company14, evidenceId),
        await storeEarlier(s, prefixed, evidenceId, ({ vatId, ...buyer }) => ({
          ...buyer,
          legalId: vatId!.replace(/^RO/, ''),
        })),
      ].map((item) => item.taxId),
    ).toEqual(['RO1800101400016', 'RO14399840', '14399840']);
    expect(await imported(s, evidenceId)).toEqual({
      foreign: ['conflict', 'DOCUMENT_CONFLICT'],
      company: ['conflict', 'DOCUMENT_CONFLICT'],
      prefixed: ['conflict', 'DOCUMENT_CONFLICT'],
    });
  });

  test('a stored person’s document holds only a record whose draft and body agree on the code', () => {
    const item = converted(
      record('person', '20250041', 100, {
        buyer: party('RO1800101400016', { name: 'Ion Exemplu', vatPayer: true }),
      }) as InvoicerInvoice,
    );
    const { body, draft } = item;
    const stored = canonical({
      ...body!,
      customer: { ...body!.customer, taxId: 'RO1800101400016' },
    });
    expect([draft!.buyer.legalId, draft!.buyer.vatId, body!.customer.taxId]).toEqual([
      '1800101400016',
      undefined,
      '1800101400016',
    ]);
    expect(sameRecord(stored, item)).toBe(true);
    // A draft that still carries a VAT identifier, or whose legal identifier is not the body's.
    const buyer = draft!.buyer;
    expect(
      sameRecord(stored, {
        ...item,
        draft: { ...draft!, buyer: { ...buyer, vatId: 'RO1800101400016' } },
      }),
    ).toBe(false);
    expect(
      sameRecord(stored, {
        ...item,
        draft: { ...draft!, buyer: { ...buyer, legalId: '14399840' } },
      }),
    ).toBe(false);
  });

  test('a buyer who gave no code imports, on a date the register covers, as an individual without an identifier', async () => {
    const { s } = await company();
    const unidentified = (id: string, number: string) =>
      inOctober(id, number, 120, party('0000000000000', { name: 'Client fără cod' }));
    const evidenceId = await exportOf(s, [
      unidentified('first', '20260051'),
      unidentified('second', '20260052'),
    ]);
    expect(await imported(s, evidenceId)).toEqual({
      first: ['imported', undefined],
      second: ['imported', undefined],
    });
    const listed = await s.list<{ id: string; number: string; partyId: string }>(
      s.owner,
      'documents.list',
    );
    const partners = await s.list<{
      id: string;
      kind: string;
      country: string;
      taxId: string | null;
      name: string;
    }>(s.owner, 'parties.list');
    const buyers = ['20260051', '20260052'].map((number) => {
      const document = listed.find((item) => item.number === number)!;
      return partners.find((item) => item.id === document.partyId)!;
    });
    // Nothing tells two such buyers apart: each record has its own Romanian partner, with no
    // identifier.
    expect(
      buyers.map(({ kind, country, taxId, name }) => ({ kind, country, taxId, name })),
    ).toEqual([
      { kind: 'ro_individual', country: 'RO', taxId: null, name: 'Client fără cod' },
      { kind: 'ro_individual', country: 'RO', taxId: null, name: 'Client fără cod' },
    ]);
    expect(buyers[0]!.id).not.toBe(buyers[1]!.id);
    // Its details are the address the export gives, which identifies it in the D394, and no
    // identifier: not even the thirteen zeros.
    for (const buyer of buyers)
      expect(
        (await s.invoke<{ details: unknown }>(s.owner, 'parties.get', { partyId: buyer.id }))
          .details,
      ).toEqual({
        name: 'Client fără cod',
        address: {
          lines: ['Str. Exemplu 2'],
          city: 'Cluj-Napoca',
          subdivision: 'RO-CJ',
          country: 'RO',
        },
      });
    const document = await s.invoke<{ body: { customer: { taxId: string; country: string } } }>(
      s.owner,
      'documents.get',
      { id: listed.find((item) => item.number === '20260051')!.id },
    );
    expect(document.body.customer).toMatchObject({ taxId: '0000000000000', country: 'RO' });

    // Importing again adds nothing.
    expect(await imported(s, evidenceId)).toEqual({
      first: ['existing', undefined],
      second: ['existing', undefined],
    });
    expect(await s.list(s.owner, 'parties.list')).toHaveLength(partners.length);

    // The books recognize such a sale as any other.
    const recognized = await s.propose('invoices.recognize', {
      documentId: listed.find((item) => item.number === '20260051')!.id,
      account: '704',
    });
    expect(recognized.issues.filter((issue) => issue.severity === 'block')).toEqual([]);
    await s.post(
      await s.approve(
        recognized,
        s.reviewer,
        recognized.issues.filter((issue) => issue.severity === 'ack').map((issue) => issue.code),
      ),
    );
    expect(await balance(s, '4111')).toEqual({ debit: '145.20', credit: '0.00' });
  });

  test('an export whose only person gave no code is personal, read only by those who may', async () => {
    const { s } = await company();
    // No CNP anywhere: the person is known by name and address.
    const evidenceId = await exportOf(s, [
      inOctober(
        'unidentified',
        '20260101',
        120,
        party('0000000000000', { name: 'Client fără cod' }),
      ),
    ]);
    expect(await imported(s, evidenceId)).toEqual({ unidentified: ['imported', undefined] });
    const buyerId = (
      await s.list<{ number: string; partyId: string }>(s.owner, 'documents.list')
    ).find((item) => item.number === '20260101')!.partyId;
    const agent = await s.engine.agents.authenticate(
      (
        await s.invoke<{ token: string }>(s.reviewer, 'agents.issue', {
          name: 'Asistent',
          scopes: ['evidence.read', 'evidence.list', 'parties.get'],
          expiresAt: s.expiresIn(7),
        })
      ).token,
      s.company.id,
    );

    // The owner reads the file and the buyer's details.
    expect(
      (await s.list<{ id: string; dataClasses: string[] }>(s.owner, 'evidence.list')).find(
        (item) => item.id === evidenceId,
      )?.dataClasses,
    ).toEqual(['evidence', 'personal']);
    const { base64 } = await s.invoke<{ base64: string }>(s.owner, 'evidence.get', {
      id: evidenceId,
    });
    expect(Buffer.from(base64, 'base64').toString()).toContain('Client fără cod');
    expect(
      (await s.invoke<{ details: unknown }>(s.owner, 'parties.get', { partyId: buyerId })).details,
    ).toEqual({
      name: 'Client fără cod',
      address: {
        lines: ['Str. Exemplu 2'],
        city: 'Cluj-Napoca',
        subdivision: 'RO-CJ',
        country: 'RO',
      },
    });

    // A viewer, and an agent whose grant reads no personal data, read neither.
    for (const [reader, operation, input] of [
      [s.viewer, 'evidence.get', { id: evidenceId }],
      [s.viewer, 'evidence.read', { id: evidenceId, mode: 'text' }],
      [agent, 'evidence.read', { id: evidenceId, mode: 'text' }],
    ] as const)
      expect((await s.refused(s.invoke(reader, operation, input)))?.code).toBe('EVIDENCE_CLASS');
    expect(
      (await s.list<{ id: string }>(agent, 'evidence.list')).find((item) => item.id === evidenceId),
    ).toMatchObject({ filename: null, dataClasses: ['evidence', 'personal'], redacted: true });
    for (const reader of [s.viewer, agent])
      expect(await s.invoke(reader, 'parties.get', { partyId: buyerId })).toMatchObject({
        details: null,
        redacted: true,
      });
  });

  test('a company invoice imports in the same batch as a buyer who gave no code', async () => {
    const { s } = await company();
    const evidenceId = await exportOf(s, [
      inOctober('company', '20260061', 1000, party('RO14399840')),
      inOctober(
        'unidentified',
        '20260062',
        150,
        party('RO0000000000000', { name: 'Client fără cod', vatPayer: true }),
      ),
    ]);
    expect(await imported(s, evidenceId)).toEqual({
      company: ['imported', undefined],
      unidentified: ['imported', undefined],
    });
    expect(
      (await s.list<{ number: string; totals: { gross: string } }>(s.owner, 'documents.list'))
        .map((item) => [item.number, item.totals.gross])
        .sort(),
    ).toEqual([
      ['20260061', '1210.00'],
      ['20260062', '181.50'],
    ]);
  });

  test('a thirteen-digit buyer code that is no CNP is refused on its own record', async () => {
    const { s } = await company();
    const invalid = '1234567890123';
    const evidenceId = await exportOf(s, [
      inOctober('company', '20260071', 1000, party('RO14399840')),
      // On a date the register covers, as typed and with RO and the VAT-payer toggle.
      inOctober('typed', '20260072', 100, party(invalid, { name: 'Client Cod' })),
      inOctober('prefixed', '20260073', 100, party(`RO${invalid}`, { vatPayer: true })),
      // Before the register's version, the conversion cannot tell it from the code of a person
      // who gave none.
      record('early', '20250074', 100, { buyer: party(invalid) }) as InvoicerInvoice,
    ]);
    expect(await imported(s, evidenceId)).toEqual({
      company: ['imported', undefined],
      typed: ['invalid', 'BUYER_INVALID_CNP'],
      prefixed: ['invalid', 'BUYER_INVALID_CNP'],
      early: ['invalid', 'INVOICER_B2C_RULE'],
    });
    expect(
      (await s.list<{ number: string }>(s.owner, 'documents.list')).map((item) => item.number),
    ).toEqual(['20260071']);
    expect(
      (await s.list<{ taxId: string | null }>(s.owner, 'parties.list')).filter((item) =>
        item.taxId?.includes(invalid),
      ),
    ).toEqual([]);
  });

  test('a buyer abroad known by thirteen digits that are no CNP imports as any foreign buyer', async () => {
    const { s } = await company();
    const code = '1234567890123';
    const evidenceId = await exportOf(s, [
      inOctober(
        'abroad',
        '20260081',
        100,
        party(code, {
          name: 'Kunde Beispiel GmbH',
          country: 'Germania',
          county: '',
          city: 'Berlin',
        }),
      ),
    ]);
    expect(await imported(s, evidenceId)).toEqual({ abroad: ['imported', undefined] });
    expect(
      (
        await s.list<{ kind: string; country: string; taxId: string | null; name: string }>(
          s.owner,
          'parties.list',
        )
      )
        .filter((item) => item.name === 'Kunde Beispiel GmbH')
        .map(({ kind, country, taxId }) => ({ kind, country, taxId })),
    ).toEqual([{ kind: 'eu_taxable', country: 'DE', taxId: code }]);
  });

  test('after the register’s horizon a buyer who gave no code is refused on its own record', async () => {
    const { s } = await company();
    // `ro.efactura.b2c` is reviewed through 30 June 2027: on 1 July 2027 the thirteen zeros cannot
    // be told from a mistyped CNP.
    const inJuly = (id: string, number: string, buyer: Record<string, unknown>) =>
      record(id, number, 100, {
        buyer,
        metadata: {
          number,
          currency: 'RON',
          issueDate: Date.parse('2027-07-01T09:00:00Z'),
          dueDate: Date.parse('2027-08-01T09:00:00Z'),
        },
      }) as InvoicerInvoice;
    const evidenceId = await exportOf(s, [
      inJuly('company', '20270001', party('RO14399840')),
      inJuly('unidentified', '20270002', party('0000000000000', { name: 'Client fără cod' })),
    ]);
    expect(await imported(s, evidenceId)).toEqual({
      company: ['imported', undefined],
      unidentified: ['invalid', 'INVOICER_B2C_RULE'],
    });
    expect(
      (await s.list<{ number: string }>(s.owner, 'documents.list')).map((item) => item.number),
    ).toEqual(['20270001']);
  });

  test('a record whose identifier cannot be read is refused on its own, and the batch imports', async () => {
    const { s } = await company();
    const company14 = inOctober('company', '20260091', 1000, party('RO14399840'));
    // `{"toString": null}`: an object that no conversion turns into text.
    const unreadable = {
      ...inOctober('unreadable', '20260092', 100, party('RO14399840')),
      id: { toString: null },
    } as unknown as InvoicerInvoice;
    const evidenceId = await exportOf(s, [company14, unreadable]);
    const report = await s.invoke<{
      states: Record<string, number>;
      outcomes: { id: string; number: string; state: string; code?: string }[];
    }>(s.owner, 'invoices.importInvoicer', { evidenceId });
    expect(report.outcomes.map(({ id, number, state, code }) => [id, number, state, code])).toEqual(
      [
        ['', '20260092', 'invalid', 'INVALID_RECORD'],
        ['company', '20260091', 'imported', undefined],
      ],
    );
    expect(
      (await s.list<{ number: string }>(s.owner, 'documents.list')).map((item) => item.number),
    ).toEqual(['20260091']);
  });

  test('a record that throws something which throws when inspected is refused on its own', () => {
    // Only a parser other than JSON's could hand over such a record: a getter throwing a value
    // whose own `code` throws, or one that throws when asked what it is.
    const thrown = [
      {
        get code(): string {
          throw new Error('code');
        },
      },
      new Proxy(
        {},
        {
          getPrototypeOf() {
            throw new Error('prototype');
          },
        },
      ),
    ];
    for (const hostile of thrown)
      expect(
        convert({
          get id(): string {
            throw hostile;
          },
        }),
      ).toEqual({ id: '', number: '', date: '', notes: [], code: 'INVALID_RECORD' });
  });

  test('every export the import reads is personal, whatever became of its records', async () => {
    const { s } = await company();
    const person = record('person', '20260111', 100, {
      buyer: party('1800101400016', { name: 'Ion Exemplu' }),
    }) as InvoicerInvoice;
    const unidentified = inOctober(
      'unidentified',
      '20260112',
      100,
      party('0000000000000', { name: 'Client fără cod' }),
    );
    const first = await exportOf(s, [person, unidentified]);
    expect(await imported(s, first)).toEqual({
      person: ['imported', undefined],
      unidentified: ['imported', undefined],
    });
    // The next export holds the same people, already imported, and one company sale: no new
    // document names a person, yet the file does.
    const next = await exportOf(s, [
      person,
      unidentified,
      inOctober('company', '20260113', 1000, party('RO14399840')),
    ]);
    expect(await imported(s, next)).toEqual({
      person: ['existing', undefined],
      unidentified: ['existing', undefined],
      company: ['imported', undefined],
    });
    const classes = Object.fromEntries(
      (await s.list<{ id: string; dataClasses: string[] }>(s.owner, 'evidence.list')).map(
        (item) => [item.id, item.dataClasses],
      ),
    );
    expect([classes[first], classes[next]]).toEqual([
      ['evidence', 'personal'],
      ['evidence', 'personal'],
    ]);
    expect(
      (await s.refused(s.invoke(s.viewer, 'evidence.read', { id: next, mode: 'text' })))?.code,
    ).toBe('EVIDENCE_CLASS');
  });

  test('a document the older conversion stored with RO and the thirteen zeros is personal', async () => {
    const { s } = await company();
    // A file no import has read, holding the document as the earlier form wrote the buyer.
    const unidentified = inOctober(
      'unidentified',
      '20260121',
      100,
      party('0000000000000', { name: 'Client fără cod' }),
    );
    const evidenceId = await exportOf(s, [unidentified]);
    expect((await storeEarlier(s, unidentified, evidenceId)).taxId).toBe('RO0000000000000');
    expect(
      (await s.list<{ id: string; dataClasses: string[] }>(s.owner, 'evidence.list')).find(
        (item) => item.id === evidenceId,
      )?.dataClasses,
    ).toEqual(['evidence', 'personal']);
  });

  test('a series continuing the imported numbers refuses a number already used', async () => {
    const { s, buyer } = await company();
    const { id: evidenceId } = await s.invoke<{ id: string }>(s.owner, 'evidence.record', {
      filename: 'export.json',
      mediaType: 'application/json',
      base64: Buffer.from(JSON.stringify(exported)).toString('base64'),
    });
    await s.invoke(s.owner, 'invoices.importInvoicer', { evidenceId });
    const series = await s.invoke<{ id: string }>(s.owner, 'sales.series.create', {
      code: '2025',
      prefix: '2025',
      width: 4,
      firstNumber: 1,
      revenueAccount: '704',
    });
    const preview = await s.invoke<Preview>(s.owner, 'sales.preview', {
      seriesId: series.id,
      buyerId: buyer.id,
      issueDate: '2026-03-10',
      lines: [service()],
    });
    expect([preview.number, preview.problems.map((problem) => problem.code)]).toEqual([
      '20250001',
      ['NUMBER_USED'],
    ]);
  });
});

describe('personal data an agent reads', () => {
  /** A synthetic CNP with a valid control digit. */
  const cnpOf = (body: string) => {
    const weights = [2, 7, 9, 1, 4, 6, 3, 5, 8, 2, 7, 9];
    const control =
      weights.reduce((sum, weight, index) => sum + weight * Number(body[index]), 0) % 11;
    return `${body}${control === 10 ? 1 : control}`;
  };
  const reader = async (s: Scenario, scopes: string[]) =>
    s.engine.agents.authenticate(
      (
        await s.invoke<{ token: string }>(s.reviewer, 'agents.issue', {
          name: 'Asistent',
          scopes,
          expiresAt: s.expiresIn(7),
        })
      ).token,
      s.company.id,
    );
  /** Whether what a call returns holds the CNP (a boolean, so that no failure prints it). */
  const holds = async (code: string, read: Promise<unknown>) =>
    JSON.stringify(await read).includes(code);

  // A B2C invoice's XML carries the buyer's CNP (BT-47): it was kept as ordinary evidence, and
  // its document and recognition carried the CNP in clear to any agent.
  test('a B2C buyer’s CNP reaches no agent: the XML is personal, the document and booking mask it', async () => {
    const { s, issue } = await company();
    const code = cnpOf('290050117002');
    const person = await s.invoke<{ id: string }>(s.owner, 'parties.create', {
      kind: 'ro_individual',
      country: 'RO',
      name: 'Maria Ionescu',
    });
    await s.invoke(s.owner, 'parties.recordDetails', {
      partyId: person.id,
      details: {
        name: 'Maria Ionescu',
        address: {
          lines: ['Str. Domnească 7'],
          city: 'Galați',
          subdivision: 'RO-GL',
          country: 'RO',
        },
      },
    });
    await s.invoke(s.owner, 'parties.recordCnp', { partyId: person.id, cnp: code });
    const issued = await issue({
      buyerId: person.id,
      issueDate: '2026-10-28',
      b2c: { identification: 'cnp' },
    });
    const agent = await reader(s, [
      'evidence.read',
      'evidence.list',
      'documents.get',
      'proposals.get',
    ]);
    expect(
      (await s.refused(s.invoke(agent, 'evidence.read', { id: issued.evidenceId, mode: 'meta' })))
        ?.code,
    ).toBe('EVIDENCE_CLASS');
    expect(
      (await s.list<{ id: string }>(agent, 'evidence.list')).find(
        (item) => item.id === issued.evidenceId,
      ),
    ).toMatchObject({ filename: null, dataClasses: ['evidence', 'personal'], redacted: true });
    const document = s.invoke<{ body: { customer: { taxId: string } } }>(agent, 'documents.get', {
      id: issued.documentId,
    });
    expect(await holds(code, document)).toBe(false);
    expect((await document).body.customer.taxId).toBe('*************');
    const recognition = s.invoke(agent, 'proposals.get', { id: issued.recognition.proposalId });
    expect(await holds(code, recognition)).toBe(false);
    // A person who may record a CNP reads it where the engine keeps it; a viewer does not.
    expect(await holds(code, s.invoke(s.owner, 'documents.get', { id: issued.documentId }))).toBe(
      true,
    );
    expect(await holds(code, s.invoke(s.viewer, 'documents.get', { id: issued.documentId }))).toBe(
      false,
    );
    expect(
      (await s.refused(s.invoke(s.viewer, 'evidence.get', { id: issued.evidenceId })))?.code,
    ).toBe('EVIDENCE_CLASS');
  });

  test('a preview shows an individual buyer’s details only to a caller who may read them', async () => {
    const { s, series } = await company();
    // A buyer who gave no code, imported from the invoicer with the address its export gives.
    const place = { address: 'Str. Exemplu 2', city: 'Cluj-Napoca', county: 'Cluj', country: 'RO' };
    const { id: evidenceId } = await s.invoke<{ id: string }>(s.owner, 'evidence.record', {
      filename: 'xfactura-ro-export.json',
      mediaType: 'application/json',
      base64: Buffer.from(
        JSON.stringify([
          {
            id: 'unidentified',
            seller: { name: 'Pilot SRL', vatNumber: 'RO12345678', vatPayer: true, ...place },
            buyer: { name: 'Client fără cod', vatNumber: '0000000000000', ...place },
            metadata: {
              number: '20260131',
              currency: 'RON',
              issueDate: Date.parse('2026-10-10T09:00:00Z'),
              dueDate: Date.parse('2026-11-10T09:00:00Z'),
            },
            products: [{ name: 'Servicii', price: 100, quantity: 1, vatRate: 21 }],
          },
        ]),
      ).toString('base64'),
    });
    await s.invoke(s.owner, 'invoices.importInvoicer', { evidenceId });
    const unidentified = (await s.list<{ id: string; name: string }>(s.owner, 'parties.list')).find(
      (item) => item.name === 'Client fără cod',
    )!;
    // A person with a CNP, whose details are recorded by hand.
    const code = cnpOf('290050117002');
    const person = await s.invoke<{ id: string }>(s.owner, 'parties.create', {
      kind: 'ro_individual',
      country: 'RO',
      name: 'Maria Ionescu',
    });
    await s.invoke(s.owner, 'parties.recordDetails', {
      partyId: person.id,
      details: {
        name: 'Maria Ionescu',
        address: {
          lines: ['Str. Domnească 7'],
          city: 'Galați',
          subdivision: 'RO-GL',
          country: 'RO',
        },
      },
    });
    await s.invoke(s.owner, 'parties.recordCnp', { partyId: person.id, cnp: code });
    const agent = await reader(s, ['sales.preview']);
    // An agent whose grant reads personal data (`stock.warehouses.list` declares it), not pay.
    const personalAgent = await reader(s, ['sales.preview', 'stock.warehouses.list']);
    type Shown = {
      number: string;
      invoice: { buyer: unknown; totals: unknown; lines: unknown };
      problems: { code: string; message: string }[];
      xml: string | null;
      redacted?: true;
    };
    const preview = (actor: typeof s.owner, buyerId: string, identification: 'none' | 'cnp') =>
      s.invoke<Shown>(actor, 'sales.preview', {
        seriesId: series.id,
        buyerId,
        issueDate: '2026-10-20',
        lines: [service()],
        b2c: { identification },
      });
    for (const [buyerId, identification, name, street] of [
      [unidentified.id, 'none', 'Client fără cod', 'Str. Exemplu 2'],
      [person.id, 'cnp', 'Maria Ionescu', 'Str. Domnească 7'],
    ] as const) {
      // The owner, and an agent who may read personal data, see the whole preview and its XML;
      // the CNP opened from its seal is masked for both, written only on the invoice issued.
      const whole = await preview(s.owner, buyerId, identification);
      for (const shown of [whole, await preview(personalAgent, buyerId, identification)]) {
        expect(shown.problems).toEqual([]);
        expect(shown.redacted).toBeUndefined();
        expect(shown.xml).toContain(street);
        expect(JSON.stringify(shown.invoice.buyer)).toContain(street);
        expect(await holds(code, Promise.resolve(shown))).toBe(false);
        if (identification === 'cnp') {
          expect(shown.invoice.buyer).toMatchObject({ legalId: '*************' });
          expect(shown.xml).toContain('*************');
        }
      }
      // A viewer, and an agent whose grant reads no personal data: the buyer as `parties.get`
      // shows it to them, its name and country, and no XML; the lines and totals stay.
      for (const actor of [s.viewer, agent]) {
        const shown = await preview(actor, buyerId, identification);
        expect(shown).toMatchObject({ problems: [], xml: null, redacted: true });
        // The contract advertised to callers names the mark (`previewView`).
        expect(previewView.parse(shown)).toEqual(shown);
        expect(shown.invoice.buyer).toEqual({ name, country: 'RO' });
        expect([shown.invoice.lines, shown.invoice.totals]).toEqual([
          whole.invoice.lines,
          whole.invoice.totals,
        ]);
        expect(JSON.stringify(shown).includes(street)).toBe(false);
        expect(await holds(code, Promise.resolve(shown))).toBe(false);
      }
    }
  });

  test('a preview masks a CNP in the buyer’s details as `parties.get` does, its XML too', async () => {
    const { s, series } = await company();
    const code = cnpOf('290050117002');
    const recorded = async (kind: string, country: string, name: string) => {
      const party = await s.invoke<{ id: string }>(s.owner, 'parties.create', {
        kind,
        country,
        name,
      });
      await s.invoke(s.owner, 'parties.recordDetails', {
        partyId: party.id,
        details: {
          name,
          legalId: code,
          address: {
            lines: ['Str. Domnească 7'],
            city: country === 'RO' ? 'Galați' : 'Chișinău',
            ...(country === 'RO' ? { subdivision: 'RO-GL' } : {}),
            country,
          },
        },
      });
      return party.id;
    };
    const preview = (actor: typeof s.owner, buyerId: string) =>
      s.invoke<{ invoice: { buyer: { legalId?: string } }; xml: string | null }>(
        actor,
        'sales.preview',
        { seriesId: series.id, buyerId, issueDate: '2026-10-20', lines: [service()] },
      );
    // (a) An individual recorded without a code, a CNP written in its details, read by an agent
    // who may read personal data: the details are shown, the CNP masked, as `parties.get` masks it.
    const person = await recorded('ro_individual', 'RO', 'Maria Ionescu');
    const agent = await reader(s, ['sales.preview', 'stock.warehouses.list', 'parties.get']);
    expect((await preview(s.owner, person)).invoice.buyer.legalId).toBe(code);
    const masked = await preview(agent, person);
    expect(masked.invoice.buyer.legalId).toBe('*************');
    expect(JSON.stringify(masked)).toContain('Str. Domnească 7');
    expect(await holds(code, Promise.resolve(masked))).toBe(false);
    expect(await holds(code, s.invoke(agent, 'parties.get', { partyId: person }))).toBe(false);
    // (b) A partner outside the EU, without a code, whose details carry a CNP, read by a viewer:
    // the invoice and its XML hold the mask; the owner's hold the CNP.
    const abroad = await recorded('non_eu', 'MD', 'Ion Popescu');
    const whole = await preview(s.owner, abroad);
    expect(whole.xml).toContain(code);
    const shown = await preview(s.viewer, abroad);
    expect(shown.invoice.buyer.legalId).toBe('*************');
    expect(shown.xml).toContain('*************');
    expect(await holds(code, Promise.resolve(shown))).toBe(false);
    expect(await holds(code, s.invoke(s.viewer, 'parties.get', { partyId: abroad }))).toBe(false);
  });

  // parties.create with the country and code of a partner already recorded threw SQLite's raw
  // constraint error.
  test('a partner already recorded is refused by name; an individual is known by a keyed CNP hash', async () => {
    const { s, buyer } = await company();
    const create = (input: Record<string, unknown>) =>
      s.invoke<{ id: string; taxId: string | null }>(s.owner, 'parties.create', {
        country: 'RO',
        name: 'Partener',
        ...input,
      });
    expect(
      await s.refused(create({ kind: 'ro_legal_entity', taxId: 'RO 14399840' })),
    ).toMatchObject({ code: 'PARTY_EXISTS', details: { partyId: buyer.id } });
    const code = cnpOf('180010112345');
    const person = await create({ kind: 'ro_individual', taxId: code });
    expect(person.taxId).toMatch(/^cnp:k1:[0-9a-f]{64}$/);
    expect(await s.refused(create({ kind: 'ro_individual', taxId: code }))).toMatchObject({
      code: 'PARTY_EXISTS',
      details: { partyId: person.id },
    });
    expect((await s.refused(create({ kind: 'ro_individual', taxId: '1800101123456' })))?.code).toBe(
      'CNP',
    );
    // The employee who is this person is the same party.
    await s.invoke(s.owner, 'profile.record', {
      axis: 'employer',
      value: 'yes',
      effectiveFrom: '2026-01-01',
      evidenceId: (await s.evidence('angajator.pdf')).id,
    });
    const employee = await s.invoke<{ partyId: string }>(s.owner, 'payroll.employees.record', {
      lastName: 'Ionescu',
      firstName: 'Dan',
      cnp: code,
      healthFund: 'RO-GL',
    });
    expect(employee.partyId).toBe(person.id);
    // Agents never see an individual's identifier.
    const agent = await reader(s, ['parties.list', 'parties.get', 'parties.create']);
    expect(
      (await s.list<{ id: string; taxId: string }>(agent, 'parties.list')).find(
        (party) => party.id === person.id,
      )?.taxId,
    ).toBe('*************');
    expect(
      (await s.invoke<{ taxId: string }>(agent, 'parties.get', { partyId: person.id })).taxId,
    ).toBe('*************');
    expect(await holds(code, s.list(agent, 'parties.list'))).toBe(false);
  });
});

// A credit note issued in euro: its VAT in lei (BT-111) computed at its invoice's rate (Codul
// fiscal art. 282 alin. (9), norme pct. 25 alin. (2); `ro.fx.adjustment.vat`), as CIUS-RO asks it
// stated (BT-6 = RON), and as its recognition expects it. Synthetic BNR rates; by hand:
//   XF0001 (10 March, 4.9765): 1,000.00 + 210.00 EUR, VAT 1,045.07 lei (210.00 × 4.9765).
//   XF0002 (20 March, 4.9850): 100.00 + 21.00 EUR, VAT 21.00 × 4.9765 = 104.5065 → 104.51 lei,
//   not 21.00 × 4.9850 = 104.685 → 104.69 at its own date.
//   XF0003 (8 April, 5.0100), after March's revaluation: 200.00 + 42.00 EUR, VAT 42.00 × 4.9765 =
//   209.013 → 209.01 lei.
describe('a credit note issued in a currency', () => {
  const rates = `<?xml version="1.0" encoding="utf-8"?>
<DataSet xmlns="http://www.bnr.ro/xsd"><Header><Publisher>National Bank of Romania</Publisher><PublishingDate>2026-04-08</PublishingDate><MessageType>DR</MessageType></Header>
<Body><Subject>Reference rates</Subject><OrigCurrency>RON</OrigCurrency>
<Cube date="2026-03-09"><Rate currency="EUR">4.9765</Rate></Cube>
<Cube date="2026-03-10"><Rate currency="EUR">4.9765</Rate></Cube>
<Cube date="2026-03-19"><Rate currency="EUR">4.9850</Rate></Cube>
<Cube date="2026-03-20"><Rate currency="EUR">4.9850</Rate></Cube>
<Cube date="2026-03-31"><Rate currency="EUR">4.9900</Rate></Cube>
<Cube date="2026-04-07"><Rate currency="EUR">5.0100</Rate></Cube>
<Cube date="2026-04-08"><Rate currency="EUR">5.0100</Rate></Cube>
</Body></DataSet>`;
  const root = path.join(import.meta.dir, '../../../..');
  const saftKit = path.join(root, '.validators/anaf-saft/duk_SAFT_an_luna/dist');
  const officialD406 = DukIntegrator.available(saftKit) && Bun.which('java') ? test : test.skip;
  // The e-Factura validation of scripts/validators: the UBL 2.1 schema and the EN 16931 rules
  // (and CIUS-RO's, when installed); without them the test is skipped, never passed.
  const efactura =
    existsSync(path.join(root, '.validators/en16931-ubl/xslt/EN16931-UBL-validation.xslt')) &&
    existsSync(path.join(root, '.validators/ubl-2.1/xsd')) &&
    existsSync(path.join(root, '.validators/saxon/Saxon-HE-12.7.jar')) &&
    Bun.which('java') !== null &&
    Bun.which('xmllint') !== null
      ? test
      : test.skip;

  async function euro(validator?: DeclarationValidator) {
    const s = await scenario({
      cui: '18547290',
      ...(validator ? { declarationValidator: validator } : {}),
    });
    open.push(s);
    const fact = async (axis: string, value: string) =>
      s.invoke(s.owner, 'profile.record', {
        axis,
        value,
        effectiveFrom: '2026-01-01',
        evidenceId: (await s.evidence(`${axis}.pdf`)).id,
      });
    await fact('vat.status', 'normal_vat');
    await fact('vat.period', 'monthly');
    const { id: rateFile } = await s.invoke<{ id: string }>(s.owner, 'evidence.record', {
      filename: 'bnr.xml',
      mediaType: 'application/xml',
      base64: Buffer.from(rates).toString('base64'),
    });
    await s.invoke(s.owner, 'fx.importBnr', { evidenceId: rateFile });
    await s.invoke(s.owner, 'sales.seller.record', {
      details: { ...sellerDetails, name: 'Exemplu Servicii SRL', vatId: 'RO18547290' },
    });
    await s.invoke(s.owner, 'treasury.createAccount', {
      kind: 'bank',
      name: 'Cont curent',
      iban: 'RO49AAAA1B31007593840000',
      currency: 'RON',
      ledgerAccount: '5121',
      openedOn: '2026-01-01',
    });
    const buyer = await s.party('Client Test SRL', '14399840');
    await s.invoke(s.owner, 'parties.recordDetails', {
      partyId: buyer.id,
      details: buyerDetails('14399840'),
    });
    const series = await s.invoke<{ id: string }>(s.owner, 'sales.series.create', {
      code: 'XF',
      prefix: 'XF',
      width: 4,
      revenueAccount: '704',
    });
    const fields = (input: Record<string, unknown>) => ({
      seriesId: series.id,
      buyerId: buyer.id,
      currency: 'EUR',
      ...input,
    });
    const preview = (input: Record<string, unknown>) =>
      s.invoke<Preview>(s.owner, 'sales.preview', fields(input));
    /** Issues an invoice or credit note in euro and its recognition, as proposed. */
    const issue = async (input: Record<string, unknown>) => {
      const issued = await s.invoke<Issued>(s.owner, 'sales.issue', fields(input));
      const proposal = await s.invoke<ProposalView>(s.owner, 'proposals.get', {
        id: issued.recognition.proposalId,
      });
      const xml = new TextDecoder().decode(
        (await s.engine.evidence.read(s.owner, issued.evidenceId)).bytes,
      );
      return { issued, proposal, xml };
    };
    const sale = await issue({
      issueDate: '2026-03-10',
      lines: [service('1000')],
      vatAccountingTotal: '1045.07',
    });
    await s.post(await s.approve(sale.proposal));
    const credit = (issueDate: string, price: string, extra: Record<string, unknown> = {}) => ({
      typeCode: '381',
      issueDate,
      precedingDocumentIds: [sale.issued.documentId],
      lines: [service(price)],
      ...extra,
    });
    const prepare = (period: string) =>
      s.invoke<{ state: string; steps: { detail: string | null }[] }>(
        s.owner,
        'declarations.prepare',
        {
          kind: 'D406',
          period,
          options: { contact: { firstName: 'Ana', lastName: 'Popescu', phone: '0236000000' } },
        },
      );
    return { s, sale, credit, issue, preview, prepare };
  }
  const rated = (proposal: ProposalView) =>
    proposal.effect?.lines.map(
      (line) =>
        `${line.side} ${line.account} ${line.amount}${line.currency ? ` [${line.currency.code} ${line.currency.amount} @ ${line.currency.rate}]` : ''}`,
    );

  test('states its VAT in lei at its invoice’s rate, which its recognition books without a difference', async () => {
    const { s, credit, issue, preview } = await euro();
    // Without its VAT in lei, the preview computes it: 21.00 EUR at XF0001's 4.9765.
    const previewed = await preview(credit('2026-03-20', '100'));
    expect(previewed.problems).toEqual([]);
    expect(previewed.xml).toContain('<cbc:TaxAmount currencyID="RON">104.51</cbc:TaxAmount>');
    // At the note's own rate, or any other amount, it is refused with the invoice's.
    const other = await preview(credit('2026-03-20', '100', { vatAccountingTotal: '104.69' }));
    expect(other.problems.map((problem) => problem.code)).toEqual(['VAT_FX']);
    expect((other.problems[0] as { message?: string }).message).toContain('104.51');
    expect((other.problems[0] as { message?: string }).message).toContain('art. 282 alin. (9)');
    // A credit note in lei of an invoice in euro is refused before a number is used.
    expect(
      (await preview(credit('2026-03-20', '100', { currency: 'RON' }))).problems.map(
        (problem) => problem.code,
      ),
    ).toEqual(['CURRENCY']);

    const first = await issue(credit('2026-03-20', '100'));
    for (const part of [
      '<cbc:CreditNoteTypeCode>381</cbc:CreditNoteTypeCode>',
      '<cbc:DocumentCurrencyCode>EUR</cbc:DocumentCurrencyCode>',
      '<cbc:TaxCurrencyCode>RON</cbc:TaxCurrencyCode>',
      '<cbc:TaxAmount currencyID="EUR">21.00</cbc:TaxAmount>',
      '<cbc:TaxAmount currencyID="RON">104.51</cbc:TaxAmount>',
    ])
      expect(first.xml).toContain(part);
    expect(first.proposal.issues.map((issue) => issue.code)).toEqual([]);
    expect(rated(first.proposal)).toEqual([
      'D 4111 -602.16 [EUR -121.00 @ 4.9765]',
      'C 704 -498.50 [EUR -100.00 @ 4.9850]',
      'C 4427 -104.51 [EUR -21.00 @ 4.9765]',
      'C 7651 0.85',
    ]);
    await s.post(await s.approve(first.proposal));
    await s.book('fx.revalue', { date: '2026-03-31' });
    // In April, after the revaluation, still at XF0001's rate: 42.00 × 4.9765 = 209.01.
    const second = await issue(credit('2026-04-08', '200'));
    expect(second.xml).toContain('<cbc:TaxAmount currencyID="RON">209.01</cbc:TaxAmount>');
    expect(second.proposal.issues.map((issue) => issue.code)).toEqual([]);
    expect(rated(second.proposal)).toEqual([
      'D 4111 -1207.58 [EUR -242.00 @ 4.9900]',
      'C 704 -1002.00 [EUR -200.00 @ 5.0100]',
      'C 4427 -209.01 [EUR -42.00 @ 4.9765]',
      'C 7651 3.43',
    ]);
  });

  efactura(
    'its UBL passes the e-Factura validation: the UBL 2.1 schema and the EN 16931 rules',
    async () => {
      const { credit, issue } = await euro();
      const { xml } = await issue(credit('2026-03-20', '100'));
      const directory = await mkdtemp(path.join(tmpdir(), 'xfactura-credit-'));
      try {
        await writeFile(path.join(directory, 'credit.xml'), xml);
        const report = path.join(directory, 'report.json');
        await $`bun ${path.join(root, 'scripts/validators/validate.ts')} --json ${report} ${directory}`
          .nothrow()
          .quiet();
        const { results } = JSON.parse(await readFile(report, 'utf8')) as {
          results: { xsd: string[]; rules: Record<string, { rule: string; flag: string }[]> }[];
        };
        expect(results).toHaveLength(1);
        expect([
          ...results[0]!.xsd,
          ...Object.values(results[0]!.rules)
            .flat()
            .filter((finding) => finding.flag === 'fatal')
            .map((finding) => finding.rule),
        ]).toEqual([]);
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    },
    120_000,
  );

  officialD406(
    "its months' D406 pass ANAF's SAF-T validator",
    async () => {
      const { s, credit, issue, prepare } = await euro(
        new AnafKits({ saft: new DukIntegrator(saftKit, saftKitId) }),
      );
      await s.post(await s.approve((await issue(credit('2026-03-20', '100'))).proposal));
      await s.book('fx.revalue', { date: '2026-03-31' });
      await s.post(await s.approve((await issue(credit('2026-04-08', '200'))).proposal));
      for (const period of ['2026-03', '2026-04']) {
        const prepared = await prepare(period);
        expect([period, prepared.state, prepared.steps.at(-1)?.detail ?? null]).toEqual([
          period,
          'validated_official',
          null,
        ]);
      }
    },
    180_000,
  );
});
