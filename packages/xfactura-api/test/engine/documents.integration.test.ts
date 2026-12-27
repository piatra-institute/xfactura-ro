import { afterAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { strToU8, zipSync } from 'fflate';
import { eq } from 'drizzle-orm';
import { documents as documentRows } from '../../source/engine/db/schema';
import type { Actor } from '../../source/engine/kernel/commands';
import {
  cnpCandidates,
  cnpMask,
  cnpsInCode,
  maskCnps,
  maskCnpText,
  nameWithoutCnps,
} from '../../source/engine/kernel/personal';
import type { ProposalView } from '../../source/engine/kernel/views';
import { isValidCnp } from 'xfactura-core/ro/identifiers';
import type { DocumentView } from '../../source/engine/modules/documents';
import { invoiceXml } from './fixtures/invoice';
import { pdfDocument, show } from './fixtures/pdf';
import { journal, scenario, type Scenario } from './scenario';

// Synthetic parties with valid control digits; amounts and texts are written by hand.
const company = '12345674';
const supplier = '87654329';
const open: Scenario[] = [];
afterAll(async () => {
  await Promise.all(open.map((s) => s.dispose()));
});

type Detail = DocumentView & {
  body: Record<string, unknown>;
  citations: {
    extractor: string | null;
    items: {
      field: string;
      page: number;
      line: number;
      text: string;
      status: string;
      reason: string | null;
    }[];
  } | null;
  members: { id: string; authority: string | null; link: string }[];
  supersedes: string | null;
};

/** A VAT-registered company, an agent with the inbox toolset, and ways to file evidence. */
async function setup() {
  const s = await scenario({ cui: company, clock: () => Date.parse('2026-10-30T10:00:00Z') });
  open.push(s);
  const { id: certificate } = await s.evidence('certificat-tva.pdf');
  await s.invoke(s.owner, 'profile.record', {
    axis: 'vat.status',
    value: 'normal_vat',
    effectiveFrom: '2026-01-01',
    evidenceId: certificate,
  });
  const grant = await s.invoke<{ token: string }>(s.reviewer, 'agents.issue', {
    name: 'Agent contabil',
    scopes: ['toolset:inbox', 'toolset:review'],
    expiresAt: s.expiresIn(1),
  });
  const agent = await s.engine.agents.authenticate(grant.token, s.company.id);
  const file = (
    filename: string,
    mediaType: string,
    bytes: Uint8Array | string,
    actor: Actor = agent,
  ) =>
    s.invoke<{ id: string }>(actor, 'evidence.record', {
      filename,
      mediaType,
      base64: Buffer.from(bytes).toString('base64'),
    });
  const record = (input: Record<string, unknown>, actor: Actor = agent) =>
    s.invoke<Detail>(actor, 'documents.record', input);
  const get = (id: string) => s.invoke<Detail>(s.owner, 'documents.get', { id });
  return { s, agent, file, record, get };
}

/** The printed invoice, one line per show(). */
const invoicePdf = (gross = '1.452,00') =>
  pdfDocument([
    {
      content: [
        show(72, 780, 'FACTURĂ FISCALĂ', 14),
        show(72, 750, 'Seria FCT nr. 0042 din 05.10.2026'),
        show(72, 730, 'Furnizor: Furnizor SRL, CIF: RO87654329'),
        show(72, 710, 'Client: Pilot SRL, CUI: RO12345674'),
        show(72, 680, 'Servicii consultanță octombrie 2026'),
        show(72, 650, 'Total fără TVA: 1.200,00 lei'),
        show(72, 630, 'TVA 21%: 252,00 lei'),
        show(72, 610, `Total de plată: ${gross} lei`),
      ].join('\n'),
    },
  ]);
const invoiceBody = (overrides: Record<string, unknown> = {}) => ({
  number: 'FCT 0042',
  issueDate: '2026-10-05',
  currency: 'RON',
  supplier: { name: 'Furnizor SRL', taxId: `RO${supplier}`, country: 'RO' },
  customer: { name: 'Pilot SRL', taxId: `RO${company}`, country: 'RO' },
  lines: [
    {
      description: 'Servicii consultanță octombrie 2026',
      net: '1200.00',
      vatCategory: 'S',
      vatRate: '21',
    },
  ],
  taxes: [{ base: '1200.00', tax: '252.00', category: 'S', rate: '21' }],
  totals: { net: '1200.00', tax: '252.00', gross: '1452.00' },
  ...overrides,
});
const invoiceCitations = {
  number: { page: 1, line: 2, text: 'FCT nr. 0042' },
  issueDate: { page: 1, line: 2, text: '05.10.2026' },
  'supplier.taxId': { page: 1, line: 3, text: 'CIF: RO87654329' },
  'customer.taxId': { page: 1, line: 4, text: 'RO12345674' },
  'totals.net': { page: 1, line: 6, text: '1.200,00' },
  'totals.tax': { page: 1, line: 7, text: '252,00' },
  'totals.gross': { page: 1, line: 8, text: 'Total de plată: 1.452,00' },
};
const codes = (proposal: ProposalView) =>
  proposal.issues.map((issue) => `${issue.code}/${issue.severity}`);
const statuses = (detail: Detail) =>
  Object.fromEntries((detail.checks ?? []).map((check) => [check.code, check.status]));

/** The same invoice as an archive downloaded from the SPV: an e-Factura document. */
async function fromSpv(s: Scenario, overrides: Record<string, string> = {}) {
  const xml = invoiceXml({
    company,
    counterparty: supplier,
    number: 'FCT0042',
    date: '2026-10-05',
    net: '1200.00',
    tax: '252.00',
    gross: '1452.00',
    ...overrides,
  });
  const archive = zipSync({
    '5100.xml': strToU8(xml),
    'semnatura_5100.xml': strToU8('<Signature xmlns="http://www.w3.org/2000/09/xmldsig#"/>'),
  });
  const { id: evidenceId } = await s.invoke<{ id: string }>(s.owner, 'evidence.record', {
    filename: `${randomUUID()}.zip`,
    mediaType: 'application/zip',
    base64: Buffer.from(archive).toString('base64'),
  });
  const imported = await s.invoke<{ documentId: string; outcome: string }>(
    s.owner,
    'spv.importArchive',
    { evidenceId },
  );
  expect(imported.outcome).toBe('created');
  return imported.documentId;
}

describe('documents read from a PDF', () => {
  test('explicit document references still prevent linking without a document subject', async () => {
    const { s, file, record } = await setup();
    const { id: evidenceId } = await file('referenced.pdf', 'application/pdf', invoicePdf());
    const extracted = await record({
      evidenceId,
      kind: 'invoice.received',
      body: invoiceBody(),
      citations: invoiceCitations,
    });
    const other = await fromSpv(s, { number: 'FCT0043' });
    const proposal = await s.propose('deferrals.defer', {
      documentId: extracted.id,
      partyId: extracted.partyId,
      evidenceId,
      date: '2026-10-05',
      account: '628',
      amount: '100.00',
      from: '2026-10',
      months: 2,
    });
    const link = { documentId: extracted.id, targetId: other };
    expect((await s.refused(s.invoke(s.reviewer, 'documents.link', link)))?.code).toBe(
      'DOCUMENT_BOOKED',
    );
    await s.post(await s.approve(proposal, s.reviewer, ['SOURCE_EXTRACTED']));
    expect((await s.refused(s.invoke(s.reviewer, 'documents.link', link)))?.code).toBe(
      'DOCUMENT_BOOKED',
    );
    expect(
      (
        await s.refused(
          s.invoke(s.owner, 'documents.supersede', {
            documentId: extracted.id,
            body: invoiceBody(),
            citations: invoiceCitations,
          }),
        )
      )?.code,
    ).toBe('DOCUMENT_POSTED');
  });

  test('an opening prevents correction and linking of its extraction until reversed', async () => {
    const { s, file, record } = await setup();
    const { id: evidenceId } = await file('opening-invoice.pdf', 'application/pdf', invoicePdf());
    const extracted = await record({
      evidenceId,
      kind: 'invoice.received',
      body: invoiceBody(),
      citations: invoiceCitations,
    });
    const proposal = await s.propose(
      'ledger.general',
      journal(
        (await s.evidence()).id,
        [
          { account: '5121', side: 'D', amount: '1452.00' },
          { account: '401', side: 'C', amount: '1452.00', newItem: 'supplier' },
        ],
        {
          date: '2026-01-01',
          purpose: 'opening',
          newItems: [{ ref: 'supplier', partyId: extracted.partyId, documentId: extracted.id }],
        },
      ),
    );
    const opening = await s.post(await s.approve(proposal, s.reviewer, ['SOURCE_EXTRACTED']));
    const { id: otherEvidence } = await file(
      'other.xml',
      'application/xml',
      invoiceXml({
        company,
        counterparty: supplier,
        number: 'FCT0043',
        date: '2026-10-05',
        net: '1200.00',
        tax: '252.00',
        gross: '1452.00',
      }),
    );
    const other = await s.invoke<{ id: string }>(s.owner, 'invoices.import', {
      evidenceId: otherEvidence,
    });
    const correction = {
      documentId: extracted.id,
      body: invoiceBody(),
      citations: invoiceCitations,
    };
    const link = { documentId: extracted.id, targetId: other.id };
    expect((await s.refused(s.invoke(s.owner, 'documents.supersede', correction)))?.code).toBe(
      'DOCUMENT_POSTED',
    );
    expect((await s.refused(s.invoke(s.reviewer, 'documents.link', link)))?.code).toBe(
      'DOCUMENT_BOOKED',
    );
    await s.book('ledger.reverse', {
      entryId: opening.entry!.id,
      date: '2026-10-10',
      method: 'red',
      reason: 'Corectarea poziției inițiale',
      evidenceId: (await s.evidence()).id,
    });
    expect(await s.refused(s.invoke(s.reviewer, 'documents.link', link))).toBeUndefined();
    expect(await s.refused(s.invoke(s.owner, 'documents.supersede', correction))).toBeUndefined();
  });

  test('the year-end cut-off recognizes an SPV invoice carried by an opening', async () => {
    const { s } = await setup();
    const id = await fromSpv(s);
    const document = await s.invoke<Detail>(s.owner, 'documents.get', { id });
    const review = () =>
      s.invoke<{ items: { id: string }[] }>(s.owner, 'yearend.review', {
        financialYearId: s.year.id,
      });
    expect((await review()).items.some((item) => item.id === 'cutoff|spv')).toBe(true);
    const opening = await s.book(
      'ledger.general',
      journal(
        (await s.evidence()).id,
        [
          { account: '5121', side: 'D', amount: '1452.00' },
          { account: '401', side: 'C', amount: '1452.00', newItem: 'supplier' },
        ],
        {
          date: '2026-01-01',
          purpose: 'opening',
          newItems: [{ ref: 'supplier', partyId: document.partyId, documentId: id }],
        },
      ),
    );
    expect((await review()).items.some((item) => item.id === 'cutoff|spv')).toBe(false);
    await s.book('ledger.reverse', {
      entryId: opening.entry!.id,
      date: '2026-10-10',
      method: 'red',
      reason: 'Corectarea poziției inițiale',
      evidenceId: (await s.evidence()).id,
    });
    expect((await review()).items.some((item) => item.id === 'cutoff|spv')).toBe(true);
  });

  test('an extracted invoice with verified citations is checked and booked like any invoice', async () => {
    const { s, agent, file, record } = await setup();
    const { id: evidenceId } = await file('factura-0042.pdf', 'application/pdf', invoicePdf());
    const recorded = await record({
      evidenceId,
      kind: 'invoice.received',
      body: invoiceBody(),
      citations: invoiceCitations,
    });
    expect(recorded).toMatchObject({
      kind: 'invoice.received',
      number: 'FCT 0042',
      date: '2026-10-05',
      authority: 'extracted',
      groupId: null,
      supersededBy: null,
      totals: { net: '1200.00', tax: '252.00', gross: '1452.00' },
      schema: 'extracted-invoice-1',
    });
    expect(statuses(recorded)).toEqual({
      COMPANY_PARTY: 'passed',
      TOTALS: 'passed',
      VAT_CATEGORIES: 'passed',
      VAT_RATE: 'passed',
      TAX_IDS: 'passed',
      IBAN: 'skipped',
      DATES: 'passed',
      CITATIONS: 'passed',
    });
    expect(recorded.citations?.items.map((item) => item.status)).toEqual(Array(7).fill('verified'));
    expect(recorded.citations?.extractor).toStartWith('pdf-text.1.');
    // Recording the same reading of the same part again is that document.
    expect(
      (
        await record({
          evidenceId,
          kind: 'invoice.received',
          body: invoiceBody(),
          citations: invoiceCitations,
        })
      ).id,
    ).toBe(recorded.id);

    // The invoice treatment reads it unchanged; a person acknowledges the extraction.
    const proposal = await s.propose(
      'invoices.recognize',
      { documentId: recorded.id, account: '628' },
      agent,
    );
    expect(codes(proposal)).toEqual(['SOURCE_EXTRACTED/ack']);
    expect(proposal.issues[0]?.details).toEqual({
      documentId: recorded.id,
      failed: [],
      unverified: [],
    });
    expect(
      proposal.effect?.lines.map((line) => `${line.side} ${line.account} ${line.amount}`),
    ).toEqual(['D 628 1200.00', 'D 4426 252.00', 'C 401 1452.00']);
    expect((await s.refused(s.approve(proposal)))?.code).toBe('ACKNOWLEDGEMENT_REQUIRED');
    const posted = await s.post(await s.approve(proposal, s.reviewer, ['SOURCE_EXTRACTED']));
    expect(posted.status).toBe('posted');
  });

  test('a citation that does not hold is kept as failed and named in the proposal', async () => {
    const { s, file, record } = await setup();
    const { id: evidenceId } = await file('factura-0042.pdf', 'application/pdf', invoicePdf());
    const recorded = await record({
      evidenceId,
      kind: 'invoice.received',
      body: invoiceBody(),
      citations: {
        ...invoiceCitations,
        // The gross amount cited from the VAT line, and the number from a line not in the file.
        'totals.gross': { page: 1, line: 7, text: '252,00' },
        number: { page: 1, line: 30, text: 'FCT nr. 0042' },
      },
    });
    expect(statuses(recorded).CITATIONS).toBe('failed');
    expect(
      recorded.citations?.items
        .filter((item) => item.status !== 'verified')
        .map((item) => [item.field, item.status, item.reason]),
    ).toEqual([
      ['number', 'failed', 'line'],
      ['totals.gross', 'failed', 'value'],
    ]);
    const proposal = await s.propose('invoices.recognize', {
      documentId: recorded.id,
      account: '628',
    });
    expect(codes(proposal)).toEqual(['SOURCE_EXTRACTED/ack']);
    expect(proposal.issues[0]?.details).toMatchObject({ failed: ['CITATIONS'] });
    expect(proposal.issues[0]?.message).toContain(
      'Verificări nereușite: corespondența câmpurilor cu textul fișierului.',
    );
  });

  test('the same invoice from e-Factura joins its group: booked once, from the better source', async () => {
    const { s, agent, file, record, get } = await setup();
    const { id: evidenceId } = await file('factura-0042.pdf', 'application/pdf', invoicePdf());
    const extracted = await record({
      evidenceId,
      kind: 'invoice.received',
      body: invoiceBody(),
      citations: invoiceCitations,
    });
    const proposal = await s.propose(
      'invoices.recognize',
      { documentId: extracted.id, account: '628' },
      agent,
    );
    expect(codes(proposal)).toEqual(['SOURCE_EXTRACTED/ack']);

    // The e-Factura copy arrives: its identity (supplier, number without spaces, date, type)
    // joins the extraction's group, whose root stays the extraction.
    const efactura = await fromSpv(s);
    expect(await get(efactura)).toMatchObject({
      authority: 'efactura',
      groupId: extracted.id,
      members: [
        { id: extracted.id, authority: 'extracted', link: 'root' },
        { id: efactura, authority: 'efactura', link: 'same_as' },
      ],
    });
    // The pending proposal is stale, and its re-evaluation suggests the better source.
    const rechecked = await s.invoke<ProposalView>(s.owner, 'proposals.get', {
      id: proposal.id,
      recheck: true,
    });
    expect(rechecked.status).toBe('stale');
    expect(rechecked.check?.changed.map((change) => change.kind)).toEqual([
      'documentSource',
      'issues',
    ]);

    // Booking the e-Factura copy beside it is refused: its subject is the group's root.
    const twice = await s.refused(
      s.propose('invoices.recognize', { documentId: efactura, account: '628' }, agent),
    );
    expect(twice).toMatchObject({ code: 'SUBJECT_EXISTS', details: { proposalId: proposal.id } });
    const suggested = await s.revise(
      'invoices.recognize',
      proposal,
      { documentId: extracted.id, account: '628' },
      agent,
    );
    expect(codes(suggested)).toEqual(['SOURCE_EXTRACTED/ack', 'BETTER_SOURCE/ack']);
    expect(suggested.issues[1]?.details).toEqual({
      documentId: extracted.id,
      better: efactura,
      authority: 'efactura',
    });
    // Revised onto the e-Factura document, it needs no acknowledgement.
    const revised = await s.revise(
      'invoices.recognize',
      suggested,
      { documentId: efactura, account: '628' },
      agent,
    );
    expect(codes(revised)).toEqual([]);
    expect(revised.subject).toBe(`document:${extracted.id}`);
    await s.post(await s.approve(revised));
    const again = await s.refused(
      s.propose('invoices.recognize', { documentId: extracted.id, account: '6022' }),
    );
    expect(again?.code).toBe('SUBJECT_EXISTS');
  });

  test('a near copy is linked by a person, not by an agent, and then booked once', async () => {
    const { s, agent, file, record } = await setup();
    const { id: evidenceId } = await file('factura-0042.pdf', 'application/pdf', invoicePdf());
    // The date misread by a day: another identity, so no group of its own accord.
    const misread = await record({
      evidenceId,
      kind: 'invoice.received',
      body: invoiceBody({ issueDate: '2026-10-06' }),
      citations: invoiceCitations,
    });
    const efactura = await fromSpv(s);
    const documents = await s.list<DocumentView>(s.owner, 'documents.list', {});
    expect(documents.map((item) => [item.authority, item.groupId])).toEqual([
      ['efactura', null],
      ['extracted', null],
    ]);
    expect(s.engine.operations.get('documents.link').agent).toBe(false);
    expect(
      (
        await s.refused(
          s.engine.invoke(agent, 'documents.link', randomUUID(), {
            documentId: misread.id,
            targetId: efactura,
          }),
        )
      )?.code,
    ).toBe('AGENT_SCOPE');
    const linked = await s.invoke(s.reviewer, 'documents.link', {
      documentId: misread.id,
      targetId: efactura,
    });
    expect(linked).toEqual({ documentId: misread.id, rootId: efactura, kind: 'same_as_confirmed' });
    await s.book('invoices.recognize', { documentId: efactura, account: '628' });
    expect(
      (await s.refused(s.propose('invoices.recognize', { documentId: misread.id, account: '628' })))
        ?.code,
    ).toBe('SUBJECT_EXISTS');
    // Copies that differ in their partner or amount are not one document.
    const other = await record({
      evidenceId,
      part: 2,
      kind: 'invoice.received',
      body: invoiceBody({
        number: 'FCT 0043',
        totals: { net: '1200.00', tax: '252.00', gross: '1452.00' },
        lines: [{ description: 'x', net: '1000.00', vatCategory: 'S', vatRate: '21' }],
        taxes: [{ base: '1000.00', tax: '210.00', category: 'S', rate: '21' }],
      }),
    });
    expect(statuses(other)).toMatchObject({ TOTALS: 'failed', VAT_CATEGORIES: 'passed' });
    const unrelated = await fromSpv(s, {
      number: 'FCT0050',
      net: '100.00',
      tax: '21.00',
      gross: '121.00',
    });
    expect(
      (
        await s.refused(
          s.invoke(s.reviewer, 'documents.link', { documentId: other.id, targetId: unrelated }),
        )
      )?.code,
    ).toBe('DOCUMENT_MATCH');
  });
});

describe('receipts and corrections', () => {
  test('a photographed receipt is recorded with unverified citations and grouped by register', async () => {
    const { s, file, record } = await setup();
    const png = new Uint8Array([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 4,
      0, 0, 0, 3, 0,
    ]);
    const { id: evidenceId } = await file('bon.png', 'image/png', png);
    const receipt = {
      seller: { name: 'Papetăria SRL', taxId: `RO${supplier}`, country: 'RO' },
      buyerTaxId: company,
      number: '0042',
      register: '4400012345',
      issueDate: '2026-10-12',
      time: '14:22',
      currency: 'RON',
      lines: [
        { description: 'Hârtie A4', gross: '24.20', vatRate: '21' },
        { description: 'Agendă', gross: '11.10', vatRate: '11' },
      ],
      taxes: [
        { rate: '21', gross: '24.20', tax: '4.20' },
        { rate: '11', gross: '11.10', tax: '1.10' },
      ],
      totals: { gross: '35.30', tax: '5.30' },
      payment: 'card',
    };
    const recorded = await record({
      evidenceId,
      kind: 'receipt.received',
      body: receipt,
      citations: { 'totals.gross': { page: 1, line: 9, text: 'TOTAL 35,30' } },
    });
    expect(recorded).toMatchObject({
      kind: 'receipt.received',
      number: '0042',
      authority: 'extracted',
      totals: { net: '30.00', tax: '5.30', gross: '35.30' },
      schema: 'extracted-receipt-1',
    });
    expect(statuses(recorded)).toEqual({
      COMPANY_PARTY: 'passed',
      TOTALS: 'passed',
      VAT_CATEGORIES: 'passed',
      VAT_RATE: 'passed',
      TAX_IDS: 'passed',
      DATES: 'passed',
      CITATIONS: 'unverified',
    });
    expect(recorded.citations?.items).toEqual([
      {
        field: 'totals.gross',
        page: 1,
        line: 9,
        text: 'TOTAL 35,30',
        status: 'unverified',
        reason: 'no_text_layer',
      },
    ]);
    // A second photo of the same receipt is a copy in its group.
    const { id: second } = await file('bon-2.png', 'image/png', new Uint8Array([...png, 0]));
    const copy = await record({ evidenceId: second, kind: 'receipt.received', body: receipt });
    expect(copy.groupId).toBe(recorded.id);
    expect(
      (await s.list<DocumentView>(s.owner, 'documents.list', { kinds: ['receipt.received'] })).map(
        (item) => item.id,
      ),
    ).toEqual([recorded.id, copy.id].sort());
    // A receipt carrying another buyer's CUI is not the company's.
    expect(
      (
        await s.refused(
          record({
            evidenceId,
            part: 2,
            kind: 'receipt.received',
            body: { ...receipt, buyerTaxId: '11111110' },
          }),
        )
      )?.code,
    ).toBe('COUNTERPARTY');
  });

  test('an extraction is superseded before posting, and only reversed after', async () => {
    const { s, agent, file, record, get } = await setup();
    const { id: evidenceId } = await file('factura-0042.pdf', 'application/pdf', invoicePdf());
    // The gross amount misread: the totals do not add up, and the treatment is blocked.
    const wrong = await record({
      evidenceId,
      kind: 'invoice.received',
      body: invoiceBody({ totals: { net: '1200.00', tax: '252.00', gross: '1425.00' } }),
      citations: invoiceCitations,
    });
    expect(statuses(wrong)).toMatchObject({ TOTALS: 'failed', CITATIONS: 'failed' });
    const blocked = await s.propose(
      'invoices.recognize',
      { documentId: wrong.id, account: '628' },
      agent,
    );
    expect(codes(blocked)).toEqual(['SOURCE_INCONSISTENT/block', 'SOURCE_EXTRACTED/ack']);
    expect(blocked.status).toBe('blocked');
    // Recording the part again with other content is a conflict: it is corrected instead.
    expect(
      (await s.refused(record({ evidenceId, kind: 'invoice.received', body: invoiceBody() })))
        ?.code,
    ).toBe('DOCUMENT_CONFLICT');
    const corrected = await s.invoke<Detail>(agent, 'documents.supersede', {
      documentId: wrong.id,
      body: invoiceBody(),
      citations: invoiceCitations,
    });
    expect(corrected).toMatchObject({ supersedes: wrong.id, authority: 'extracted' });
    expect(statuses(corrected)).toMatchObject({ TOTALS: 'passed', CITATIONS: 'passed' });
    // Both share the identity: the correction joins the original's group.
    expect(corrected.groupId).toBe(wrong.id);
    expect((await get(wrong.id)).supersededBy).toBe(corrected.id);
    const stale = await s.invoke<ProposalView>(s.owner, 'proposals.get', {
      id: blocked.id,
      recheck: true,
    });
    expect(stale.status).toBe('stale');
    const revised = await s.revise(
      'invoices.recognize',
      blocked,
      { documentId: corrected.id, account: '628' },
      agent,
    );
    expect(codes(revised)).toEqual(['SOURCE_EXTRACTED/ack']);
    // The superseded original can no longer be read by a treatment.
    expect(
      codes(
        await s.revise(
          'invoices.recognize',
          revised,
          { documentId: wrong.id, account: '628' },
          agent,
        ),
      ),
    ).toContain('DOCUMENT_SUPERSEDED/block');
    expect(
      (
        await s.refused(
          s.invoke(agent, 'documents.supersede', { documentId: wrong.id, body: invoiceBody() }),
        )
      )?.code,
    ).toBe('DOCUMENT_SUPERSEDED');
    const latest = await s.revise(
      'invoices.recognize',
      await s.invoke<ProposalView>(s.owner, 'proposals.get', { id: blocked.id }),
      { documentId: corrected.id, account: '628' },
      agent,
    );
    await s.post(await s.approve(latest, s.reviewer, ['SOURCE_EXTRACTED']));
    // After posting, a correction is a reversal and a new proposal.
    expect(
      await s.refused(
        s.invoke(agent, 'documents.supersede', { documentId: corrected.id, body: invoiceBody() }),
      ),
    ).toMatchObject({ code: 'DOCUMENT_POSTED' });
    const efactura = await fromSpv(s);
    expect(
      (
        await s.refused(
          s.invoke(agent, 'documents.supersede', { documentId: efactura, body: invoiceBody() }),
        )
      )?.code,
    ).toBe('DOCUMENT_AUTHORITY');
  });
});

describe('a counterparty known by CNP', () => {
  // A sale to a person who gave a valid CNP, recorded from a PDF, had no partner, so
  // invoices.recognize refused it (PARTY). The person is now the partner known by the keyed hash
  // of the CNP, the one invoices.import, the invoicer's export and parties.create name. The
  // repository's synthetic CNP and others with valid control digits; no assertion prints one.
  const person = '1800101400016';
  /** A synthetic CNP with a valid control digit. */
  const cnp = (body: string) => {
    const weights = [2, 7, 9, 1, 4, 6, 3, 5, 8, 2, 7, 9];
    const control =
      weights.reduce((sum, weight, index) => sum + weight * Number(body[index]), 0) % 11;
    return `${body}${control === 10 ? 1 : control}`;
  };
  /** Whether what a call returns holds a text (a boolean, so that no failure prints it). */
  const holds = async (text: string, read: Promise<unknown>) =>
    JSON.stringify(await read).includes(text);
  /** A CNP in groups of 4, 4 and 5 digits, as an invoice may print it. */
  const grouped = (code: string, separator: string) =>
    [code.slice(0, 4), code.slice(4, 8), code.slice(8)].join(separator);
  /** The places, among these CNPs, of those that what a call returns shows, together or with
   * spaces, line breaks, dots or hyphens between its digits (places, so that no failure prints a
   * CNP). */
  const shows = async (codes: string[], read: Promise<unknown>) => {
    const text = JSON.stringify(await read);
    return codes.flatMap((code, place) =>
      new RegExp([...code].join(String.raw`(?:\s|\\[nrtf]|\\u000b|[.-])*`)).test(text)
        ? [place]
        : [],
    );
  };
  const individuals = async (s: Scenario) =>
    (
      await s.list<{
        id: string;
        kind: string;
        country: string;
        taxId: string | null;
        name: string;
      }>(s.owner, 'parties.list')
    ).filter((item) => item.kind === 'ro_individual');
  const lines = (proposal: ProposalView) =>
    proposal.effect?.lines.map((line) => `${line.side} ${line.account} ${line.amount}`);

  /** Amounts written by hand: as the body states them, and as the invoice prints them. */
  type Amounts = { net: string; tax: string; gross: string; printed: [string, string, string] };
  /** A sale of 1,000.00 lei at 21%. */
  const repairs: Amounts = {
    net: '1000.00',
    tax: '210.00',
    gross: '1210.00',
    printed: ['1.000,00', '210,00', '1.210,00'],
  };
  /** A person's sale to the company, without VAT, as read and as corrected. */
  const furniture: Amounts = {
    net: '500.00',
    tax: '0.00',
    gross: '500.00',
    printed: ['500,00', '0,00', '500,00'],
  };
  const furnitureCorrected: Amounts = {
    net: '900.00',
    tax: '0.00',
    gross: '900.00',
    printed: ['900,00', '0,00', '900,00'],
  };

  /** The company's printed invoice to a person (Ion Exemplu, at 21%), or a person's to the company
   * (Maria Exemplu, without VAT), and what was read from it: the person's code, and name unless
   * another, as printed; the company's own name, Pilot SRL unless another. */
  const printed = (
    direction: 'sale' | 'purchase',
    code: string,
    number: string,
    options: { amounts?: Amounts; name?: string; own?: string } = {},
  ) => {
    const sale = direction === 'sale';
    const amounts = options.amounts ?? (sale ? repairs : furniture);
    const own = { name: options.own ?? 'Pilot SRL', taxId: `RO${company}`, country: 'RO' };
    const other = {
      name: options.name ?? (sale ? 'Ion Exemplu' : 'Maria Exemplu'),
      taxId: code,
      country: 'RO',
    };
    const description = sale ? 'Reparații electrocasnice' : 'Mobilier second-hand';
    const [net, tax, gross] = amounts.printed;
    const pdf = pdfDocument([
      {
        content: [
          show(72, 780, 'FACTURĂ', 14),
          show(72, 750, `Seria EX nr. ${number} din 05.10.2026`),
          show(
            72,
            730,
            `Furnizor: ${sale ? 'Pilot SRL, CUI: RO12345674' : `${other.name}, CNP ${code}`}`,
          ),
          show(
            72,
            710,
            `Client: ${sale ? `${other.name}, CNP ${code}` : 'Pilot SRL, CUI: RO12345674'}`,
          ),
          show(72, 680, description),
          show(72, 650, `Total fără TVA: ${net} lei`),
          show(72, 630, `TVA: ${tax} lei`),
          show(72, 610, `Total de plată: ${gross} lei`),
        ].join('\n'),
      },
    ]);
    const category = sale ? 'S' : 'O';
    const rate = sale ? '21' : '0';
    return {
      pdf,
      kind: sale ? 'invoice.issued' : 'invoice.received',
      body: {
        number: `EX ${number}`,
        issueDate: '2026-10-05',
        currency: 'RON',
        supplier: sale ? own : other,
        customer: sale ? other : own,
        lines: [{ description, net: amounts.net, vatCategory: category, vatRate: rate }],
        taxes: [{ base: amounts.net, tax: amounts.tax, category, rate }],
        totals: { net: amounts.net, tax: amounts.tax, gross: amounts.gross },
      },
      citations: {
        number: { page: 1, line: 2, text: `EX nr. ${number}` },
        issueDate: { page: 1, line: 2, text: '05.10.2026' },
        'supplier.taxId': { page: 1, line: 3, text: sale ? 'RO12345674' : code },
        'customer.taxId': { page: 1, line: 4, text: sale ? code : 'RO12345674' },
        'totals.net': { page: 1, line: 6, text: net },
        'totals.tax': { page: 1, line: 7, text: tax },
        'totals.gross': { page: 1, line: 8, text: gross },
      },
    };
  };
  /** Records what was read from the printed invoice, as the actor (the owner unless another) did:
   * its file and document. */
  async function read(
    s: Scenario,
    direction: 'sale' | 'purchase',
    code: string,
    number: string,
    options: { actor?: Actor; name?: string; own?: string } = {},
  ) {
    const actor = options.actor ?? s.owner;
    const invoice = printed(direction, code, number, options);
    const { id: evidenceId } = await s.invoke<{ id: string }>(actor, 'evidence.record', {
      filename: `EX-${number}.pdf`,
      mediaType: 'application/pdf',
      base64: Buffer.from(invoice.pdf).toString('base64'),
    });
    return s.invoke<Detail>(actor, 'documents.record', {
      evidenceId,
      kind: invoice.kind,
      body: invoice.body,
      citations: invoice.citations,
    });
  }
  const place = { address: 'Str. Morii 2', city: 'Brașov', county: 'Brașov', country: 'România' };
  /** A record of the invoicer's export: one sale, 100 lei and 21% VAT on 10 October 2026, to a
   * person named and known by this code. */
  const invoicerSale = (id: string, number: string, name: string, code: string) => ({
    id,
    seller: { name: 'Pilot SRL', vatNumber: `RO${company}`, vatPayer: true, ...place },
    buyer: { name, vatNumber: code, vatPayer: false, ...place },
    metadata: {
      number,
      currency: 'RON',
      issueDate: Date.parse('2026-10-10T09:00:00Z'),
      dueDate: Date.parse('2026-11-10T09:00:00Z'),
    },
    products: [{ name: 'Servicii', price: 100, quantity: 1, vatRate: 21 }],
  });
  /** Imports an export of these records: each record's outcome, by its id. */
  async function importInvoicer(s: Scenario, records: ReturnType<typeof invoicerSale>[]) {
    const { id: evidenceId } = await s.invoke<{ id: string }>(s.owner, 'evidence.record', {
      filename: `xfactura-ro-export-${records.map((item) => item.id).join('-')}.json`,
      mediaType: 'application/json',
      base64: Buffer.from(JSON.stringify(records)).toString('base64'),
    });
    const report = await s.invoke<{
      outcomes: { id: string; state: string; code?: string; documentId?: string }[];
    }>(s.owner, 'invoices.importInvoicer', { evidenceId });
    return new Map(report.outcomes.map((item) => [item.id, item]));
  }
  /** Imports one sale of the invoicer's to a person: the document it became. */
  async function exported(s: Scenario, number: string, name: string, code: string) {
    const outcome = (await importInvoicer(s, [invoicerSale(number, number, name, code)])).get(
      number,
    )!;
    expect(outcome.state).toBe('imported');
    return s.invoke<Detail>(s.owner, 'documents.get', { id: outcome.documentId });
  }
  /** Records an e-Factura sale's XML to a counterparty known by this code (`Companie <code>`, as
   * the fixture names it) and imports it: the document. */
  async function efactura(s: Scenario, number: string, counterparty: string, amounts = repairs) {
    const { id: evidenceId } = await s.invoke<{ id: string }>(s.owner, 'evidence.record', {
      filename: `${number}.xml`,
      mediaType: 'application/xml',
      base64: Buffer.from(
        invoiceXml({
          company,
          direction: 'sale',
          counterparty,
          number,
          date: '2026-10-05',
          net: amounts.net,
          tax: amounts.tax,
          gross: amounts.gross,
        }),
      ).toString('base64'),
    });
    return s.invoke<DocumentView>(s.owner, 'invoices.import', { evidenceId });
  }
  /** Proposes a document's recognition, and approves and posts it with its acknowledgements. */
  async function recognize(s: Scenario, documentId: string, account: string) {
    const proposal = await s.propose('invoices.recognize', { documentId, account });
    const acknowledged = proposal.issues
      .filter((issue) => issue.severity === 'ack')
      .map((issue) => issue.code);
    return { proposal, posted: await s.post(await s.approve(proposal, s.reviewer, acknowledged)) };
  }
  type Return = { state: string; xmlHash: string; steps: { detail: string | null }[] };
  /** Prepares the D394 of October 2026, with the invoices issued outside the engine's series. */
  async function d394Of(
    s: Scenario,
    issued: { series: string; first: string; last: string }[],
    extra: Record<string, unknown> = {},
  ) {
    await s.invoke(s.owner, 'sales.seller.record', {
      details: {
        name: 'Pilot SRL',
        vatId: `RO${company}`,
        address: { lines: ['Str. Lungă 10'], city: 'Galați', subdivision: 'RO-GL', country: 'RO' },
      },
    });
    return s.invoke<Return>(s.owner, 'declarations.prepare', {
      kind: 'D394',
      period: '2026-10',
      options: {
        caen: '6201',
        phone: '0236123456',
        representative: { name: 'Popescu Ana', role: 'Administrator', address: 'Galați' },
        preparer: {
          kind: 'company',
          cui: '14399840',
          name: 'Contabil Exemplu SRL',
          capacity: 'Împuternicit',
        },
        consultation: true,
        affiliates: false,
        outsideSeries: {
          allocated: issued.map(({ series }) => ({ series, first: '0001' })),
          issued,
          invoices: issued.length,
        },
        ...extra,
      },
    });
  }
  /** A return's operations with their partners as its XML lists them: type, partner type, code. */
  const partnersOf = async (s: Scenario, prepared: Return) =>
    [
      ...(await s.objects.get(s.company.id, prepared.xmlHash)).toString().matchAll(/<op1 [^>]*>/g),
    ].map(([element]) =>
      ['tip', 'tip_partener', 'cuiP'].map(
        (name) => new RegExp(`\\b${name}="([^"]*)"`).exec(element)?.[1],
      ),
    );
  /** An agent of the reviewer's whose reads cover no personal data. */
  const reader = async (
    s: Scenario,
    scopes = [
      'documents.get',
      'documents.list',
      'parties.get',
      'parties.list',
      'proposals.get',
      'proposals.list',
    ],
  ) =>
    s.engine.agents.authenticate(
      (
        await s.invoke<{ token: string }>(s.reviewer, 'agents.issue', {
          name: 'Asistent',
          scopes,
          expiresAt: s.expiresIn(1),
        })
      ).token,
      s.company.id,
    );

  test('a sale to a person with a valid CNP has its partner, is booked, and is declared as an imported one', async () => {
    const { s } = await setup();
    const sale = await read(s, 'sale', person, '0007');
    // One partner, the individual, known by the keyed hash of the CNP.
    const [partner, ...others] = await individuals(s);
    expect(others).toEqual([]);
    expect(partner).toMatchObject({ id: sale.partyId, country: 'RO', name: 'Ion Exemplu' });
    expect(partner!.taxId).toMatch(/^cnp:k1:[0-9a-f]{64}$/);
    // The same reading again is the same document, with the same partner.
    expect((await read(s, 'sale', person, '0007')).partyId).toBe(partner!.id);

    const { proposal, posted } = await recognize(s, sale.id, '704');
    expect(codes(proposal)).toEqual(['SOURCE_EXTRACTED/ack']);
    expect(lines(proposal)).toEqual(['D 4111 1210.00', 'C 704 1000.00', 'C 4427 210.00']);
    expect(posted.status).toBe('posted');
    expect(
      (await s.trialBalance()).rows
        .filter((row) => ['4111', '704', '4427'].includes(row.account))
        .map((row) => [row.account, row.closing]),
    ).toEqual([
      ['4111', { debit: '1210.00', credit: '0.00' }],
      ['4427', { debit: '0.00', credit: '210.00' }],
      ['704', { debit: '0.00', credit: '1000.00' }],
    ]);
    expect(await individuals(s)).toHaveLength(1);

    // The D394 and the D406 take it as a sale imported from the invoicer to a person with a CNP:
    // a partner not registered for VAT, by name, and an individual the SAF-T identifies by the CNP
    // recorded with parties.recordCnp.
    const imported = await exported(s, 'FV0008', 'Maria Exemplu', cnp('290050117002'));
    await recognize(s, imported.id, '704');
    const d394 = await d394Of(s, [
      { series: 'EX', first: '0007', last: '0007' },
      { series: 'FV', first: '0008', last: '0008' },
    ]);
    expect(d394.state).toBe('prepared');
    expect(JSON.parse(d394.steps[0]!.detail!).operations).toEqual([
      { type: 'L', rate: '21', partner: 'Ion Exemplu', invoices: 1, base: 1000, vat: 210 },
      { type: 'L', rate: '21', partner: 'Maria Exemplu', invoices: 1, base: 100, vat: 21 },
    ]);
    await s.invoke(s.owner, 'profile.record', {
      axis: 'vat.period',
      value: 'monthly',
      effectiveFrom: '2026-01-01',
      evidenceId: (await s.evidence('perioada-tva.pdf')).id,
    });
    const d406 = await s.refused(
      s.invoke(s.owner, 'declarations.prepare', {
        kind: 'D406',
        period: '2026-10',
        options: { contact: { firstName: 'Ana', lastName: 'Popescu', phone: '0236000000' } },
      }),
    );
    const problems = (d406?.details as { problems: { code: string; message: string }[] }).problems;
    for (const name of ['Ion Exemplu', 'Maria Exemplu'])
      expect(
        problems.filter((item) => item.code === 'D406_PARTY_CODE' && item.message.includes(name)),
      ).toHaveLength(1);
  });

  test('a person recorded with parties.create, the CNP given as its code, is the partner a document and the invoicer’s export name', async () => {
    const { s } = await setup();
    const known = await s.invoke<{ id: string }>(s.owner, 'parties.create', {
      kind: 'ro_individual',
      country: 'RO',
      taxId: person,
      name: 'Ion Exemplu',
    });
    await s.invoke(s.owner, 'parties.recordCnp', { partyId: known.id, cnp: person });
    const sale = await read(s, 'sale', person, '0007');
    expect(sale.partyId).toBe(known.id);
    const imported = await exported(s, 'FV0008', 'Ion Exemplu', person);
    expect(imported.partyId).toBe(known.id);
    expect((await individuals(s)).map((item) => item.id)).toEqual([known.id]);
  });

  test('a purchase from a person with a valid CNP names the supplier the same way, read by an agent, corrected or imported', async () => {
    const { s, agent: narrow } = await setup();
    const code = cnp('290050117002');
    // An agent that may not read personal data may not say whom a CNP belongs to.
    expect((await s.refused(read(s, 'purchase', code, '0003', { actor: narrow })))?.code).toBe(
      'PERSONAL_DATA',
    );
    expect(await individuals(s)).toEqual([]);
    const agent = await reader(s, ['toolset:inbox', 'questions.list']);
    const bought = await read(s, 'purchase', code, '0003', { actor: agent });
    const [supplier, ...others] = await individuals(s);
    expect(others).toEqual([]);
    expect(supplier).toMatchObject({ id: bought.partyId, country: 'RO', name: 'Maria Exemplu' });
    expect(supplier!.taxId).toMatch(/^cnp:k1:[0-9a-f]{64}$/);
    // A correction of the extraction (the file is personal now: a person corrects it) names the
    // same partner, and so does the person's e-Factura invoice imported from its XML.
    const correction = printed('purchase', code, '0003', { amounts: furnitureCorrected });
    const corrected = await s.invoke<Detail>(s.owner, 'documents.supersede', {
      documentId: bought.id,
      body: correction.body,
      citations: {},
    });
    expect(corrected).toMatchObject({ supersedes: bought.id, partyId: supplier!.id });
    const { id: evidenceId } = await s.invoke<{ id: string }>(s.owner, 'evidence.record', {
      filename: 'EX-0004.xml',
      mediaType: 'application/xml',
      base64: Buffer.from(
        invoiceXml({
          company,
          counterparty: code,
          number: 'EX 0004',
          date: '2026-10-06',
          category: 'O',
          net: '300.00',
          tax: '0.00',
          gross: '300.00',
        }),
      ).toString('base64'),
    });
    expect((await s.invoke<DocumentView>(s.owner, 'invoices.import', { evidenceId })).partyId).toBe(
      supplier!.id,
    );
    expect(await individuals(s)).toHaveLength(1);

    const { proposal, posted } = await recognize(s, corrected.id, '628');
    expect(proposal.issues.filter((issue) => issue.severity === 'block')).toEqual([]);
    expect(lines(proposal)).toEqual(['D 628 900.00', 'C 401 900.00']);
    expect(posted.status).toBe('posted');
  });

  test('a viewer and an agent without personal data see the person as they see an imported individual', async () => {
    const { s } = await setup();
    const second = cnp('290050117002');
    const sale = await read(s, 'sale', person, '0007');
    const imported = await exported(s, 'FV0008', 'Maria Exemplu', second);
    const agent = await reader(s);
    for (const [document, code] of [
      [sale, person],
      [imported, second],
    ] as const) {
      const { proposal } = await recognize(s, document.id, '704');
      const partyId = document.partyId!;
      for (const actor of [s.viewer, agent]) {
        const shown = await s.invoke<Detail>(actor, 'documents.get', { id: document.id });
        expect((shown.body.customer as { taxId: string }).taxId).toBe('*************');
        for (const [operation, input] of [
          ['documents.get', { id: document.id }],
          ['documents.list', {}],
          ['parties.get', { partyId }],
          ['parties.list', {}],
          ['proposals.get', { id: proposal.id }],
          ['proposals.list', {}],
        ] as const)
          expect(await holds(code, s.invoke(actor, operation, input))).toBe(false);
        const party = await s.invoke<{ kind: string; taxId: string; details: unknown }>(
          actor,
          'parties.get',
          { partyId },
        );
        expect(party).toMatchObject({ kind: 'ro_individual', details: null });
        // Agents see the identifier masked; a viewer the keyed hash, never the CNP.
        if (actor === agent) expect(party.taxId).toBe('*************');
        else expect(party.taxId).toMatch(/^cnp:k1:[0-9a-f]{64}$/);
      }
      // The owner reads the CNP in the document and the proposal, and the keyed hash as the
      // partner's identifier.
      expect(await holds(code, s.invoke(s.owner, 'documents.get', { id: document.id }))).toBe(true);
      expect(await holds(code, s.invoke(s.owner, 'proposals.get', { id: proposal.id }))).toBe(true);
      const party = await s.invoke<{ taxId: string; details: unknown }>(s.owner, 'parties.get', {
        partyId,
      });
      expect(party.taxId).toMatch(/^cnp:k1:[0-9a-f]{64}$/);
      expect(party.details).toBeNull();
    }
  });

  test('thirteen digits that are no CNP, and the thirteen zeros, are refused as before', async () => {
    const { s } = await setup();
    const before = await s.list(s.owner, 'parties.list');
    // A control digit that fails (as typed, and with RO), and the code of a person who gave none:
    // the database refuses a Romanian partner known by thirteen digits, so nothing is recorded.
    let number = 0;
    for (const code of ['1234567890123', 'RO1234567890123', '0000000000000'])
      for (const direction of ['sale', 'purchase'] as const)
        expect(
          await s.refused(read(s, direction, code, String(++number).padStart(4, '0'))),
        ).toMatchObject({ code: 'ACCOUNTING_INVARIANT', details: { invariant: 'party_cnp' } });
    expect(await s.list(s.owner, 'documents.list')).toEqual([]);
    expect(await s.list(s.owner, 'parties.list')).toEqual(before);
  });

  // A partner's name is kept as read and append-only: a CNP printed beside a person's name or a
  // sole trader's firm, together or in groups, reached every read naming the partner.
  test('a CNP printed in a partner’s name, together or in groups, stays out of its name and reaches no one who may not read it', async () => {
    const { s } = await setup();
    const second = cnp('290050117002');
    const third = cnp('190030512345');
    const trader = cnp('280111804567');
    const fourth = cnp('170061512345');
    // In groups with spaces; in parentheses, labelled, with hyphens; with dots beside a sole
    // trader's firm, a company partner; together in the XML's `Companie <code>`; in groups with
    // two spaces, as a PDF's text layer may give them.
    const named = [
      await read(s, 'sale', person, '0007', { name: `Ion Exemplu, CNP ${grouped(person, ' ')}` }),
      await read(s, 'sale', third, '0008', { name: `Ana Exemplu (CNP: ${grouped(third, '-')})` }),
      await read(s, 'sale', '14399840', '0009', {
        name: `Exemplu Ion PFA, CNP ${grouped(trader, '.')}`,
      }),
      await efactura(s, 'EX0010', second),
      await read(s, 'sale', fourth, '0012', { name: `Radu Exemplu, CNP ${grouped(fourth, '  ')}` }),
    ];
    const entries: string[] = [];
    for (const document of named)
      entries.push((await recognize(s, document.id, '704')).posted.entry!.id);
    // The owner sees each partner by its name without the CNP, and the document as it was read.
    const names = new Map(
      (await s.list<{ id: string; name: string }>(s.owner, 'parties.list')).map((item) => [
        item.id,
        item.name,
      ]),
    );
    expect(named.map((document) => names.get(document.partyId!))).toEqual([
      'Ion Exemplu',
      'Ana Exemplu',
      'Exemplu Ion PFA',
      'Companie',
      'Radu Exemplu',
    ]);
    expect(await shows([person], s.invoke(s.owner, 'documents.get', { id: named[0]!.id }))).toEqual(
      [0],
    );
    const agent = await reader(s, [
      'documents.get',
      'documents.list',
      'parties.get',
      'parties.list',
      'ledger.entry',
      'evidence.read',
    ]);
    for (const actor of [s.viewer, agent])
      for (const [operation, input] of [
        ['parties.list', {}],
        ['documents.list', {}],
        ...named.flatMap(
          (document) =>
            [
              ['parties.get', { partyId: document.partyId }],
              ['documents.get', { id: document.id }],
            ] as const,
        ),
        ...entries.map((entryId) => ['ledger.entry', { entryId }] as const),
      ] as const)
        expect(
          await shows([person, third, trader, second, fourth], s.invoke(actor, operation, input)),
        ).toEqual([]);
    // The sole trader's firm is a company partner, but its file prints the CNP: it is personal.
    const readFile = (evidenceId: string) =>
      s.refused(s.invoke(agent, 'evidence.read', { id: evidenceId, mode: 'text' }));
    expect((await readFile(named[2]!.evidenceId!))?.code).toBe('EVIDENCE_CLASS');
    // A company whose name prints two phone numbers, a hyphen or one space joining them, keeps its
    // name whole, and its file is no person's, though `456 0744 312 001` passes the check digit;
    // so is the file of an invoice whose seller's own name prints them so.
    const phones = [
      'Exemplu Service SRL, tel. 0721 123 456 - 0744 002 654',
      'Exemplu Service SRL, tel. 0721 123 456 0744 312 001',
    ];
    const services = [
      await read(s, 'sale', '18547290', '0013', { name: phones[0] }),
      await read(s, 'sale', '26543213', '0014', { name: phones[1] }),
      await read(s, 'sale', '26543280', '0015', {
        own: 'Pilot SRL, tel. 0236 123 456 0744 312 001',
      }),
    ];
    const recorded = new Map(
      (await s.list<{ id: string; name: string }>(s.owner, 'parties.list')).map((item) => [
        item.id,
        item.name,
      ]),
    );
    expect(services.slice(0, 2).map((service) => recorded.get(service.partyId!))).toEqual(phones);
    for (const service of services) expect(await readFile(service.evidenceId!)).toBeUndefined();
    // A company whose name prints a CNP without a label (a sole trader's, born on 2 February 1950)
    // is recorded without it, and its file is personal; thirteen digits passing the check digit
    // that hold no birth date (a thirteenth month) are the company's own, and stay.
    const owners = [cnp('150020212345'), cnp('150130212345')];
    const alfa = await read(s, 'sale', '26543353', '0016', {
      name: `Exemplu Ion PFA ${owners[0]}`,
    });
    const beta = await read(s, 'sale', '26543426', '0017', { name: `Beta ${owners[1]} SRL` });
    const kept = new Map(
      (await s.list<{ id: string; name: string }>(s.owner, 'parties.list')).map((item) => [
        item.id,
        item.name,
      ]),
    );
    expect([
      kept.get(alfa.partyId!) === 'Exemplu Ion PFA',
      kept.get(beta.partyId!) === `Beta ${owners[1]} SRL`,
    ]).toEqual([true, true]);
    expect((await readFile(alfa.evidenceId!))?.code).toBe('EVIDENCE_CLASS');
    expect(await readFile(beta.evidenceId!)).toBeUndefined();
    // A name that is nothing but a CNP names no one: what was read is read again; nothing recorded.
    const only = cnp('180010112345');
    expect(
      (await s.refused(read(s, 'sale', only, '0011', { name: `CNP: ${grouped(only, ' ')}` })))
        ?.code,
    ).toBe('COUNTERPARTY_NAME');
    expect(await individuals(s)).toHaveLength(4);
  });

  // `1800  1014  00016` stayed in a name and was shown, and two numbers on two lines of a text
  // were masked as one.
  test('a CNP is printed on one line, in groups however many spaces apart; a code is one word', () => {
    const name = `Ion Exemplu, CNP ${grouped(person, '  ')}`;
    const text = `Client: ${name}`;
    // Two numbers on two lines (a table's column) whose digits together would pass a CNP's check.
    const split = `${person.slice(0, 6)}\n${person.slice(6)}`;
    const code = `J40/${grouped(person, '\n')}`;
    // Booleans, so that no failure prints a CNP.
    expect([
      nameWithoutCnps(name) === 'Ion Exemplu',
      maskCnpText(text) === `Client: Ion Exemplu, CNP ${cnpMask}`,
      nameWithoutCnps(split) === split,
      maskCnpText(split) === split,
      cnpsInCode(code).join() === person,
      cnpsInCode(`J40/${grouped(person, '  ')}`).join() === person,
      maskCnps({ taxId: code }).taxId === `J40/${cnpMask}`,
    ]).toEqual([true, true, true, true, true, true, true]);
  });

  /** The ways a code may separate a CNP's groups that `cnpOfCode` reads past, by name. */
  const separations: [string, string][] = [
    ['two spaces', '  '],
    ['a tab', '\t'],
    ['a hyphen between spaces', ' - '],
    ['two dots', '..'],
    ['a dot between spaces', ' . '],
    ['a no-break space', ' '],
  ];

  // `1800 - 1014 - 00016` was the person, read by `cnpOfCode`, and stayed in clear in a name, a
  // citation and a message, where only one separator was read between two digits.
  test('a CNP is masked in a text however its groups are separated on one line, and a number that is no CNP is left', () => {
    // Booleans, so that no failure prints a CNP.
    for (const [, separator] of separations) {
      const printed = grouped(person, separator);
      expect([
        nameWithoutCnps(`Ion Exemplu, CNP ${printed}`) === 'Ion Exemplu',
        maskCnpText(`Client: Ion Exemplu, CNP ${printed}`) ===
          `Client: Ion Exemplu, CNP ${cnpMask}`,
        cnpsInCode(`J40/${printed}`).join() === person,
        maskCnps({ taxId: `J40/${printed}` }).taxId === `J40/${cnpMask}`,
      ]).toEqual([true, true, true, true]);
    }
    // After a digit: the CNP's thirteen digits stand apart from it.
    expect([
      nameWithoutCnps(`Ion Sintetic ap 2 ${person}`) === 'Ion Sintetic ap 2',
      nameWithoutCnps(`Ana Exemplu (C.N.P. ${grouped(person, '.')})`) === 'Ana Exemplu',
      maskCnpText(`Ion Sintetic ap 2 ${person}`) === `Ion Sintetic ap 2 ${cnpMask}`,
      // Thirteen digits that fail the check digit before the CNP, in groups: the CNP is still read.
      maskCnpText(`12345 ${grouped(person, ' ')}`) === `12345 ${cnpMask}`,
    ]).toEqual([true, true, true, true]);
    // A code field that is a CNP, read across a line break or with its label, is masked whole; a
    // text, only where its record is known to hold the CNP (a document's code), and so is any
    // field holding it, a longer number in another code included.
    // A wrapped line: a space, then the line break.
    const broken = grouped(person, ' \n');
    const record = {
      customer: { taxId: `CNP: ${grouped(person, ' - ')}` },
      supplier: { taxId: `2${person}` },
      note: `CNP ${broken}`,
    };
    expect([
      maskCnps({ taxId: broken }).taxId === cnpMask,
      maskCnpText(`Cod: ${broken}`) === `Cod: ${broken}`,
      maskCnpText(`Cod: ${broken}`, false, [person]) === `Cod: ${cnpMask}`,
      maskCnps(record).customer.taxId === cnpMask,
      maskCnps(record).supplier.taxId === `2${cnpMask}`,
      maskCnps(record).note === `CNP ${cnpMask}`,
    ]).toEqual([true, true, true, true, true, true]);
    // No CNP: an IBAN, an invoice's number failing the check digit, a 15-digit identifier whose
    // windows fail it, together or in groups, and thirteen digits passing it inside a longer
    // number, which is no CNP; two phone numbers a hyphen joins, though `123 456 - 0744 002`
    // passes the check digit: thirteen digits are one number only when one separator divides
    // all their groups; an article's code beside no known CNP.
    for (const text of [
      'RO49AAAA1B31007593840000',
      'Factura FCT 1800101400017',
      '123456789012345',
      '123 456 789 012 345',
      `2${person}`,
      `${person}99`,
      'Exemplu Service SRL, tel. 0721 123 456 - 0744 002 654',
    ])
      expect(maskCnpText(text) === text && nameWithoutCnps(text) === text).toBe(true);
    expect(maskCnps({ lines: [{ itemId: person }] }).lines[0]!.itemId === person).toBe(true);
    // A code is one number whatever separates its groups: a CNP among other characters written
    // with two separators is still held, and masked.
    const mixed = `J40/${person.slice(0, 6)}-${person.slice(6, 7)} ${person.slice(7)}`;
    expect([
      cnpsInCode(mixed).join() === person,
      maskCnps({ taxId: mixed }).taxId === `J40/${cnpMask}`,
      maskCnpText(`Cod: ${mixed}`) === `Cod: ${mixed}`,
    ]).toEqual([true, true, true]);

    // An id whose digits read as a CNP across a hyphen is an id, also in a record of that person.
    const id = `6de676d2-9ab4-4d03-9ab${person[0]}-${person.slice(1)}`;
    const item = { subject: `document:${id}`, documentId: id };
    expect(
      maskCnpText(id, false, [person]) === id &&
        !cnpCandidates([item.subject]).length &&
        JSON.stringify(maskCnps(item, [person])) === JSON.stringify(item) &&
        maskCnpText(`${id} ${person}`) === `${id} ${cnpMask}`,
    ).toBe(true);
    // A CNP written on such a beginning or end is no part of an id.
    const start = '12345678-1234-1234-1234-';
    const end = '-9ab4-4d03-9ab1-0123456789ab';
    expect(
      maskCnpText(`CNP ${start}${person}`, false, [person]) === `CNP ${start}${cnpMask}` &&
        maskCnpText(`${person}${end}`, false, [person]) === `${cnpMask}${end}`,
    ).toBe(true);
  });

  test('an article code in a text is no CNP: nobody alive was born in the 1800s or is yet to be', () => {
    const codes = (prefix: string, count: number) => {
      const found: string[] = [];
      for (let serial = 0; found.length < count; serial++) {
        const code = `${prefix}${String(serial * 7919).padStart(12 - prefix.length, '0')}`;
        const control = [...'0123456789'].find((digit) => isValidCnp(code + digit));
        const [month, day] = [Number(code.slice(3, 5)), Number(code.slice(5, 7))];
        if (control && month >= 1 && month <= 12 && day >= 1 && day <= 31)
          found.push(code + control);
      }
      return found;
    };
    const masked = (prefix: string) =>
      codes(prefix, 50).filter((code) => maskCnpText(`Scaun ${code} negru`).includes(cnpMask));
    // Romania's articles, Germany's and France's.
    for (const prefix of ['594', '400', '300']) expect(masked(prefix)).toEqual([]);
    // Someone born in 1994, and in 2004.
    for (const prefix of ['194', '504']) expect(masked(prefix)).toHaveLength(50);
    // After a label it is a CNP whatever its date.
    const [labelled] = codes('594', 1);
    expect(maskCnpText(`CNP ${labelled}`)).toBe(`CNP ${cnpMask}`);
  });

  /** A CNP in groups of these sizes, one separator between them. */
  const inGroups = (code: string, sizes: number[], separator = ' ') =>
    sizes
      .map((size, index) => {
        const start = sizes.slice(0, index).reduce((sum, value) => sum + value, 0);
        return code.slice(start, start + size);
      })
      .join(separator);

  // Two phone numbers one space joins held thirteen digits in groups of 3, 3, 4 and 3 passing the
  // check digit one time in six: masked in texts, cut out of a company's stored name, and its
  // files hidden as personal. Thirteen digits of another number in a CNP's groups passed one time
  // in eleven.
  test('a text reads a CNP in the groupings a CNP is written in when it holds a birth date, after its label in any, or where its record knows it; a name, a company’s too, is read as a text', () => {
    // Booleans, so that no failure prints a CNP.
    const fields = [[1, 6, 6], [7, 6], [1, 2, 2, 2, 2, 3, 1], Array<number>(13).fill(1)];
    const printings = [
      ...fields.map((sizes) => inGroups(person, sizes)),
      // In thousands, as a spreadsheet formats a number, or from the left; groups of four, two
      // separators.
      inGroups(person, [1, 3, 3, 3, 3], '.'),
      inGroups(person, [1, 3, 3, 3, 3]),
      inGroups(person, [3, 3, 3, 4]),
      `${person.slice(0, 4)} ${person.slice(4, 8)}-${person.slice(8)}`,
    ];
    for (const printed of printings)
      expect([
        maskCnpText(`Client: Ion Exemplu, ${printed}`) === `Client: Ion Exemplu, ${cnpMask}`,
        nameWithoutCnps(`Ion Exemplu ${printed}`) === 'Ion Exemplu',
        nameWithoutCnps(`Exemplu Ion PFA ${printed}`) === 'Exemplu Ion PFA',
      ]).toEqual([true, true, true]);
    // `123 456 0744 312` and `456 0744 312 001` pass the check digit; `180 0101 400 016` is the
    // CNP in groups no CNP is written in, a phone number's; `undated` and `dayless` pass it in a
    // thirteenth month and on a 32nd day: a number only after its label, or where it is known.
    const phones = 'Exemplu Service SRL, tel. 0721 123 456 0744 312 001';
    const odd = inGroups(person, [3, 4, 3, 3]);
    const undated = cnp('150130212345');
    const dayless = cnp('150023212345');
    expect([
      maskCnpText(phones) === phones,
      nameWithoutCnps(phones) === phones,
      maskCnpText(`Nr. ${odd}`) === `Nr. ${odd}`,
      maskCnpText(`CNP: ${odd}`) === `CNP: ${cnpMask}`,
      maskCnpText(`Nr. ${odd}`, false, [person]) === `Nr. ${cnpMask}`,
      maskCnps({ taxId: `J40/${odd}` }).taxId === `J40/${cnpMask}`,
      maskCnpText(`Nr. ${undated}`) === `Nr. ${undated}`,
      maskCnpText(`Nr. ${grouped(dayless, ' ')}`) === `Nr. ${grouped(dayless, ' ')}`,
      // Seven digits and six, the grouping a CNP's birth date and its rest are printed in.
      maskCnpText(`Nr. ${inGroups(undated, [7, 6])}`) === `Nr. ${inGroups(undated, [7, 6])}`,
      maskCnpText(`Nr. ${inGroups(dayless, [7, 6], '-')}`) ===
        `Nr. ${inGroups(dayless, [7, 6], '-')}`,
      maskCnpText(`CNP ${undated}`) === `CNP ${cnpMask}`,
      maskCnpText(`Nr. ${undated}`, false, [undated]) === `Nr. ${cnpMask}`,
      maskCnps({ taxId: undated }).taxId === cnpMask,
    ]).toEqual(Array<boolean>(13).fill(true));
    // A company's name, as a person's, loses a CNP it prints as a text is read and the CNP its code
    // is read as; thirteen digits holding no birth date stay. One that is nothing but a CNP names
    // no one, and nothing is left of it, birth date or none.
    expect([
      nameWithoutCnps(`Exemplu Ion PFA, CNP ${grouped(person, '.')}`) === 'Exemplu Ion PFA',
      nameWithoutCnps(`Exemplu Ion PFA (C.N.P. ${odd})`) === 'Exemplu Ion PFA',
      nameWithoutCnps(`Exemplu Ion PFA ${odd}`, [person]) === 'Exemplu Ion PFA',
      nameWithoutCnps(`Alfa ${person} SRL`) === 'Alfa SRL',
      nameWithoutCnps(`Alfa ${grouped(person, ' ')} SRL`) === 'Alfa SRL',
      nameWithoutCnps(`Beta ${undated} SRL`) === `Beta ${undated} SRL`,
      nameWithoutCnps(person) === '',
      nameWithoutCnps(undated) === '',
      nameWithoutCnps(`CNP: ${grouped(person, ' ')}`) === '',
    ]).toEqual(Array<boolean>(9).fill(true));
  });

  // A ref `nr1<CNP>` reached a viewer in clear: thirteen digits glued to another are part of a
  // longer number, read as a CNP only where the record knows it.
  test('a CNP glued to other digits is masked where its record knows it, and thirteen digits inside a longer number are left otherwise', () => {
    // Booleans, so that no failure prints a CNP.
    const iban = `RO12BANK${person}012`;
    expect([
      maskCnpText(`nr1${person}`, false, [person]) === `nr1${cnpMask}`,
      maskCnpText(`fc-12-${person}9`, false, [person]) === `fc-12-${cnpMask}9`,
      maskCnpText(iban, false, [person]) === `RO12BANK${cnpMask}012`,
      maskCnpText(`nr1${person}`) === `nr1${person}`,
      maskCnpText(`fc-12-${person}9`) === `fc-12-${person}9`,
      maskCnpText(iban) === iban,
      maskCnpText(`Cont ${iban}`, true) === `Cont ${iban}`,
    ]).toEqual([true, true, true, true, true, true, true]);
  });

  test('a CNP a document’s code is read as, its groups separated however a code may, reaches only readers of personal data', async () => {
    const { s } = await setup();
    // One person each: a code in groups, and the same CNP printed in the name; a code split by line
    // breaks; a name printing the CNP after a digit.
    const bodies = [
      '290050117002',
      '190030512345',
      '280111804567',
      '180010112345',
      '170061512345',
      '160020312345',
      '250070812345',
      '260090212345',
    ];
    const people = bodies.map(cnp);
    const named = ['Ana', 'Radu', 'Maria', 'Dan', 'Elena', 'Mihai', 'Ioana', 'Ion'];
    const documents: Detail[] = [];
    for (const [index, [, separator]] of [...separations, ['a wrapped line', ' \n']].entries()) {
      const code = grouped(people[index]!, separator!);
      documents.push(
        await read(s, 'sale', code, String(index + 1).padStart(4, '0'), {
          name: `${named[index]} Exemplu, CNP ${code}`,
        }),
      );
    }
    documents.push(
      await read(s, 'sale', people[7]!, '0008', { name: `Ion Sintetic ap 2 ${people[7]}` }),
    );
    // Each the person, under the name without the CNP.
    const partners = new Map((await individuals(s)).map((item) => [item.id, item]));
    expect(
      documents.map((document) => [
        partners.get(document.partyId!)?.name,
        partners.get(document.partyId!)?.taxId?.slice(0, 7),
      ]),
    ).toEqual([
      ...named.slice(0, 7).map((name) => [`${name} Exemplu`, 'cnp:k1:']),
      ['Ion Sintetic ap 2', 'cnp:k1:'],
    ]);
    const entries: string[] = [];
    for (const document of documents)
      entries.push((await recognize(s, document.id, '704')).posted.entry!.id);
    const scopes = [
      'documents.get',
      'documents.list',
      'parties.get',
      'parties.list',
      'ledger.entry',
    ];
    const reads = (document: Detail, index: number) =>
      [
        ['documents.get', { id: document.id }],
        ['parties.get', { partyId: document.partyId }],
        ['ledger.entry', { entryId: entries[index] }],
      ] as const;
    // A reader of personal data, the owner or an agent whose grant covers it, reads each document
    // as it was read: the CNP in its code and citations.
    const covered = await reader(s, [...scopes, 'questions.list']);
    for (const actor of [s.owner, covered])
      for (const [index, document] of documents.entries())
        expect(
          await shows([people[index]!], s.invoke(actor, 'documents.get', { id: document.id })),
        ).toEqual([0]);
    // A viewer and an agent without personal data read none, anywhere, nor the files.
    const agent = await reader(s, [...scopes, 'evidence.read']);
    for (const actor of [s.viewer, agent])
      for (const [operation, input] of [
        ['parties.list', {}],
        ['documents.list', {}],
        ...documents.flatMap(reads),
      ] as const)
        expect(await shows(people, s.invoke(actor, operation, input))).toEqual([]);
    for (const document of documents)
      expect(
        (
          await s.refused(
            s.invoke(agent, 'evidence.read', { id: document.evidenceId, mode: 'text' }),
          )
        )?.code,
      ).toBe('EVIDENCE_CLASS');
  });

  // A code written with a label or spaces was kept in clear as a company's code, shown by
  // parties.list to any caller; an identifier with a leading space was refused by the database.
  test('a CNP written with RO, a label or in groups is the same person; one among other characters is read again', async () => {
    const { s } = await setup();
    const sale = await read(s, 'sale', person, '0001');
    const forms = [
      `CNP ${person}`,
      `CNP: ${person}`,
      `cnp:${person}`,
      `RO ${grouped(person, ' ')}`,
      ` RO${person}`,
      `ro ${person}`,
      grouped(person, '-'),
      grouped(person, '.'),
      `C.N.P. ${person}`,
      `CNP ${grouped(person, '  ')}`,
    ];
    let number = 1;
    const recorded: Detail[] = [];
    for (const form of forms)
      recorded.push(await read(s, 'sale', form, String(++number).padStart(4, '0')));
    expect(recorded.map((document) => document.partyId)).toEqual(forms.map(() => sale.partyId));
    // The documents' checks take each for a valid code; they failed it, quoting the code whole.
    expect(
      recorded.map(
        (document) => document.checks?.find((check) => check.code === 'TAX_IDS')?.status,
      ),
    ).toEqual(forms.map(() => 'passed'));
    // An e-Factura's XML, the same.
    expect((await efactura(s, 'EX0020', `CNP: ${person}`)).partyId).toBe(sale.partyId);
    // A code read with a CNP among other characters is to be read again: refused.
    for (const form of [
      `${person}/2026`,
      `CNP ${person}, Ion Exemplu`,
      `J40/${person}`,
      `J40/${grouped(person, '-')}`,
      `J40/${grouped(person, '  ')}`,
      `J40/${grouped(person, '\n')}`,
    ])
      expect(
        (await s.refused(read(s, 'sale', form, String(++number).padStart(4, '0'))))?.code,
      ).toBe('COUNTERPARTY_CODE');
    expect((await individuals(s)).map((item) => item.id)).toEqual([sale.partyId!]);
    // The owner's partners hold no CNP; a viewer reads none in a document, its code or citations.
    expect(await shows([person], s.list(s.owner, 'parties.list'))).toEqual([]);
    for (const document of recorded)
      expect(
        await shows([person], s.invoke(s.viewer, 'documents.get', { id: document.id })),
      ).toEqual([]);
  });

  // The invoicer's conversion takes a labelled code for a company's, and an SPV copy of the same
  // invoice was the person: the export now reads the buyer's code as an e-Factura's partner is.
  test('the invoicer’s export reads a buyer’s CNP as an e-Factura does, and keeps it out of the partner’s name', async () => {
    const { s } = await setup();
    const second = cnp('290050117002');
    const only = cnp('180010112345');
    const wrapped = cnp('160020312345');
    const [elena, misread, alfa] = ['170061512345', '170061512346', '150020212345'].map(cnp);
    const outcomes = await importInvoicer(s, [
      invoicerSale('spaced', 'FV0001', 'Ion Exemplu', `RO ${grouped(person, ' ')}`),
      invoicerSale('labelled', 'FV0002', 'Ion Exemplu', `CNP ${person}`),
      invoicerSale('hyphens', 'FV0003', 'Ion Exemplu', grouped(person, '-')),
      invoicerSale('beside', 'FV0004', 'Ion Exemplu', `${person}/2026`),
      invoicerSale('named', 'FV0005', `Maria Exemplu, CNP ${grouped(second, ' ')}`, second),
      invoicerSale('only', 'FV0006', `CNP: ${only}`, only),
      invoicerSale('several', 'FV0007', 'Familia Exemplu', `${person}, ${second}`),
      // The CNP the code is, printed in the name across a wrapped line.
      invoicerSale('wrapped', 'FV0008', `Dan Exemplu, CNP ${grouped(wrapped, ' \n')}`, wrapped),
      // A person whose name prints without a label a CNP other than her code's (a digit misread),
      // and a company whose name prints a CNP without a label (a sole trader's).
      invoicerSale('misread', 'FV0009', `Elena Exemplu ${misread}`, elena!),
      invoicerSale('company', 'FV0010', `Exemplu Ion PFA ${alfa}`, 'RO26543426'),
    ]);
    expect(
      Object.fromEntries([...outcomes].map(([id, item]) => [id, [item.state, item.code]])),
    ).toEqual(
      Object.fromEntries(
        [
          'spaced',
          'labelled',
          'hyphens',
          'beside',
          'named',
          'only',
          'several',
          'wrapped',
          'misread',
          'company',
        ].map((id) => [id, ['imported', undefined]]),
      ),
    );
    const partyOf = async (id: string) =>
      (await s.invoke<Detail>(s.owner, 'documents.get', { id: outcomes.get(id)!.documentId }))
        .partyId;
    const sale = await read(s, 'sale', person, '0001');
    for (const id of ['spaced', 'labelled', 'hyphens', 'beside'])
      expect(await partyOf(id)).toBe(sale.partyId);
    // A code naming two people is an individual without an identifier, as a buyer without one.
    const partners = new Map((await individuals(s)).map((item) => [item.id, item]));
    expect(
      [
        sale.partyId!,
        ...(await Promise.all(['named', 'only', 'several', 'wrapped', 'misread'].map(partyOf))),
      ].map((id) => [partners.get(id!)?.name, partners.get(id!)?.taxId?.slice(0, 7) ?? null]),
    ).toEqual([
      ['Ion Exemplu', 'cnp:k1:'],
      ['Maria Exemplu', 'cnp:k1:'],
      ['Persoană fizică', 'cnp:k1:'],
      ['Familia Exemplu', null],
      ['Dan Exemplu', 'cnp:k1:'],
      ['Elena Exemplu', 'cnp:k1:'],
    ]);
    expect(
      await shows(
        [person, second, only, wrapped, misread!, alfa!],
        s.list(s.owner, 'parties.list'),
      ),
    ).toEqual([]);
    const company = await partyOf('company');
    expect(
      (await s.list<{ id: string; name: string }>(s.owner, 'parties.list')).find(
        (item) => item.id === company,
      )?.name,
    ).toBe('Exemplu Ion PFA');
  });

  // An e-Factura's XML is the invoice as ANAF holds it, which nobody can correct: refusing its
  // partner kept it out of the books for good, since the SPV keeps each archive's outcome.
  test('an e-Factura naming a person by nothing but the CNP, or by a code holding it, is recorded and booked, from the SPV or uploaded', async () => {
    const { s } = await setup();
    const second = cnp('290050117002');
    /** A person's invoice to the company, 300 lei outside the scope of VAT, named `name`. */
    const xml = (number: string, counterparty: string, name: string) =>
      invoiceXml({
        company,
        counterparty,
        number,
        date: '2026-10-05',
        category: 'O',
        net: '300.00',
        tax: '0.00',
        gross: '300.00',
      }).replaceAll(`Companie ${counterparty}`, name);
    const archive = async (number: string, content: string) => {
      const zip = zipSync({
        [`${number}.xml`]: strToU8(content),
        [`semnatura_${number}.xml`]: strToU8(
          '<Signature xmlns="http://www.w3.org/2000/09/xmldsig#"/>',
        ),
      });
      const { id: evidenceId } = await s.invoke<{ id: string }>(s.owner, 'evidence.record', {
        filename: `${number}.zip`,
        mediaType: 'application/zip',
        base64: Buffer.from(zip).toString('base64'),
      });
      return s.invoke<{ outcome: string; documentId: string | null }>(
        s.owner,
        'spv.importArchive',
        { evidenceId },
      );
    };
    const upload = async (number: string, content: string) => {
      const { id: evidenceId } = await s.invoke<{ id: string }>(s.owner, 'evidence.record', {
        filename: `${number}.xml`,
        mediaType: 'application/xml',
        base64: Buffer.from(content).toString('base64'),
      });
      return s.invoke<DocumentView>(s.owner, 'invoices.import', { evidenceId });
    };
    const fromSpv = [
      await archive('5101', xml('P1', person, person)),
      await archive('5102', xml('P2', `${second}/2026`, 'Maria Exemplu')),
    ];
    expect(fromSpv.map((item) => item.outcome)).toEqual(['created', 'created']);
    const documents = [
      ...(await Promise.all(
        fromSpv.map((item) => s.invoke<Detail>(s.owner, 'documents.get', { id: item.documentId })),
      )),
      await upload('P3', xml('P3', person, person)),
      await upload('P4', xml('P4', `${second}/2026`, 'Maria Exemplu')),
      await upload('P5', xml('P5', `${person}/${second}`, 'Familia Exemplu')),
      // The CNP in groups two spaces apart, or across a line break of the code.
      await upload('P6', xml('P6', `J40/${grouped(second, '  ')}`, 'Maria Exemplu')),
      await upload('P7', xml('P7', `J40/${grouped(second, '\n')}`, 'Maria Exemplu')),
    ];
    // The person named by the CNP, under a neutral name; the person whose CNP the code holds,
    // the individual a document naming that CNP has, however the code separates its groups; a
    // code holding two, an individual without an identifier.
    const bought = await read(s, 'purchase', second, '0001');
    const partners = new Map((await individuals(s)).map((item) => [item.id, item]));
    expect(
      documents.map((document) => [
        partners.get(document.partyId!)?.name,
        partners.get(document.partyId!)?.taxId?.slice(0, 7) ?? null,
      ]),
    ).toEqual([
      ['Persoană fizică', 'cnp:k1:'],
      ['Maria Exemplu', 'cnp:k1:'],
      ['Persoană fizică', 'cnp:k1:'],
      ['Maria Exemplu', 'cnp:k1:'],
      ['Familia Exemplu', null],
      ['Maria Exemplu', 'cnp:k1:'],
      ['Maria Exemplu', 'cnp:k1:'],
    ]);
    expect(documents.map((document) => document.partyId)).toEqual([
      documents[0]!.partyId,
      bought.partyId,
      documents[0]!.partyId,
      bought.partyId,
      documents[4]!.partyId,
      bought.partyId,
      bought.partyId,
    ]);
    const entries: string[] = [];
    for (const document of documents) {
      const { posted } = await recognize(s, document.id, '628');
      expect(posted.status).toBe('posted');
      entries.push(posted.entry!.id);
    }
    const agent = await reader(s, [
      'documents.get',
      'documents.list',
      'parties.get',
      'parties.list',
      'ledger.entry',
    ]);
    for (const actor of [s.viewer, agent])
      for (const [operation, input] of [
        ['parties.list', {}],
        ['documents.list', {}],
        ...documents.flatMap(
          (document) =>
            [
              ['parties.get', { partyId: document.partyId }],
              ['documents.get', { id: document.id }],
            ] as const,
        ),
        ...entries.map((entryId) => ['ledger.entry', { entryId }] as const),
      ] as const)
        expect(await shows([person, second], s.invoke(actor, operation, input))).toEqual([]);
    // A code holding the CNP among other characters, the name printing it over a wrapped line or
    // right after a digit: the partner's name is kept without it, as the code names that person.
    const [third, fourth] = [cnp('190030512345'), cnp('280111804567')];
    const named = [
      await upload('P8', xml('P8', `${third}/2026`, `Ana Exemplu, CNP ${grouped(third, ' \n')}`)),
      await upload('P9', xml('P9', `${fourth}/2026`, `Radu Exemplu ap2${fourth}`)),
    ];
    const recorded = new Map((await individuals(s)).map((item) => [item.id, item.name]));
    expect(named.map((document) => recorded.get(document.partyId!))).toEqual([
      'Ana Exemplu',
      'Radu Exemplu ap2',
    ]);
    expect(await shows([third, fourth], s.list(s.owner, 'parties.list'))).toEqual([]);
  });

  // The SPV's message and a return's step were masked once JSON had written a tab or a line break
  // in them as `\t` or `\n`, where no separator was read: the CNP reached every reader.
  test('a CNP printed with a tab or over a wrapped line reaches no reader through the SPV’s messages or the D394’s steps', async () => {
    const { s } = await setup();
    const [tabbed, wrapped, other, stranger, elena, misread, alfa] = [
      '290050117002',
      '190030512345',
      '280111804567',
      '170061512345',
      '160020312345',
      '160020312346',
      '150020212345',
    ].map(cnp);
    // The books' copies, read with the code in groups and the CNP printed in the name.
    const books = [
      await read(s, 'sale', grouped(tabbed, '\t'), '0007', {
        name: `Ion Exemplu, CNP ${grouped(tabbed, '\t')}`,
      }),
      await read(s, 'sale', grouped(wrapped, ' \n'), '0008', {
        name: `Ana Exemplu, CNP ${grouped(wrapped, ' \n')}`,
      }),
      await read(s, 'sale', grouped(other, '\t'), '0009', { name: 'Radu Exemplu' }),
    ];
    // A person whose name prints without a label a CNP other than her code's (a digit misread),
    // and a company whose name prints a CNP without a label (a sole trader's).
    const named = [
      await read(s, 'sale', elena!, '0010', { name: `Elena Exemplu ${misread}` }),
      await read(s, 'sale', 'RO26543426', '0011', { name: `Exemplu Ion PFA ${alfa}` }),
    ];
    // Their SPV copies by the bare CNP: the same person, however the books write the code; the
    // last one's buyer is another person.
    const outcomes: string[] = [];
    for (const [index, counterparty] of [tabbed, wrapped, stranger].entries()) {
      const id = String(7000 + index);
      const zip = zipSync({
        [`${id}.xml`]: strToU8(
          invoiceXml({
            company,
            direction: 'sale',
            counterparty,
            number: `EX ${String(7 + index).padStart(4, '0')}`,
            date: '2026-10-05',
            net: repairs.net,
            tax: repairs.tax,
            gross: repairs.gross,
          }),
        ),
        [`semnatura_${id}.xml`]: strToU8('<Signature xmlns="http://www.w3.org/2000/09/xmldsig#"/>'),
      });
      const { id: evidenceId } = await s.invoke<{ id: string }>(s.owner, 'evidence.record', {
        filename: `${id}.zip`,
        mediaType: 'application/zip',
        base64: Buffer.from(zip).toString('base64'),
      });
      outcomes.push(
        (await s.invoke<{ outcome: string }>(s.owner, 'spv.importArchive', { evidenceId })).outcome,
      );
    }
    expect(outcomes).toEqual(['matched', 'matched', 'differs']);
    // The D394 names each partner as the books do: without a CNP its name prints.
    for (const document of [books[0]!, books[1]!, ...named]) await recognize(s, document.id, '704');
    const partners = new Map(
      (await s.list<{ id: string; name: string }>(s.owner, 'parties.list')).map((item) => [
        item.id,
        item.name,
      ]),
    );
    expect(named.map((document) => partners.get(document.partyId!))).toEqual([
      'Elena Exemplu',
      'Exemplu Ion PFA',
    ]);
    const issued = [{ series: 'EX', first: '0007', last: '0011' }];
    const d394 = await d394Of(s, issued, {
      outsideSeries: { allocated: [{ series: 'EX', first: '0001' }], issued, invoices: 4 },
    });
    expect(d394.state).toBe('prepared');
    const xml = (await s.objects.get(s.company.id, d394.xmlHash)).toString();
    expect([...xml.matchAll(/<op1 [^>]*\bdenP="([^"]*)"/g)].map(([, name]) => name).sort()).toEqual(
      ['Ana Exemplu', 'Elena Exemplu', 'Exemplu Ion PFA', 'Ion Exemplu'],
    );
    const people = [tabbed, wrapped, other, stranger, misread!, alfa!];
    const agent = await reader(s, ['spv.messages', 'work.list', 'declarations.list']);
    for (const actor of [s.owner, s.viewer, agent])
      for (const [operation, input] of [
        ['spv.messages', {}],
        ['work.list', { kinds: ['spv.message'] }],
        ['declarations.list', {}],
      ] as const)
        expect(await shows(people, s.invoke(actor, operation, input))).toEqual([]);
  });

  // The D394 read the code as the document wrote it: a person's CNP with a label was no code, and
  // the person, whose details hold no address, could not be declared (D394_ADDRESS).
  test('the D394 declares a person by the CNP however the document writes it: a sale as L, a purchase as N', async () => {
    const { s } = await setup();
    const seller = cnp('290050117002');
    const sale = await read(s, 'sale', `CNP: ${person}`, '0007');
    const bought = await read(s, 'purchase', `CNP ${grouped(seller, ' ')}`, '0003');
    await recognize(s, sale.id, '704');
    await recognize(s, bought.id, '603');
    const d394 = await d394Of(s, [{ series: 'EX', first: '0007', last: '0007' }], {
      // Second-hand furniture: other goods.
      natures: { [bought.id]: '34' },
    });
    expect(d394.state).toBe('prepared');
    expect(JSON.parse(d394.steps[0]!.detail!).operations).toEqual([
      { type: 'L', rate: '21', partner: 'Ion Exemplu', invoices: 1, base: 1000, vat: 210 },
      { type: 'N', rate: '0', partner: 'Maria Exemplu', invoices: 1, base: 500, vat: 0 },
    ]);
    // Each a partner not registered for VAT (type 2), by the CNP.
    expect(await partnersOf(s, d394)).toEqual([
      ['L', '2', person],
      ['N', '2', seller],
    ]);
  });

  // An e-Factura's code holding one CNP among other characters names that person (`partyFor`),
  // and the D394 read it as no code: the person, whose details hold no address, could not be
  // declared (D394_ADDRESS), and the XML cannot be corrected.
  test('the D394 declares by the CNP a person an e-Factura or the invoicer names by a code holding it', async () => {
    const { s } = await setup();
    const seller = cnp('290050117002');
    const sale = await efactura(s, 'EX 0007', `${person}/2026`);
    const { id: evidenceId } = await s.invoke<{ id: string }>(s.owner, 'evidence.record', {
      filename: 'P9.xml',
      mediaType: 'application/xml',
      base64: Buffer.from(
        invoiceXml({
          company,
          counterparty: `${seller}/2026`,
          number: 'P9',
          date: '2026-10-05',
          category: 'O',
          net: '300.00',
          tax: '0.00',
          gross: '300.00',
        }),
      ).toString('base64'),
    });
    const bought = await s.invoke<DocumentView>(s.owner, 'invoices.import', { evidenceId });
    // The invoicer's sale keeps the code as it wrote it, the label without its space.
    const labelled = await exported(s, 'FV0008', 'Ion Exemplu', `CNP ${person}`);
    expect(labelled.partyId).toBe(sale.partyId);
    // A code holding two CNPs names no one person: an individual without an identifier or details.
    const family = await efactura(s, 'EX 0008', `${person}/${seller}`);
    for (const document of [sale, labelled, family]) await recognize(s, document.id, '704');
    await recognize(s, bought.id, '603');
    const issued = [
      { series: 'EX', first: '0007', last: '0008' },
      { series: 'FV', first: '0008', last: '0008' },
    ];
    const prepare = () =>
      d394Of(s, issued, {
        natures: { [bought.id]: '34' },
        outsideSeries: {
          allocated: issued.map(({ series }) => ({ series, first: '0001' })),
          issued,
          invoices: 3,
        },
      });
    // The D394 asks for its address, which a person records.
    expect((await s.refused(prepare()))?.code).toBe('D394_ADDRESS');
    await s.invoke(s.owner, 'parties.recordDetails', {
      partyId: family.partyId,
      details: {
        name: 'Familia Exemplu',
        address: { lines: ['Str. Morii 2'], city: 'Brașov', subdivision: 'RO-BV', country: 'RO' },
      },
    });
    const d394 = await prepare();
    expect(d394.state).toBe('prepared');
    expect(await partnersOf(s, d394)).toEqual([
      ['L', '2', person],
      ['L', '2', undefined],
      ['N', '2', seller],
    ]);
  });

  // A contract's party is no field the file's classes read: a contract naming a person by CNP
  // stayed a file any agent could read.
  test('a contract naming the person is theirs, and its file is personal: an agent without personal data no longer reads it', async () => {
    const { s } = await setup();
    const sale = await read(s, 'sale', person, '0007');
    const inbox = await reader(s, ['toolset:inbox']);
    const pdf = pdfDocument([
      {
        content: [
          show(72, 780, 'CONTRACT DE ÎNCHIRIERE', 14),
          show(72, 750, `Locator: Ion Exemplu, CNP ${person}`),
          show(72, 730, 'Chiriaș: Pilot SRL, CUI: RO12345674'),
          show(72, 710, 'Chirie lunară: 2.000,00 lei'),
        ].join('\n'),
      },
    ]);
    const { id: evidenceId } = await s.invoke<{ id: string }>(inbox, 'evidence.record', {
      filename: 'contract-inchiriere.pdf',
      mediaType: 'application/pdf',
      base64: Buffer.from(pdf).toString('base64'),
    });
    const readText = () => s.invoke(inbox, 'evidence.read', { id: evidenceId, mode: 'text' });
    expect(await holds(person, readText())).toBe(true);
    const contractInput = {
      evidenceId,
      kind: 'contract',
      body: {
        title: 'Contract de închiriere',
        date: '2026-10-01',
        parties: [
          { name: 'Pilot SRL', taxId: `RO${company}`, country: 'RO', role: 'chiriaș' },
          { name: 'Ion Exemplu', taxId: person, country: 'RO', role: 'locator' },
        ],
        effectiveFrom: '2026-10-01',
        currency: 'RON',
        recurring: { amount: '2000.00', period: 'month' },
      },
    };
    // Whom the CNP belongs to is a person's to say, or an agent's that reads personal data.
    expect((await s.refused(s.invoke(inbox, 'documents.record', contractInput)))?.code).toBe(
      'PERSONAL_DATA',
    );
    const contract = await s.invoke<Detail>(s.owner, 'documents.record', contractInput);
    expect(contract.partyId).toBe(sale.partyId);
    expect(
      (await s.list<{ id: string; dataClasses: string[] }>(s.owner, 'evidence.list')).find(
        (item) => item.id === evidenceId,
      )?.dataClasses,
    ).toEqual(['evidence', 'personal']);
    const refusal = await s.refused(readText());
    expect(refusal).toMatchObject({
      code: 'EVIDENCE_CLASS',
      details: { missing: ['personal'], reason: 'grant' },
    });
    expect(await holds(person, Promise.resolve(refusal))).toBe(false);
    expect(
      await holds(person, s.invoke(s.owner, 'evidence.read', { id: evidenceId, mode: 'text' })),
    ).toBe(true);
  });

  // The PDF copy of a sale to a person had no partner and its e-Factura copy had one: the
  // worklist flagged them as differing, and documents.link refused to join a near copy.
  test('the PDF and the e-Factura copies of a sale to the person name one partner, and a near copy is joined', async () => {
    const { s } = await setup();
    const original = await efactura(s, 'EX0007', person);
    const copy = await read(s, 'sale', person, '0007');
    expect(copy).toMatchObject({ partyId: original.partyId, groupId: original.id });
    expect(await s.work(s.owner, { kinds: ['document.originsDiffer'] })).toEqual([]);
    // Its number misread, another copy has another identity and joins only by a person.
    const misread = await read(s, 'sale', person, '0001');
    expect(misread).toMatchObject({ partyId: original.partyId, groupId: null });
    expect(
      await s.invoke(s.reviewer, 'documents.link', {
        documentId: misread.id,
        targetId: original.id,
      }),
    ).toEqual({ documentId: misread.id, rootId: original.id, kind: 'same_as_confirmed' });
  });

  // A check recorded before quoted a code with a label whole (`TAX_IDS`), and no step rewrites
  // it: it is masked when read, as the body is.
  test('a check recorded before, quoting a CNP, reaches no one who may not read it', async () => {
    const { s } = await setup();
    const sale = await read(s, 'sale', person, '0007');
    const [row] = await s.db.read((tx) =>
      tx.select().from(documentRows).where(eq(documentRows.id, sale.id)),
    );
    const id = randomUUID();
    await s.db.write((tx) =>
      tx.insert(documentRows).values({
        ...row!,
        id,
        sourceKey: `${row!.sourceKey}:before`,
        identityKey: null,
        checks: JSON.stringify([
          {
            code: 'TAX_IDS',
            status: 'failed',
            blocking: false,
            message: `Cifra de control nu corespunde pentru CNP${person}.`,
            details: 1,
          },
          // Only the document's code tells that two numbers on two lines are its CNP.
          {
            code: 'CITATIONS',
            status: 'unverified',
            blocking: false,
            message: `Codul citit: ${grouped(person, ' \n')}.`,
          },
        ]),
      }),
    );
    expect(await shows([person], s.invoke(s.owner, 'documents.list', {}))).toEqual([0]);
    const agent = await reader(s);
    for (const actor of [s.viewer, agent])
      for (const [operation, input] of [
        ['documents.get', { id }],
        ['documents.list', {}],
      ] as const)
        expect(await shows([person], s.invoke(actor, operation, input))).toEqual([]);
  });
});
