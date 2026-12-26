import { afterAll, describe, expect, test } from 'bun:test';
import path from 'node:path';
import { sourceXml, type XmlElement } from 'xfactura-core/xml';
import {
  AnafKits,
  DukIntegrator,
  saftKitId,
  type DeclarationValidator,
} from '../../source/engine/adapters/declaration-validator';
import type { ProposalView } from '../../source/engine/kernel/views';
import { lockTaxPeriod } from './fixtures/locks';
import { invoiceXml, type XmlInput } from './fixtures/invoice';
import { journal, scenario, type Scenario } from './scenario';

const open: Scenario[] = [];
afterAll(async () => {
  await Promise.all(open.map((s) => s.dispose()));
});

/** A company registered for VAT (or not) from the start of 2026. */
async function company(
  status: 'normal_vat' | 'non_vat' = 'normal_vat',
  options: Parameters<typeof scenario>[0] = {},
) {
  const s = await scenario(options);
  open.push(s);
  const { id: evidenceId } = await s.evidence('certificat-tva.pdf');
  await s.invoke(s.owner, 'profile.record', {
    axis: 'vat.status',
    value: status,
    effectiveFrom: '2026-01-01',
    evidenceId,
  });
  return s;
}
async function importInvoice(s: Scenario, input: XmlInput) {
  const xml = invoiceXml(input);
  const { id: evidenceId } = await s.invoke<{ id: string }>(s.owner, 'evidence.record', {
    filename: `${input.number ?? 'INV-1'}.xml`,
    mediaType: 'application/xml',
    base64: Buffer.from(xml).toString('base64'),
  });
  return s.invoke<{ id: string; kind: string; partyId: string }>(s.owner, 'invoices.import', {
    evidenceId,
  });
}
const lines = (proposal: ProposalView) =>
  proposal.effect?.lines.map((line) => `${line.side} ${line.account} ${line.amount}`);
const codes = (proposal: ProposalView) => proposal.issues.map((issue) => issue.code);
const balance = async (s: Scenario, account: string) =>
  (await s.trialBalance()).rows.find((row) => row.account === account)?.closing;

// Synthetic BNR rates for the invoices in euro below.
const bnr = `<?xml version="1.0" encoding="utf-8"?>
<DataSet xmlns="http://www.bnr.ro/xsd"><Header><Publisher>National Bank of Romania</Publisher><PublishingDate>2026-04-17</PublishingDate><MessageType>DR</MessageType></Header>
<Body><Subject>Reference rates</Subject><OrigCurrency>RON</OrigCurrency>
<Cube date="2026-03-26"><Rate currency="EUR">4.9800</Rate></Cube>
<Cube date="2026-03-27"><Rate currency="EUR">4.9800</Rate></Cube>
<Cube date="2026-03-31"><Rate currency="EUR">4.9900</Rate></Cube>
<Cube date="2026-04-01"><Rate currency="EUR">4.9900</Rate></Cube>
<Cube date="2026-04-16"><Rate currency="EUR">5.0050</Rate></Cube>
<Cube date="2026-04-17"><Rate currency="EUR">5.0050</Rate></Cube>
</Body></DataSet>`;
async function importRates(s: Scenario) {
  const { id: evidenceId } = await s.invoke<{ id: string }>(s.owner, 'evidence.record', {
    filename: 'nbrfxrates.xml',
    mediaType: 'application/xml',
    base64: Buffer.from(bnr).toString('base64'),
  });
  await s.invoke(s.owner, 'fx.importBnr', { evidenceId });
}
/** A document in euro, its VAT in lei (BT-6 = RON, BT-111) as CIUS-RO asks. */
async function importEuro(s: Scenario, input: XmlInput, ronVat: string) {
  const xml = invoiceXml({ ...input, currency: 'EUR' })
    .replace(
      '</cbc:DocumentCurrencyCode>',
      '</cbc:DocumentCurrencyCode><cbc:TaxCurrencyCode>RON</cbc:TaxCurrencyCode>',
    )
    .replace(
      '<cac:LegalMonetaryTotal>',
      `<cac:TaxTotal><cbc:TaxAmount currencyID="RON">${ronVat}</cbc:TaxAmount></cac:TaxTotal><cac:LegalMonetaryTotal>`,
    );
  const { id: evidenceId } = await s.invoke<{ id: string }>(s.owner, 'evidence.record', {
    filename: `${input.number}.xml`,
    mediaType: 'application/xml',
    base64: Buffer.from(xml).toString('base64'),
  });
  return s.invoke<{ id: string; kind: string; partyId: string }>(s.owner, 'invoices.import', {
    evidenceId,
  });
}
const rated = (proposal: ProposalView) =>
  proposal.effect?.lines.map(
    (line) =>
      `${line.side} ${line.account} ${line.amount}${line.currency ? ` [${line.currency.code} ${line.currency.amount} @ ${line.currency.rate}]` : ''}`,
  );

describe('import', () => {
  test('decides the direction from the company and records the counterparty once', async () => {
    const s = await company();
    const purchase = await importInvoice(s, { number: 'F-100' });
    const sale = await importInvoice(s, { number: 'V-1', direction: 'sale' });
    expect([purchase.kind, sale.kind]).toEqual(['invoice.received', 'invoice.issued']);
    // The same counterparty, CUI 87654321, is supplier of one and customer of the other.
    expect(purchase.partyId).toBe(sale.partyId);
    expect((await importInvoice(s, { number: 'F-100' })).id).toBe(purchase.id);
    expect(
      (
        await s.refused(
          importInvoice(s, { number: 'F-100', net: '90.00', tax: '18.90', gross: '108.90' }),
        )
      )?.code,
    ).toBe('DOCUMENT_CONFLICT');
  });

  test('refuses documents that do not involve the company', async () => {
    const s = await company();
    const xml = invoiceXml().replaceAll('12345678', '99999999');
    const { id: evidenceId } = await s.invoke<{ id: string }>(s.owner, 'evidence.record', {
      filename: 'strain.xml',
      mediaType: 'application/xml',
      base64: Buffer.from(xml).toString('base64'),
    });
    expect((await s.refused(s.invoke(s.owner, 'invoices.import', { evidenceId })))?.code).toBe(
      'COUNTERPARTY',
    );
  });
});

describe('recognition', () => {
  test('a purchase books the expense, deductible VAT and the supplier payable', async () => {
    const s = await company();
    const document = await importInvoice(s, { number: 'F-1' });
    const proposal = await s.propose('invoices.recognize', {
      documentId: document.id,
      account: '628',
    });
    expect(codes(proposal)).toEqual([]);
    expect(lines(proposal)).toEqual(['D 628 100.00', 'D 4426 21.00', 'C 401 121.00']);
    expect(proposal.effect?.taxEntries[0]).toMatchObject({
      code: 'S-21',
      direction: 'input',
      base: '100.00',
      amount: '21.00',
      deductible: '21.00',
      taxPeriod: '2026-10',
    });
    expect(proposal.rules.used).toEqual([{ id: 'ro.vat.rate/S/2025-08-01', status: 'extracted' }]);
    await s.post(await s.approve(proposal));
    expect(await balance(s, '401')).toEqual({ debit: '0.00', credit: '121.00' });
  });

  test('a sale books the receivable, revenue and output VAT', async () => {
    const s = await company();
    const document = await importInvoice(s, { number: 'V-1', direction: 'sale' });
    const proposal = await s.book('invoices.recognize', {
      documentId: document.id,
      account: '704',
    });
    expect(lines(proposal)).toEqual(['D 4111 121.00', 'C 704 100.00', 'C 4427 21.00']);
    expect(await balance(s, '4427')).toEqual({ debit: '0.00', credit: '21.00' });
  });

  test('a July supply invoiced in August with its date (BT-72) takes 19%, with VAT in July', async () => {
    // Codul fiscal art. 282 alin. (1) and 291 alin. (4): the supply's date gives the rate and the
    // exigibility; without it the issue date stands for it, and 19% is no longer in force.
    const s = await scenario({ year: 2025 });
    open.push(s);
    await s.invoke(s.owner, 'profile.record', {
      axis: 'vat.status',
      value: 'normal_vat',
      effectiveFrom: '2025-01-01',
      evidenceId: (await s.evidence('certificat-tva.pdf')).id,
    });
    const nineteen = {
      direction: 'sale' as const,
      date: '2025-08-05',
      rate: '19',
      tax: '19.00',
      gross: '119.00',
    };
    const dated = await importInvoice(s, {
      ...nineteen,
      number: 'V-07',
      deliveryDate: '2025-07-28',
    });
    const proposal = await s.propose('invoices.recognize', {
      documentId: dated.id,
      account: '704',
    });
    expect(codes(proposal)).toEqual([]);
    expect(proposal.effect?.taxEntries[0]).toMatchObject({ code: 'S-19', taxPeriod: '2025-07' });
    expect(proposal.rules.used).toEqual([{ id: 'ro.vat.rate/S/2024-01-01', status: 'extracted' }]);
    const undated = await importInvoice(s, { ...nineteen, number: 'V-08' });
    expect(
      codes(await s.propose('invoices.recognize', { documentId: undated.id, account: '704' })),
    ).toEqual(['VAT_RATE', 'SUPPLY_DATE_ASSUMED']);
  });

  test('VAT must match the rate in force and the company registration', async () => {
    const s = await company();
    const nineteen = await importInvoice(s, {
      number: 'V-19',
      direction: 'sale',
      rate: '19',
      tax: '19.00',
      gross: '119.00',
    });
    expect(
      codes(await s.propose('invoices.recognize', { documentId: nineteen.id, account: '704' })),
    ).toEqual(['VAT_RATE']);
    // The reduced rate in force posts once the reviewer confirms the supply qualifies for it.
    const eleven = await importInvoice(s, {
      number: 'F-11',
      rate: '11',
      tax: '11.00',
      gross: '111.00',
    });
    const reduced = await s.propose('invoices.recognize', {
      documentId: eleven.id,
      account: '628',
    });
    expect(reduced.issues.map((issue) => `${issue.code}/${issue.severity}`)).toEqual([
      'REDUCED_RATE/ack',
    ]);
    expect((await s.refused(s.approve(reduced)))?.code).toBeDefined();
    await s.post(await s.approve(reduced, s.reviewer, ['REDUCED_RATE']));
    const missing = await scenario();
    open.push(missing);
    const unknown = await importInvoice(missing, { number: 'F-2' });
    expect(
      codes(
        await missing.propose('invoices.recognize', { documentId: unknown.id, account: '628' }),
      ),
    ).toEqual(['DETERMINATION_MISSING']);
  });

  test('a non-VAT company cannot deduct and books the VAT into the expense', async () => {
    const s = await company('non_vat');
    const document = await importInvoice(s, { number: 'F-3' });
    expect(
      codes(
        await s.propose('invoices.recognize', {
          documentId: document.id,
          account: '628',
          deduction: 'full',
        }),
      ),
    ).toEqual(['DEDUCTION']);
    const other = await importInvoice(s, { number: 'F-4' });
    // Not stated, the deduction is what the company's VAT status gives: none.
    const third = await importInvoice(s, { number: 'F-5' });
    const unstated = await s.propose('invoices.recognize', {
      documentId: third.id,
      account: '628',
    });
    expect(codes(unstated)).toEqual([]);
    expect(lines(unstated)).toEqual(['D 628 121.00', 'C 401 121.00']);
    const proposal = await s.propose('invoices.recognize', {
      documentId: other.id,
      account: '628',
      deduction: 'none',
    });
    expect(lines(proposal)).toEqual(['D 628 121.00', 'C 401 121.00']);
    expect(proposal.effect?.taxEntries[0]).toMatchObject({ deductible: '0.00', booked: '0.00' });
  });

  test('a date past the reviewed rules is a visible gap, not a default', async () => {
    const s = await company();
    // The standard rate is reviewed through 30 June 2027.
    const document = await importInvoice(s, { number: 'F-2027', date: '2027-07-01' });
    const proposal = await s.propose('invoices.recognize', {
      documentId: document.id,
      account: '628',
    });
    expect(proposal.status).toBe('blocked');
    expect(proposal.issues[0]).toMatchObject({
      code: 'RULE_GAP',
      details: { reason: 'BEYOND_HORIZON', key: 'ro.vat.rate' },
    });
  });

  test('shadow books refuse rules nobody has interpreted yet', async () => {
    const s = await company();
    const { id: evidenceId } = await s.evidence('decizie.pdf');
    await s.invoke(s.owner, 'profile.record', {
      axis: 'books.assurance',
      value: 'shadow',
      effectiveFrom: '2026-01-01',
      evidenceId,
    });
    const document = await importInvoice(s, { number: 'F-5' });
    const proposal = await s.propose('invoices.recognize', {
      documentId: document.id,
      account: '628',
    });
    expect(proposal.issues[0]).toMatchObject({
      code: 'RULE_GAP',
      details: { reason: 'INSUFFICIENT_REVIEW', have: 'extracted', need: 'interpreted' },
    });
  });

  test('a document is recognized once, whichever treatment is tried', async () => {
    const s = await company();
    const document = await importInvoice(s, { number: 'F-6' });
    const first = await s.propose('invoices.recognize', {
      documentId: document.id,
      account: '628',
    });
    expect(
      (await s.propose('invoices.recognize', { documentId: document.id, account: '628' })).id,
    ).toBe(first.id);
    expect(
      (
        await s.refused(
          s.propose('invoices.recognize', { documentId: document.id, account: '627' }),
        )
      )?.code,
    ).toBe('SUBJECT_EXISTS');
  });
});

describe('invoices on several accounts and rates', () => {
  const mixed = {
    number: 'F-MIX',
    net: '1200.00',
    tax: '232.00',
    gross: '1432.00',
    taxes: [
      { rate: '21', net: '1000.00', tax: '210.00' },
      { rate: '11', net: '200.00', tax: '22.00' },
    ],
  };
  const vat = (proposal: ProposalView) =>
    proposal.effect?.taxEntries.map(
      (entry) =>
        `${entry.key} ${entry.code} ${entry.base}/${entry.amount} deducted ${entry.deductible} line ${entry.line ?? '-'}`,
    );

  test('each VAT category split over accounts, each part with its own deduction', async () => {
    const s = await company();
    const document = await importInvoice(s, mixed);
    const proposal = await s.propose('invoices.recognize', {
      documentId: document.id,
      allocations: [
        { account: '628', vat: 'S-21', amount: '700.00' },
        { account: '6022', vat: 'S-21', amount: '300.00' },
        // Protocol at the reduced rate, its VAT not deducted.
        { account: '623', vat: 'S-11', amount: '200.00', deduction: 'none' },
      ],
    });
    expect(lines(proposal)).toEqual([
      'D 628 700.00',
      'D 6022 300.00',
      'D 623 222.00',
      'D 4426 210.00',
      'C 401 1432.00',
    ]);
    expect(vat(proposal)).toEqual([
      'vat:S-21 S-21 1000.00/210.00 deducted 210.00 line 3',
      'vat:S-11 S-11 200.00/22.00 deducted 0.00 line -',
    ]);
    // The part on 6022 (fuel) names no car: the reviewer confirms it (art. 298).
    expect(proposal.issues.map((issue) => issue.code)).toContain('VEHICLE_UNNAMED');
    await s.post(await s.approve(proposal, s.reviewer, ['REDUCED_RATE', 'VEHICLE_UNNAMED']));
    expect(await balance(s, '401')).toEqual({ debit: '0.00', credit: '1432.00' });
  });

  test('a credit note on both rates reverses each part with its deduction', async () => {
    const s = await company();
    const document = await importInvoice(s, mixed);
    const original = await s.propose('invoices.recognize', {
      documentId: document.id,
      allocations: [
        { account: '628', vat: 'S-21', amount: '1000.00' },
        { account: '623', vat: 'S-11', amount: '200.00', deduction: 'none' },
      ],
    });
    await s.post(await s.approve(original, s.reviewer, ['REDUCED_RATE']));
    const note = await importInvoice(s, {
      number: 'CN-MIX',
      credit: true,
      originalNumber: 'F-MIX',
      net: '150.00',
      tax: '26.50',
      gross: '176.50',
      taxes: [
        { rate: '21', net: '100.00', tax: '21.00' },
        { rate: '11', net: '50.00', tax: '5.50' },
      ],
    });
    const credited = await s.propose('invoices.credit', {
      documentId: note.id,
      originalDocumentId: document.id,
      allocations: [
        { account: '628', vat: 'S-21', amount: '100.00' },
        { account: '623', vat: 'S-11', amount: '50.00', deduction: 'none' },
      ],
    });
    expect(lines(credited)).toEqual([
      'D 628 -100.00',
      'D 623 -55.50',
      'D 4426 -21.00',
      'C 401 -176.50',
    ]);
    expect(vat(credited)).toEqual([
      'vat:S-21 S-21 -100.00/-21.00 deducted -21.00 line 2',
      'vat:S-11 S-11 -50.00/-5.50 deducted 0.00 line -',
    ]);
    await s.post(await s.approve(credited, s.reviewer, ['REDUCED_RATE']));
    expect(await balance(s, '401')).toEqual({ debit: '0.00', credit: '1255.50' });
  });

  // F-MIX in euro of 1 April at 4.9900: 1,200.00 EUR = 5,988.00 lei (4,990.00 and 998.00), VAT
  // 232.00 EUR = 1,157.68 lei, split 1,047.90 / 109.78 by the euro VAT. CN-MIX of 20 April at
  // 5.0050 (17 April): 150.00 EUR = 750.75 lei of expense (500.50 and 250.25); its VAT 26.50 EUR at
  // F-MIX's 4.9900 = 132.235 → 132.24 (104.79 / 27.45 by the euro VAT), its base 150.00 × 4.99 =
  // 748.50 (499.00 / 249.50); the payable 176.50 EUR at 4.9900 = 880.735 → 880.74; 750.75 + 132.24
  // − 880.74 = 2.25 lost.
  test('in euro: the credit note’s parts in euro, each at the note’s rate, its VAT at the invoice’s', async () => {
    const s = await company();
    await importRates(s);
    const document = await importEuro(s, { ...mixed, date: '2026-04-01' }, '1157.68');
    const original = await s.propose('invoices.recognize', {
      documentId: document.id,
      allocations: [
        { account: '628', vat: 'S-21', amount: '1000.00' },
        { account: '623', vat: 'S-11', amount: '200.00', deduction: 'none' },
      ],
    });
    expect(rated(original)).toEqual([
      'D 628 4990.00 [EUR 1000.00 @ 4.9900]',
      'D 623 1107.78 [EUR 222.00 @ 4.9900]',
      'D 4426 1047.90 [EUR 210.00 @ 4.9900]',
      'C 401 7145.68 [EUR 1432.00 @ 4.9900]',
    ]);
    await s.post(await s.approve(original, s.reviewer, ['REDUCED_RATE']));
    const note = await importEuro(
      s,
      {
        number: 'CN-MIX',
        credit: true,
        originalNumber: 'F-MIX',
        date: '2026-04-20',
        net: '150.00',
        tax: '26.50',
        gross: '176.50',
        taxes: [
          { rate: '21', net: '100.00', tax: '21.00' },
          { rate: '11', net: '50.00', tax: '5.50' },
        ],
      },
      '132.24',
    );
    // Its parts are in euro: amounts in lei do not cover the categories.
    const inLei = await s.propose('invoices.credit', {
      documentId: note.id,
      originalDocumentId: document.id,
      allocations: [
        { account: '628', vat: 'S-21', amount: '500.50' },
        { account: '623', vat: 'S-11', amount: '250.25', deduction: 'none' },
      ],
    });
    expect(codes(inLei)).toContain('ALLOCATION');
    const credited = await s.revise('invoices.credit', inLei, {
      documentId: note.id,
      originalDocumentId: document.id,
      allocations: [
        { account: '628', vat: 'S-21', amount: '100.00' },
        { account: '623', vat: 'S-11', amount: '50.00', deduction: 'none' },
      ],
    });
    expect(codes(credited)).toEqual(['REDUCED_RATE']);
    expect(rated(credited)).toEqual([
      'D 628 -500.50 [EUR -100.00 @ 5.0050]',
      'D 623 -277.70 [EUR -55.50 @ 5.0050]',
      'D 4426 -104.79 [EUR -21.00 @ 4.9900]',
      'C 401 -880.74 [EUR -176.50 @ 4.9900]',
      'D 6651 2.25',
    ]);
    expect(vat(credited)).toEqual([
      'vat:S-21 S-21 -499.00/-104.79 deducted -104.79 line 2',
      'vat:S-11 S-11 -249.50/-27.45 deducted 0.00 line -',
    ]);
    await s.post(await s.approve(credited, s.reviewer, ['REDUCED_RATE']));
    expect(await balance(s, '401')).toEqual({ debit: '0.00', credit: '6264.94' });
  });

  test('one account takes every category; a sale collects VAT by rate', async () => {
    const s = await company();
    const purchase = await importInvoice(s, mixed);
    const single = await s.propose('invoices.recognize', {
      documentId: purchase.id,
      account: '628',
    });
    expect(lines(single)).toEqual([
      'D 628 1000.00',
      'D 628 200.00',
      'D 4426 210.00',
      'D 4426 22.00',
      'C 401 1432.00',
    ]);
    const sale = await importInvoice(s, { ...mixed, number: 'V-MIX', direction: 'sale' });
    const recognized = await s.propose('invoices.recognize', {
      documentId: sale.id,
      account: '704',
    });
    expect(lines(recognized)).toEqual([
      'D 4111 1432.00',
      'C 704 1000.00',
      'C 704 200.00',
      'C 4427 210.00',
      'C 4427 22.00',
    ]);
    expect(vat(recognized)).toEqual([
      'vat:S-21 S-21 1000.00/210.00 deducted 0.00 line 3',
      'vat:S-11 S-11 200.00/22.00 deducted 0.00 line 4',
    ]);
  });

  test('a car not used only for the business: half of its VAT deducted (Codul fiscal art. 298)', async () => {
    const s = await company();
    const fuel = await importInvoice(s, {
      number: 'F-FUEL',
      net: '200.00',
      tax: '42.00',
      gross: '242.00',
    });
    const proposal = await s.propose('invoices.recognize', {
      documentId: fuel.id,
      account: '6022',
      deduction: 'limited',
    });
    expect(lines(proposal)).toEqual(['D 6022 221.00', 'D 4426 21.00', 'C 401 242.00']);
    expect(vat(proposal)).toEqual(['vat S-21 200.00/42.00 deducted 21.00 line 1']);
    // A company outside VAT deducts nothing, limited or not.
    const outside = await company('non_vat');
    const other = await importInvoice(outside, {
      number: 'F-FUEL',
      net: '200.00',
      tax: '42.00',
      gross: '242.00',
    });
    expect(
      codes(
        await outside.propose('invoices.recognize', {
          documentId: other.id,
          account: '6022',
          deduction: 'limited',
        }),
      ),
    ).toEqual(['DEDUCTION']);
  });

  test('allocations must cover each category exactly, and keep assets apart from expenses', async () => {
    const s = await company();
    let attempt = 0;
    const propose = async (allocations: unknown[]) => {
      const document = await importInvoice(s, { ...mixed, number: `F-MIX-${++attempt}` });
      return s.propose('invoices.recognize', { documentId: document.id, allocations });
    };
    expect(
      codes(
        await propose([
          { account: '628', vat: 'S-21', amount: '900.00' },
          { account: '623', vat: 'S-11', amount: '200.00' },
        ]),
      ),
    ).toEqual(['REDUCED_RATE', 'ALLOCATION']);
    expect(
      codes(
        await propose([
          { account: '628', vat: 'S-21', amount: '1000.00' },
          { account: '623', vat: 'S-19', amount: '200.00' },
        ]),
      ),
    ).toEqual(['REDUCED_RATE', 'ALLOCATION', 'ALLOCATION']);
    expect(
      codes(
        await propose([
          { account: '2131', vat: 'S-21', amount: '1000.00' },
          { account: '623', vat: 'S-11', amount: '200.00' },
        ]),
      ),
    ).toEqual(['REDUCED_RATE', 'ACCOUNT_MIX']);
    expect(
      (
        await s.refused(
          s.propose('invoices.recognize', {
            documentId: (await importInvoice(s, { ...mixed, number: 'F-MIX-BOTH' })).id,
            account: '628',
            allocations: [{ account: '628', vat: 'S-21', amount: '1000.00' }],
          }),
        )
      )?.code,
    ).toBeDefined();
  });
});

describe('advances (419, 4091, 4092)', () => {
  const advanceOf = async (s: Scenario, kind: string) => {
    const [item] = await s.list<{ id: string; balance: string }>(s.owner, 'openItems.list', {
      kind,
    });
    return item!;
  };

  test('an advance invoiced to a customer, then deducted on the final invoice by a negative line', async () => {
    const s = await company();
    const advance = await importInvoice(s, {
      number: 'V-AV1',
      direction: 'sale',
      date: '2026-10-05',
      net: '3000.00',
      tax: '630.00',
      gross: '3630.00',
    });
    const advanced = await s.propose('invoices.recognize', {
      documentId: advance.id,
      allocations: [{ account: '419', vat: 'S-21', amount: '3000.00' }],
    });
    expect(lines(advanced)).toEqual(['D 4111 3630.00', 'C 419 3000.00', 'C 4427 630.00']);
    await s.post(await s.approve(advanced));
    const held = await advanceOf(s, 'advance.received');

    // The final invoice: 10,000 lei of services less the 3,000-lei advance, VAT on 7,000.
    const final = await importInvoice(s, {
      number: 'V-FIN',
      direction: 'sale',
      date: '2026-10-25',
      net: '7000.00',
      tax: '1470.00',
      gross: '8470.00',
      lines: [
        { rate: '21', net: '10000.00' },
        { rate: '21', net: '-3000.00', name: 'Avans încasat (V-AV1)' },
      ],
    });
    const propose = (amount: string, advance?: string) =>
      s.propose('invoices.recognize', {
        documentId: final.id,
        allocations: [
          { account: '704', vat: 'S-21', amount: '10000.00' },
          { account: '419', vat: 'S-21', amount, ...(advance ? { advance } : {}) },
        ],
      });
    const settled = await propose('-3000.00', held.id);
    expect(lines(settled)).toEqual([
      'D 4111 8470.00',
      'C 704 10000.00',
      'C 419 -3000.00',
      'C 4427 1470.00',
    ]);
    await s.post(await s.approve(settled));
    expect(await balance(s, '419')).toEqual({ debit: '0.00', credit: '0.00' });
    expect(await balance(s, '4427')).toEqual({ debit: '0.00', credit: '2100.00' });
    expect(await balance(s, '704')).toEqual({ debit: '0.00', credit: '10000.00' });
  });

  test('a supplier’s advance on 4092, settled by the final invoice', async () => {
    const s = await company();
    const advance = await importInvoice(s, {
      number: 'F-AV1',
      date: '2026-10-05',
      net: '1000.00',
      tax: '210.00',
      gross: '1210.00',
    });
    const paid = await s.propose('invoices.recognize', {
      documentId: advance.id,
      allocations: [{ account: '4092', vat: 'S-21', amount: '1000.00' }],
    });
    expect(lines(paid)).toEqual(['D 4092 1000.00', 'D 4426 210.00', 'C 401 1210.00']);
    await s.post(await s.approve(paid));
    const held = await advanceOf(s, 'advance.paid');
    const final = await importInvoice(s, {
      number: 'F-FIN',
      date: '2026-10-25',
      net: '4000.00',
      tax: '840.00',
      gross: '4840.00',
      // The negative line names no invoice; the document references the advance invoice alone
      // (BG-3), which identifies the one advance it deducts.
      originalNumber: 'F-AV1',
      originalDate: '2026-10-05',
      lines: [
        { rate: '21', net: '5000.00' },
        { rate: '21', net: '-1000.00', name: 'Avans plătit' },
      ],
    });
    const settled = await s.propose('invoices.recognize', {
      documentId: final.id,
      allocations: [
        { account: '628', vat: 'S-21', amount: '5000.00' },
        { account: '4092', vat: 'S-21', amount: '-1000.00', advance: held.id },
      ],
    });
    expect(lines(settled)).toEqual([
      'D 628 5000.00',
      'D 4092 -1000.00',
      'D 4426 840.00',
      'C 401 4840.00',
    ]);
    expect(settled.effect?.explanation.details).toMatchObject({
      advances: [{ deduction: 'line:2', advance: held.id, by: 'reference' }],
    });
    await s.post(await s.approve(settled));
    expect(await balance(s, '4092')).toEqual({ debit: '0.00', credit: '0.00' });
  });

  // Without a day from SPV, only a file added after the month raises the day of receipt.
  test('a file added after its month asks when the invoice was received', async () => {
    let now = Date.parse('2026-10-31T10:00:00Z');
    const s = await company('normal_vat', { clock: () => now, filesArrive: true });
    const invoice = (number: string) =>
      importInvoice(s, {
        number,
        date: '2026-10-20',
        net: '100.00',
        tax: '21.00',
        gross: '121.00',
      });
    const inTime = await invoice('F-IN-TIME');
    now = Date.parse('2026-11-03T10:00:00Z');
    const after = await invoice('F-AFTER');
    const propose = (documentId: string) =>
      s.propose('invoices.recognize', { documentId, account: '628' });
    expect(codes(await propose(inTime.id))).toEqual([]);
    const asking = await propose(after.id);
    expect(codes(asking)).toEqual(['HELD_DATE_ASSUMED']);
    expect(asking.effect?.taxEntries[0]?.taxPeriod).toBe('2026-10');
    const stated = await s.revise('invoices.recognize', asking, {
      documentId: after.id,
      account: '628',
      heldOn: '2026-11-02',
    });
    expect(codes(stated)).not.toContain('HELD_DATE_ASSUMED');
    expect(stated.effect?.taxEntries[0]?.taxPeriod).toBe('2026-11');
  });

  // A company outside VAT carries the VAT in cost: the advance is held with it, and the final
  // invoice takes the same amount off, so that 4092 closes and the expense holds all the VAT.
  test('an advance paid without deducting its VAT is held and settled with it', async () => {
    const s = await company('non_vat');
    const invoice = (number: string, net: string, tax: string, gross: string, deducted?: string) =>
      importInvoice(s, {
        number,
        date: number.startsWith('F-AVN') ? '2026-10-05' : '2026-10-25',
        net,
        tax,
        gross,
        ...(deducted
          ? {
              lines: [
                { rate: '21', net: '1000.00' },
                { rate: '21', net: `-${deducted}`, name: 'Avans achitat F-AVN' },
              ],
            }
          : {}),
      });
    const advance = await invoice('F-AVN', '333.33', '70.00', '403.33');
    const allocations = [{ account: '4092', vat: 'S-21', amount: '333.33', deduction: 'none' }];
    expect(
      codes(
        await s.propose('invoices.recognize', {
          documentId: advance.id,
          allocations: [{ ...allocations[0], deduction: 'limited' }],
        }),
      ),
    ).toContain('ADVANCE');
    const [proposal] = (await s.invoke<{ items: ProposalView[] }>(s.owner, 'proposals.list', {}))
      .items;
    const opened = await s.revise('invoices.recognize', proposal!, {
      documentId: advance.id,
      allocations,
    });
    expect(codes(opened)).toEqual([]);
    expect(lines(opened)).toEqual(['D 4092 403.33', 'C 401 403.33']);
    await s.post(await s.approve(opened));
    const held = await advanceOf(s, 'advance.paid');
    // 1,000.00 less 333.33 is 666.67, VAT 140.00 (210.00 on the whole).
    const final = await invoice('F-FINN', '666.67', '140.00', '806.67', '333.33');
    const booked = await s.book('invoices.recognize', {
      documentId: final.id,
      allocations: [
        { account: '628', vat: 'S-21', amount: '1000.00', deduction: 'none' },
        { account: '4092', vat: 'S-21', amount: '-333.33', deduction: 'none', advance: held.id },
      ],
    });
    expect(lines(booked)).toEqual(['D 628 1210.00', 'D 4092 -403.33', 'C 401 806.67']);
    expect(await balance(s, '4092')).toEqual({ debit: '0.00', credit: '0.00' });
  });

  // The advance and the final invoice hold the VAT the same way, or 4092 would keep it.
  test('an advance is settled the way its VAT was booked', async () => {
    const s = await company();
    const settle = async (number: string, held: 'full' | 'none', settled: 'full' | 'none') => {
      const advance = await importInvoice(s, {
        number,
        date: '2026-10-05',
        net: '1000.00',
        tax: '210.00',
        gross: '1210.00',
      });
      const before = await s.list<{ id: string }>(s.owner, 'openItems.list', {
        kind: 'advance.paid',
      });
      await s.book('invoices.recognize', {
        documentId: advance.id,
        allocations: [{ account: '4092', vat: 'S-21', amount: '1000.00', deduction: held }],
      });
      const opened = (
        await s.list<{ id: string }>(s.owner, 'openItems.list', { kind: 'advance.paid' })
      ).find((item) => !before.some((earlier) => earlier.id === item.id))!;
      const final = await importInvoice(s, {
        number: `${number}-FIN`,
        date: '2026-10-25',
        net: '2000.00',
        tax: '420.00',
        gross: '2420.00',
        lines: [
          { rate: '21', net: '3000.00' },
          { rate: '21', net: '-1000.00', name: `Avans achitat ${number}` },
        ],
      });
      return s.propose('invoices.recognize', {
        documentId: final.id,
        allocations: [
          { account: '628', vat: 'S-21', amount: '3000.00', deduction: settled },
          {
            account: '4092',
            vat: 'S-21',
            amount: '-1000.00',
            deduction: settled,
            advance: opened.id,
          },
        ],
      });
    };
    expect(codes(await settle('F-AVA', 'none', 'full'))).toContain('ADVANCE');
    expect(codes(await settle('F-AVB', 'full', 'none'))).toContain('ADVANCE');
    expect(lines(await settle('F-AVC', 'none', 'none'))).toEqual([
      'D 628 3630.00',
      'D 4092 -1210.00',
      'C 401 2420.00',
    ]);
  });

  test('a negative part settles a named advance of the partner, and never more than it holds', async () => {
    const s = await company();
    const advance = await importInvoice(s, {
      number: 'V-AV2',
      direction: 'sale',
      date: '2026-10-05',
      net: '3000.00',
      tax: '630.00',
      gross: '3630.00',
    });
    await s.book('invoices.recognize', {
      documentId: advance.id,
      allocations: [{ account: '419', vat: 'S-21', amount: '3000.00' }],
    });
    const held = await advanceOf(s, 'advance.received');
    let attempt = 0;
    const final = async (allocations: unknown[]) => {
      const document = await importInvoice(s, {
        number: `V-FIN-${++attempt}`,
        direction: 'sale',
        date: '2026-10-25',
        net: '6000.00',
        tax: '1260.00',
        gross: '7260.00',
        lines: [
          { rate: '21', net: '10000.00' },
          { rate: '21', net: '-4000.00', name: 'Avans încasat V-AV2' },
        ],
      });
      return s.propose('invoices.recognize', { documentId: document.id, allocations });
    };
    // Without the advance it settles.
    expect(
      codes(
        await final([
          { account: '704', vat: 'S-21', amount: '10000.00' },
          { account: '419', vat: 'S-21', amount: '-4000.00' },
        ]),
      ),
    ).toEqual(['ADVANCE']);
    // A negative amount anywhere but an advance, while the line deducts one.
    expect(
      codes(
        await final([
          { account: '704', vat: 'S-21', amount: '10000.00' },
          { account: '708', vat: 'S-21', amount: '-4000.00' },
        ]),
      ),
    ).toEqual(['ALLOCATION', 'ADVANCE_DEDUCTION']);
    // 4,000 lei against an advance of 3,000: the advance would turn over.
    const over = await final([
      { account: '704', vat: 'S-21', amount: '10000.00' },
      { account: '419', vat: 'S-21', amount: '-4000.00', advance: held.id },
    ]);
    expect(codes(over)).toEqual(['OPEN_ITEM_REVERSED']);
  });

  // The final invoice writes the advance as an allowance (BG-20) whose reason names its invoice:
  // 10,000 lei of lines less 3,000, VAT on 7,000. The allowance settles the advance like the
  // negative line does, and is never booked as a price reduction on 704.
  test('an allowance whose reason names the advance invoice settles it, closing 419 and 4092', async () => {
    const s = await company();
    const book = async (direction: 'sale' | 'purchase', prefix: string, account: string) => {
      const advance = await importInvoice(s, {
        number: `${prefix}-AV3`,
        direction,
        date: '2026-10-05',
        net: '3000.00',
        tax: '630.00',
        gross: '3630.00',
      });
      await s.book('invoices.recognize', {
        documentId: advance.id,
        allocations: [{ account, vat: 'S-21', amount: '3000.00' }],
      });
      const held = await advanceOf(s, direction === 'sale' ? 'advance.received' : 'advance.paid');
      const final = await importInvoice(s, {
        number: `${prefix}-FIN3`,
        direction,
        date: '2026-10-25',
        lineNet: '10000.00',
        net: '7000.00',
        tax: '1470.00',
        gross: '8470.00',
        lines: [{ rate: '21', net: '10000.00' }],
        allowances: [
          { rate: '21', amount: '3000.00', reason: `Avans încasat cu factura ${prefix}-AV3` },
        ],
      });
      return { held, final };
    };
    const sale = await book('sale', 'V', '419');
    // On one account the allowance would reduce the revenue and leave 419 open: refused.
    const single = await s.propose('invoices.recognize', {
      documentId: sale.final.id,
      account: '704',
    });
    expect(codes(single)).toEqual(['ADVANCE_DEDUCTION']);
    const settled = await s.revise('invoices.recognize', single, {
      documentId: sale.final.id,
      allocations: [
        { account: '704', vat: 'S-21', amount: '10000.00' },
        { account: '419', vat: 'S-21', amount: '-3000.00', advance: sale.held.id },
      ],
    });
    expect(codes(settled)).toEqual([]);
    expect(lines(settled)).toEqual([
      'D 4111 8470.00',
      'C 704 10000.00',
      'C 419 -3000.00',
      'C 4427 1470.00',
    ]);
    expect(settled.effect?.explanation.details).toMatchObject({
      advances: [{ deduction: 'allowance:1', advance: sale.held.id, by: 'number' }],
    });
    await s.post(await s.approve(settled));
    expect(await balance(s, '419')).toEqual({ debit: '0.00', credit: '0.00' });

    const purchase = await book('purchase', 'F', '4092');
    const paid = await s.book('invoices.recognize', {
      documentId: purchase.final.id,
      allocations: [
        { account: '628', vat: 'S-21', amount: '10000.00' },
        { account: '4092', vat: 'S-21', amount: '-3000.00', advance: purchase.held.id },
      ],
    });
    expect(lines(paid)).toEqual([
      'D 628 10000.00',
      'D 4092 -3000.00',
      'D 4426 1470.00',
      'C 401 8470.00',
    ]);
    expect(await balance(s, '4092')).toEqual({ debit: '0.00', credit: '0.00' });
  });

  test('a deduction that does not name its advance invoice is a question, which the answer settles', async () => {
    const s = await company();
    const advance = await importInvoice(s, {
      number: 'V-AV4',
      direction: 'sale',
      date: '2026-10-05',
      net: '3000.00',
      tax: '630.00',
      gross: '3630.00',
    });
    await s.book('invoices.recognize', {
      documentId: advance.id,
      allocations: [{ account: '419', vat: 'S-21', amount: '3000.00' }],
    });
    // The customer holds another advance, which the question offers too.
    const earlier = await importInvoice(s, {
      number: 'V-AV5',
      direction: 'sale',
      date: '2026-10-01',
      net: '3000.00',
      tax: '630.00',
      gross: '3630.00',
    });
    await s.book('invoices.recognize', {
      documentId: earlier.id,
      allocations: [{ account: '419', vat: 'S-21', amount: '3000.00' }],
    });
    const advances = await s.list<{ id: string; document: string | null }>(
      s.owner,
      'openItems.list',
      { kind: 'advance.received' },
    );
    const held = advances.find((item) => item.document === 'V-AV4')!;
    const other = advances.find((item) => item.document === 'V-AV5')!;
    const final = await importInvoice(s, {
      number: 'V-FIN4',
      direction: 'sale',
      date: '2026-10-25',
      net: '7000.00',
      tax: '1470.00',
      gross: '8470.00',
      lines: [
        { rate: '21', net: '10000.00' },
        { rate: '21', net: '-3000.00', name: 'Avans încasat' },
      ],
    });
    const input = (advance: string) => ({
      documentId: final.id,
      allocations: [
        { account: '704', vat: 'S-21', amount: '10000.00' },
        { account: '419', vat: 'S-21', amount: '-3000.00', advance },
      ],
    });
    // The input names V-AV5's advance; the answer will name V-AV4's.
    const asking = await s.propose('invoices.recognize', input(other.id));
    expect(codes(asking)).toEqual(['ADVANCE_UNIDENTIFIED']);
    const question = (asking.issues[0]!.details as { question: Record<string, unknown> })
      .question as {
      kind: string;
      subject: { kind: string; id: string };
      params: { question: string; options: { value: string; label: string }[] };
    };
    expect(question).toMatchObject({ kind: 'choice', subject: { kind: 'document', id: final.id } });
    // Worded without the advance the input names, so that the answer outlives the revision.
    expect(question.params.question).toBe(
      'Factura V-FIN4: linia 2 („Avans încasat”), de 3000.00 lei, regularizează un avans, dar nu menționează factura de avans. Ce avans regularizează?',
    );
    expect(question.params.options).toEqual([
      {
        value: other.id,
        label: 'Avansul din factura V-AV5, de 3000.00 lei, în contul 419, din 2026-10-01',
      },
      {
        value: held.id,
        label: 'Avansul din factura V-AV4, de 3000.00 lei, în contul 419, din 2026-10-05',
      },
      { value: 'none', label: 'Niciunul dintre aceste avansuri' },
    ]);
    const asked = await s.invoke<{ id: string }>(s.owner, 'questions.ask', question);
    await s.invoke(s.owner, 'questions.answer', {
      questionId: asked.id,
      value: { value: held.id },
    });
    const revise = (proposal: ProposalView, advance: string) =>
      s.invoke<ProposalView>(s.owner, 'proposals.revise', {
        proposalId: proposal.id,
        version: proposal.version,
        input: input(advance),
        basis: { answers: [asked.id] },
      });
    // The answer names another advance than the input: the input is revised to it.
    const elsewhere = await revise(asking, other.id);
    expect(codes(elsewhere)).toEqual(['ADVANCE_REFERENCE']);
    const settled = await revise(elsewhere, held.id);
    expect(codes(settled)).toEqual([]);
    expect(settled.effect?.explanation.details).toMatchObject({
      advances: [{ deduction: 'line:2', advance: held.id, by: 'answer' }],
    });
    await s.post(await s.approve(settled));
    // V-AV4's advance is settled; V-AV5's stays open.
    expect(await balance(s, '419')).toEqual({ debit: '0.00', credit: '3000.00' });
  });

  // An advance received in cash (a receipt, no invoice) and one invoiced, V-AV7: the question
  // lists both, each by what the books know of it, whichever the input names.
  test('the question lists every open advance of the partner, those without an invoice too', async () => {
    const s = await company();
    const invoiced = await importInvoice(s, {
      number: 'V-AV7',
      direction: 'sale',
      date: '2026-10-01',
      net: '1000.00',
      tax: '210.00',
      gross: '1210.00',
    });
    await s.book('invoices.recognize', {
      documentId: invoiced.id,
      allocations: [{ account: '419', vat: 'S-21', amount: '1000.00' }],
    });
    const final = await importInvoice(s, {
      number: 'V-FIN6',
      direction: 'sale',
      date: '2026-10-25',
      net: '4500.00',
      tax: '945.00',
      gross: '5445.00',
      lines: [
        { rate: '21', net: '5000.00' },
        // Settled by the part, whatever the line's name says.
        { rate: '21', net: '-500.00', name: 'Plată anticipată' },
      ],
    });
    await s.book(
      'ledger.general',
      journal(
        (await s.evidence('chitanta-avans.pdf')).id,
        [
          { account: '5311', side: 'D', amount: '500.00' },
          { account: '419', side: 'C', amount: '500.00', newItem: 'avans' },
        ],
        {
          date: '2026-10-03',
          reference: 'CH-8',
          newItems: [{ ref: 'avans', partyId: final.partyId }],
        },
      ),
    );
    const advances = await s.list<{ id: string; document: string | null }>(
      s.owner,
      'openItems.list',
      { kind: 'advance.received' },
    );
    const cash = advances.find((item) => item.document === null)!;
    const other = advances.find((item) => item.document === 'V-AV7')!;
    const input = {
      documentId: final.id,
      allocations: [
        { account: '704', vat: 'S-21', amount: '5000.00' },
        { account: '419', vat: 'S-21', amount: '-500.00', advance: cash.id },
      ],
    };
    const asking = await s.propose('invoices.recognize', input);
    expect(codes(asking)).toEqual(['ADVANCE_UNIDENTIFIED']);
    const question = (asking.issues[0]!.details as { question: Record<string, unknown> })
      .question as { params: { options: { value: string; label: string }[] } };
    expect(question.params.options).toEqual([
      {
        value: other.id,
        label: 'Avansul din factura V-AV7, de 1000.00 lei, în contul 419, din 2026-10-01',
      },
      { value: cash.id, label: 'Avansul de 500.00 lei, în contul 419, din 2026-10-03' },
      { value: 'none', label: 'Niciunul dintre aceste avansuri' },
    ]);
    const asked = await s.invoke<{ id: string }>(s.owner, 'questions.ask', question);
    await s.invoke(s.owner, 'questions.answer', {
      questionId: asked.id,
      value: { value: cash.id },
    });
    const settled = await s.invoke<ProposalView>(s.owner, 'proposals.revise', {
      proposalId: asking.id,
      version: asking.version,
      input,
      basis: { answers: [asked.id] },
    });
    expect(codes(settled)).toEqual([]);
    await s.post(await s.approve(settled));
    expect(await balance(s, '419')).toEqual({ debit: '0.00', credit: '1000.00' });
  });

  // One line deducts two advances, V-A1 (2,000 lei) and V-A2 (1,000), naming both invoices; the
  // input books a part on each.
  test('one line deducting two advances is booked by a part on each, closing 419', async () => {
    const s = await company();
    for (const [number, net, tax, gross] of [
      ['V-A1', '2000.00', '420.00', '2420.00'],
      ['V-A2', '1000.00', '210.00', '1210.00'],
    ] as const) {
      const advance = await importInvoice(s, {
        number,
        direction: 'sale',
        date: '2026-10-05',
        net,
        tax,
        gross,
      });
      await s.book('invoices.recognize', {
        documentId: advance.id,
        allocations: [{ account: '419', vat: 'S-21', amount: net }],
      });
    }
    const advances = await s.list<{ id: string; document: string | null }>(
      s.owner,
      'openItems.list',
      { kind: 'advance.received' },
    );
    const held = ['V-A1', 'V-A2'].map(
      (number) => advances.find((item) => item.document === number)!.id,
    );
    const final = await importInvoice(s, {
      number: 'V-FIN5',
      direction: 'sale',
      date: '2026-10-25',
      net: '2000.00',
      tax: '420.00',
      gross: '2420.00',
      lines: [
        { rate: '21', net: '5000.00' },
        { rate: '21', net: '-3000.00', name: 'Avans încasat cu facturile V-A1 și V-A2' },
      ],
    });
    const settled = await s.propose('invoices.recognize', {
      documentId: final.id,
      allocations: [
        { account: '704', vat: 'S-21', amount: '5000.00' },
        { account: '419', vat: 'S-21', amount: '-2000.00', advance: held[0] },
        { account: '419', vat: 'S-21', amount: '-1000.00', advance: held[1] },
      ],
    });
    expect(codes(settled)).toEqual([]);
    expect(lines(settled)).toEqual([
      'D 4111 2420.00',
      'C 704 5000.00',
      'C 419 -2000.00',
      'C 419 -1000.00',
      'C 4427 420.00',
    ]);
    expect(settled.effect?.explanation.details).toMatchObject({
      advances: [
        { deduction: 'line:2', advance: held[0], by: 'number' },
        { deduction: 'line:2', advance: held[1], by: 'number' },
      ],
    });
    await s.post(await s.approve(settled));
    expect(await balance(s, '419')).toEqual({ debit: '0.00', credit: '0.00' });
  });

  describe('a deduction whose parts the document does not identify', () => {
    // An advance invoiced to the customer on `date`, booked on 419; its open item's id.
    const advanceFor = async (s: Scenario, number: string, net: string, date = '2026-10-05') => {
      // Whole lei only, so that the arithmetic is exact.
      const tax = Number(net) * 0.21;
      const advance = await importInvoice(s, {
        number,
        direction: 'sale',
        date,
        net,
        tax: tax.toFixed(2),
        gross: (Number(net) + tax).toFixed(2),
      });
      await s.book('invoices.recognize', {
        documentId: advance.id,
        allocations: [{ account: '419', vat: 'S-21', amount: net }],
      });
      const items = await s.list<{ id: string; document: string | null }>(
        s.owner,
        'openItems.list',
        { kind: 'advance.received' },
      );
      return items.find((item) => item.document === number)!.id;
    };
    const finalWith = (s: Scenario, number: string, deductions: [string, string][]) => {
      const net = deductions.reduce((sum, [amount]) => sum + Number(amount), 10000);
      const tax = net * 0.21;
      return importInvoice(s, {
        number,
        direction: 'sale',
        date: '2026-10-25',
        net: net.toFixed(2),
        tax: tax.toFixed(2),
        gross: (net + tax).toFixed(2),
        lines: [
          { rate: '21', net: '10000.00' },
          ...deductions.map(([net, name]) => ({ rate: '21', net, name })),
        ],
      });
    };
    const inputFor = (documentId: string, parts: [string, string][]) => ({
      documentId,
      allocations: [
        { account: '704', vat: 'S-21', amount: '10000.00' },
        ...parts.map(([amount, advance]) => ({ account: '419', vat: 'S-21', amount, advance })),
      ],
    });
    type Asked = { question: string; options: { value: string; label: string }[] };
    const questions = (proposal: ProposalView) =>
      proposal.issues.map(
        (issue) => (issue.details as { question: { params: Asked } }).question.params,
      );
    // Asks each question the proposal raises and answers it with the value at its place.
    const answer = async (s: Scenario, proposal: ProposalView, values: string[]) => {
      const ids: string[] = [];
      for (const [at, issue] of proposal.issues.entries()) {
        const question = (issue.details as { question: unknown }).question;
        const asked = await s.invoke<{ id: string }>(s.owner, 'questions.ask', question);
        await s.invoke(s.owner, 'questions.answer', {
          questionId: asked.id,
          value: { value: values[at] },
        });
        ids.push(asked.id);
      }
      return ids;
    };
    const revise = (
      s: Scenario,
      proposal: ProposalView,
      input: Record<string, unknown>,
      answers: string[],
    ) =>
      s.invoke<ProposalView>(s.owner, 'proposals.revise', {
        proposalId: proposal.id,
        version: proposal.version,
        input,
        basis: { answers },
      });
    const label = (number: string, amount: string, date = '2026-10-05') =>
      `Avansul din factura ${number}, de ${amount} lei, în contul 419, din ${date}`;
    const none = { value: 'none', label: 'Niciunul dintre aceste avansuri' };

    // V-A1 holds 2,000 lei, V-A2 1,000; the line names V-A1 only, whose part settles it in full.
    test('a part the line does not name is asked about, and the answer ties the set', async () => {
      const s = await company();
      const a1 = await advanceFor(s, 'V-A1', '2000.00');
      const a2 = await advanceFor(s, 'V-A2', '1000.00');
      const final = await finalWith(s, 'V-FIN7', [['-3000.00', 'Avans încasat cu factura V-A1']]);
      const input = inputFor(final.id, [
        ['-2000.00', a1],
        ['-1000.00', a2],
      ]);
      const asking = await s.propose('invoices.recognize', input);
      expect(codes(asking)).toEqual(['ADVANCE_UNIDENTIFIED']);
      expect(questions(asking)).toEqual([
        {
          question:
            'Factura V-FIN7: linia 2 („Avans încasat cu factura V-A1”), de 3000.00 lei, regularizează mai multe avansuri, dar documentul nu arată ce avans regularizează partea de 1000.00 lei din repartizare. Ce avans regularizează această parte?',
          options: [{ value: a2, label: label('V-A2', '1000.00') }, none],
        },
      ]);
      const settled = await revise(s, asking, input, await answer(s, asking, [a2]));
      expect(codes(settled)).toEqual([]);
      expect(settled.effect?.explanation.details).toMatchObject({
        advances: [
          { deduction: 'line:2', advance: a1, by: 'number' },
          { deduction: 'line:2', advance: a2, by: 'answer' },
        ],
      });
      await s.post(await s.approve(settled));
      expect(await balance(s, '419')).toEqual({ debit: '0.00', credit: '0.00' });
    });

    // The line names neither: each part is a question offering the advances that cover it.
    test('a line that names no advance asks about each part', async () => {
      const s = await company();
      const a1 = await advanceFor(s, 'V-A1', '2000.00', '2026-10-04');
      const a2 = await advanceFor(s, 'V-A2', '1000.00');
      const final = await finalWith(s, 'V-FIN8', [['-3000.00', 'Avans încasat']]);
      const input = inputFor(final.id, [
        ['-2000.00', a1],
        ['-1000.00', a2],
      ]);
      const asking = await s.propose('invoices.recognize', input);
      expect(codes(asking)).toEqual(['ADVANCE_UNIDENTIFIED', 'ADVANCE_UNIDENTIFIED']);
      const asked = (amount: string) =>
        `Factura V-FIN8: linia 2 („Avans încasat”), de 3000.00 lei, regularizează mai multe avansuri, dar documentul nu arată ce avans regularizează partea de ${amount} lei din repartizare. Ce avans regularizează această parte?`;
      expect(questions(asking)).toEqual([
        {
          question: asked('2000.00'),
          options: [{ value: a1, label: label('V-A1', '2000.00', '2026-10-04') }, none],
        },
        {
          question: asked('1000.00'),
          options: [
            { value: a1, label: label('V-A1', '2000.00', '2026-10-04') },
            { value: a2, label: label('V-A2', '1000.00') },
            none,
          ],
        },
      ]);
      // No message asks for the document to change: it is an issued e-Factura.
      expect(asking.issues.map((issue) => issue.message).join(' ')).not.toContain('menționați');
      const settled = await revise(s, asking, input, await answer(s, asking, [a1, a2]));
      expect(codes(settled)).toEqual([]);
      expect(settled.effect?.explanation.details).toMatchObject({
        advances: [
          { advance: a1, by: 'answer' },
          { advance: a2, by: 'answer' },
        ],
      });
      await s.post(await s.approve(settled));
      expect(await balance(s, '419')).toEqual({ debit: '0.00', credit: '0.00' });
    });

    // V-A1 and V-A2 hold 1,000 lei each; line 3 names V-A2 and is tied to it first, so the
    // question for line 2 no longer offers it.
    test('the question leaves out an advance the invoice already settles in full', async () => {
      const s = await company();
      const a1 = await advanceFor(s, 'V-A1', '1000.00', '2026-10-04');
      const a2 = await advanceFor(s, 'V-A2', '1000.00');
      const final = await finalWith(s, 'V-FIN9', [
        ['-1000.00', 'Avans'],
        ['-1000.00', 'Avans V-A2'],
      ]);
      const input = inputFor(final.id, [
        ['-1000.00', a2],
        ['-1000.00', a1],
      ]);
      const asking = await s.propose('invoices.recognize', input);
      expect(codes(asking)).toEqual(['ADVANCE_UNIDENTIFIED']);
      expect(questions(asking)[0]!.options).toEqual([
        { value: a1, label: label('V-A1', '1000.00', '2026-10-04') },
        { value: 'none', label: 'Niciunul dintre aceste avansuri' },
      ]);
      const settled = await revise(s, asking, input, await answer(s, asking, [a1]));
      expect(codes(settled)).toEqual([]);
      expect(settled.effect?.explanation.details).toMatchObject({
        advances: [
          { deduction: 'line:3', advance: a2, by: 'number' },
          { deduction: 'line:2', advance: a1, by: 'answer' },
        ],
      });
      await s.post(await s.approve(settled));
      expect(await balance(s, '419')).toEqual({ debit: '0.00', credit: '0.00' });
    });

    // V-A1 and V-A2 hold 2,000 lei each and the line names both; 1,000 settles V-A1 only in part,
    // so which advance it settles is asked, not taken from the names.
    test('a set naming both advances is tied by number only when it settles each in full', async () => {
      const s = await company();
      const a1 = await advanceFor(s, 'V-A1', '2000.00', '2026-10-04');
      const a2 = await advanceFor(s, 'V-A2', '2000.00');
      const final = await finalWith(s, 'V-FIN10', [
        ['-3000.00', 'Avans încasat cu facturile V-A1 și V-A2'],
      ]);
      const input = inputFor(final.id, [
        ['-1000.00', a1],
        ['-2000.00', a2],
      ]);
      const asking = await s.propose('invoices.recognize', input);
      expect(codes(asking)).toEqual(['ADVANCE_UNIDENTIFIED']);
      expect(questions(asking)[0]!.options).toEqual([
        { value: a1, label: label('V-A1', '2000.00', '2026-10-04') },
        none,
      ]);
      const settled = await revise(s, asking, input, await answer(s, asking, [a1]));
      expect(codes(settled)).toEqual([]);
      expect(settled.effect?.explanation.details).toMatchObject({
        advances: [
          { advance: a1, by: 'answer' },
          { advance: a2, by: 'number' },
        ],
      });
      await s.post(await s.approve(settled));
      // V-A1 keeps 1,000 lei.
      expect(await balance(s, '419')).toEqual({ debit: '0.00', credit: '1000.00' });
    });

    // V-A1 holds 1,000 lei and line 2 settles it in full; line 3 deducts 500 more.
    const settledFirst = async (s: Scenario, name: string) => {
      const a1 = await advanceFor(s, 'V-A1', '1000.00');
      const final = await finalWith(s, 'V-FIN12', [
        ['-1000.00', 'Avans V-A1'],
        ['-500.00', name],
      ]);
      const input = {
        documentId: final.id,
        allocations: [
          { account: '704', vat: 'S-21', amount: '9500.00' },
          { account: '419', vat: 'S-21', amount: '-1000.00', advance: a1 },
        ],
      };
      return { input, proposal: await s.propose('invoices.recognize', input) };
    };

    test('with every open advance settled, a line speaking of one is asked, not taken for a discount', async () => {
      const s = await company();
      const { input, proposal } = await settledFirst(s, 'Avans');
      expect(codes(proposal)).toEqual(['ADVANCE_UNIDENTIFIED']);
      expect(questions(proposal)[0]!.options).toEqual([
        { value: 'advance', label: 'Da, regularizează un avans' },
        { value: 'none', label: 'Nu, este o reducere de preț' },
      ]);
      // «Yes»: there is no advance left to settle until its invoice is booked.
      const yes = await answer(s, proposal, ['advance']);
      const waiting = await revise(s, proposal, input, yes);
      expect(waiting.issues.map((issue) => [issue.code, issue.message])).toEqual([
        [
          'ADVANCE_DEDUCTION',
          'Potrivit răspunsului, linia 3 („Avans”) regularizează un avans, dar această factură regularizează deja integral singurul avans deschis al partenerului în contul 419: înregistrați mai întâi factura de avans.',
        ],
      ]);
      // «No», answered later: a discount.
      const no = await answer(s, proposal, ['none']);
      const settled = await revise(s, waiting, input, [...yes, ...no]);
      expect(codes(settled)).toEqual([]);
      expect(lines(settled)).toEqual([
        'D 4111 10285.00',
        'C 704 9500.00',
        'C 419 -1000.00',
        'C 4427 1785.00',
      ]);
      await s.post(await s.approve(settled));
      expect(await balance(s, '419')).toEqual({ debit: '0.00', credit: '0.00' });
    });

    test('a line naming an advance the invoice already settles in full says so', async () => {
      const s = await company();
      const { proposal } = await settledFirst(s, 'Rest avans V-A1');
      expect(proposal.issues.map((issue) => [issue.code, issue.message])).toEqual([
        [
          'ADVANCE_DEDUCTION',
          'Linia 3 („Rest avans V-A1”), de 500.00 lei, regularizează avansul din factura V-A1, dar această factură regularizează deja integral avansul, de 1000.00 lei.',
        ],
      ]);
    });

    test('past 19 open advances and none covering the deduction, the refusal says so', async () => {
      const s = await company();
      for (let at = 0; at < 20; at += 1)
        await advanceFor(s, `V-S${String(at).padStart(2, '0')}`, '100.00');
      const final = await finalWith(s, 'V-FIN11', [['-3000.00', 'Avans încasat']]);
      const [first] = await s.list<{ id: string }>(s.owner, 'openItems.list', {
        kind: 'advance.received',
      });
      const refused = await s.propose(
        'invoices.recognize',
        inputFor(final.id, [['-3000.00', first!.id]]),
      );
      expect(refused.issues.map((issue) => [issue.code, issue.message])).toEqual([
        [
          'ADVANCE_UNIDENTIFIED',
          'Linia 2 („Avans încasat”) regularizează un avans, dar nu menționează factura de avans, iar niciunul dintre cele 20 de avansuri deschise ale partenerului în contul 419 nu acoperă 3000.00 lei.',
        ],
      ]);
    }, 120_000);
  });

  /** Answers the question a proposal asks, and proposes it again with the answer. */
  const answered = async (s: Scenario, asking: ProposalView, input: object, value: string) => {
    const { question } = asking.issues.at(-1)!.details as { question: Record<string, unknown> };
    const asked = await s.invoke<{ id: string }>(s.owner, 'questions.ask', question);
    await s.invoke(s.owner, 'questions.answer', { questionId: asked.id, value: { value } });
    const earlier = asking.basis?.answers.map((answer) => answer.questionId) ?? [];
    return s.invoke<ProposalView>(s.owner, 'proposals.revise', {
      proposalId: asking.id,
      version: asking.version,
      input,
      basis: { answers: [...earlier, asked.id] },
    });
  };

  // 1,000 less 50 for paying early, VAT on 950: the words fit a price agreed for paying in
  // advance (one net amount, OMFP 1802/2014 pct. 76) and a discount for paying before the due
  // date (667 or 767, pct. 77), so a person says which.
  test('a discount for paying early is a trade or a financial one, as a person answers', async () => {
    const s = await company();
    const discounted = async (number: string, direction: 'sale' | 'purchase') => ({
      documentId: (
        await importInvoice(s, {
          number,
          direction,
          date: '2026-10-25',
          lineNet: '1000.00',
          net: '950.00',
          tax: '199.50',
          gross: '1149.50',
          lines: [{ rate: '21', net: '1000.00' }],
          allowances: [{ rate: '21', amount: '50.00', reason: 'Scont pentru plata anticipată' }],
        })
      ).id,
    });
    const sale = { ...(await discounted('V-SC1', 'sale')), account: '704' };
    const asking = await s.propose('invoices.recognize', sale);
    expect(codes(asking)).toEqual(['DISCOUNT_KIND']);
    expect(asking.issues[0]!.message).toBe(
      'Factura V-SC1: reducerea „Scont pentru plata anticipată”, de 50.00 lei, este un scont pentru plata înainte de scadență sau o reducere comercială, adică un preț mai mic convenit între părți?',
    );
    const financial = await answered(s, asking, sale, 'financial');
    expect(codes(financial)).toEqual([]);
    expect(lines(financial)).toEqual([
      'D 4111 1149.50',
      'C 704 1000.00',
      'D 667 50.00',
      'C 4427 199.50',
    ]);
    expect(financial.effect?.taxEntries[0]).toMatchObject({ base: '950.00', amount: '199.50' });
    await s.post(await s.approve(financial));

    const cost = { ...(await discounted('F-SC1', 'purchase')), account: '628' };
    const bought = await answered(
      s,
      await s.propose('invoices.recognize', cost),
      cost,
      'financial',
    );
    expect(lines(bought)).toEqual([
      'D 628 1000.00',
      'C 767 50.00',
      'D 4426 199.50',
      'C 401 1149.50',
    ]);
    // Split over accounts, the discount is a part of its own, and must be the one answered.
    const { documentId } = await discounted('F-SC2', 'purchase');
    const split = (discount: string, price: string) => ({
      documentId,
      allocations: [
        { account: '628', vat: 'S-21', amount: price, deduction: 'none' },
        ...(discount === '0' ? [] : [{ account: '767', vat: 'S-21', amount: discount }]),
      ],
    });
    const first = await s.propose('invoices.recognize', split('0', '950.00'));
    expect(codes(first)).toEqual(['DISCOUNT_KIND']);
    const refused = await answered(s, first, split('0', '950.00'), 'financial');
    expect(refused.issues.map((issue) => [issue.severity, issue.code])).toEqual([
      ['block', 'DISCOUNT_KIND'],
    ]);
    const kept = await s.revise('invoices.recognize', refused, split('-50.00', '1000.00'));
    // The VAT not deducted stays in the cost, none of it in 767.
    expect(lines(kept)).toEqual(['D 628 1199.50', 'C 767 50.00', 'C 401 1149.50']);
    // Two costs that deduct differently bear 119.70 and 79.80 of it, by their prices.
    const mixed = await s.revise('invoices.recognize', kept, {
      documentId,
      allocations: [
        { account: '628', vat: 'S-21', amount: '600.00', deduction: 'none' },
        { account: '623', vat: 'S-21', amount: '400.00' },
        { account: '767', vat: 'S-21', amount: '-50.00' },
      ],
    });
    expect(lines(mixed)).toEqual([
      'D 628 719.70',
      'D 623 400.00',
      'C 767 50.00',
      'D 4426 79.80',
      'C 401 1149.50',
    ]);
  });

  // «Reducere pentru plata în avans» is a discount for paying early, «Discount curs avansat» a
  // course's name: neither settles an advance while the partner holds none.
  test('a discount that speaks of an advance books as a discount, asked only when one is open', async () => {
    const s = await company();
    const discounted = (number: string, tax = '199.50', gross = '1149.50') =>
      importInvoice(s, {
        number,
        direction: 'sale',
        date: '2026-10-25',
        lineNet: '1000.00',
        net: '950.00',
        tax,
        gross,
        lines: [{ rate: '21', net: '1000.00' }],
        allowances: [{ rate: '21', amount: '50.00', reason: 'Reducere pentru plata în avans' }],
      });
    const trade = async (documentId: string) => {
      const input = { documentId, account: '704' };
      const asking = await s.propose('invoices.recognize', input);
      expect(codes(asking)).toEqual(['DISCOUNT_KIND']);
      return answered(s, asking, input, 'trade');
    };
    const first = await trade((await discounted('V-DISC1')).id);
    expect(codes(first)).toEqual([]);
    expect(lines(first)).toEqual(['D 4111 1149.50', 'C 704 950.00', 'C 4427 199.50']);
    // A discount is not checked as a settlement: a VAT a ban off is booked as on any invoice.
    const off = await trade((await discounted('V-DISC0', '199.51', '1149.51')).id);
    expect(codes(off)).toEqual([]);
    const course = await importInvoice(s, {
      number: 'F-CURS',
      date: '2026-10-25',
      net: '900.00',
      tax: '189.00',
      gross: '1089.00',
      lines: [
        { rate: '21', net: '1000.00' },
        { rate: '21', net: '-100.00', name: 'Discount curs avansat' },
      ],
    });
    const bought = await s.propose('invoices.recognize', { documentId: course.id, account: '628' });
    expect(codes(bought)).toEqual([]);
    expect(lines(bought)).toEqual(['D 628 900.00', 'D 4426 189.00', 'C 401 1089.00']);

    // The customer now holds an advance: whether the discount settles it is asked.
    const advance = await importInvoice(s, {
      number: 'V-AV8',
      direction: 'sale',
      date: '2026-10-05',
      net: '3000.00',
      tax: '630.00',
      gross: '3630.00',
    });
    await s.book('invoices.recognize', {
      documentId: advance.id,
      allocations: [{ account: '419', vat: 'S-21', amount: '3000.00' }],
    });
    const second = await discounted('V-DISC2');
    const input = { documentId: second.id, account: '704' };
    const asking = await s.propose('invoices.recognize', input);
    expect(codes(asking)).toEqual(['ADVANCE_UNIDENTIFIED']);
    const question = (asking.issues[0]!.details as { question: Record<string, unknown> })
      .question as { params: { question: string; options: { value: string; label: string }[] } };
    expect(question.params.question).toBe(
      'Factura V-DISC2: reducerea „Reducere pentru plata în avans”, de 50.00 lei, pare să se refere la un avans, dar repartizarea nu o înregistrează ca regularizare a unui avans. Regularizează unul dintre avansurile deschise ale partenerului?',
    );
    expect(question.params.options.map((option) => option.label)).toEqual([
      'Avansul din factura V-AV8, de 3000.00 lei, în contul 419, din 2026-10-05',
      'Nu, este o reducere de preț',
    ]);
    const asked = await s.invoke<{ id: string }>(s.owner, 'questions.ask', question);
    await s.invoke(s.owner, 'questions.answer', { questionId: asked.id, value: { value: 'none' } });
    const discount = await s.invoke<ProposalView>(s.owner, 'proposals.revise', {
      proposalId: asking.id,
      version: asking.version,
      input,
      basis: { answers: [asked.id] },
    });
    // Not an advance: then which discount it is.
    expect(codes(discount)).toEqual(['DISCOUNT_KIND']);
    const kind = await s.invoke<{ id: string }>(
      s.owner,
      'questions.ask',
      (discount.issues[0]!.details as { question: Record<string, unknown> }).question,
    );
    await s.invoke(s.owner, 'questions.answer', { questionId: kind.id, value: { value: 'trade' } });
    const booked = await s.invoke<ProposalView>(s.owner, 'proposals.revise', {
      proposalId: discount.id,
      version: discount.version,
      input,
      basis: { answers: [asked.id, kind.id] },
    });
    expect(codes(booked)).toEqual([]);
    expect(lines(booked)).toEqual(lines(first));
    await s.post(await s.approve(booked));
    expect(await balance(s, '419')).toEqual({ debit: '0.00', credit: '3000.00' });
  });

  test('a final invoice whose VAT is a unit or more from its base is refused', async () => {
    const s = await company();
    const advance = await importInvoice(s, {
      number: 'V-AV9',
      direction: 'sale',
      date: '2026-10-05',
      net: '3000.00',
      tax: '630.00',
      gross: '3630.00',
    });
    await s.book('invoices.recognize', {
      documentId: advance.id,
      allocations: [{ account: '419', vat: 'S-21', amount: '3000.00' }],
    });
    const held = await advanceOf(s, 'advance.received');
    const final = await importInvoice(s, {
      number: 'V-FIN9',
      direction: 'sale',
      date: '2026-10-25',
      net: '7000.00',
      tax: '1480.00',
      gross: '8480.00',
      lines: [
        { rate: '21', net: '10000.00' },
        { rate: '21', net: '-3000.00', name: 'Avans încasat V-AV9' },
      ],
    });
    const refused = await s.propose('invoices.recognize', {
      documentId: final.id,
      allocations: [
        { account: '704', vat: 'S-21', amount: '10000.00' },
        {
          account: '419',
          vat: 'S-21',
          amount: '-3000.00',
          advance: held.id,
        },
      ],
    });
    expect(refused.issues.map((issue) => [issue.code, issue.message])).toContainEqual([
      'TAX_BREAKDOWN',
      'TVA aferentă categoriei S-21 din document (1480.00 lei) diferă cu 10.00 lei de TVA calculată din baza ei (1470.00 lei); standardul european admite o diferență mai mică de 1.00 lei (BR-CO-17).',
    ]);
  });
});

describe('credit notes', () => {
  async function saleWithCredit(s: Scenario, amounts: { net: string; tax: string; gross: string }) {
    const original = await importInvoice(s, { number: 'V-10', direction: 'sale' });
    await s.book('invoices.recognize', { documentId: original.id, account: '704' });
    const credit = await importInvoice(s, {
      number: 'CN-1',
      direction: 'sale',
      credit: true,
      originalNumber: 'V-10',
      date: '2026-11-05',
      ...amounts,
    });
    return { original, credit };
  }

  test('reverses the original accounts at the original rate in the credit period', async () => {
    const s = await company();
    const { original, credit } = await saleWithCredit(s, {
      net: '50.00',
      tax: '10.50',
      gross: '60.50',
    });
    const proposal = await s.book('invoices.credit', {
      documentId: credit.id,
      originalDocumentId: original.id,
      account: '704',
    });
    expect(lines(proposal)).toEqual(['D 4111 -60.50', 'C 704 -50.00', 'C 4427 -10.50']);
    expect(proposal.effect?.taxEntries[0]).toMatchObject({
      amount: '-10.50',
      taxPeriod: '2026-11',
    });
    expect(await balance(s, '4111')).toEqual({ debit: '60.50', credit: '0.00' });
  });

  // OMFP 1802/2014: 4111 is an asset account and 419 holds advances; what is owed back to a
  // customer is a creditor (462, "sumele încasate și necuvenite"), what a supplier owes back a
  // debtor (461, "alte creanțe").
  test('a credit note beyond what remains open owes the customer a refund on 462, never a negative receivable', async () => {
    const s = await company();
    // V-10: 100 + 21 = 121 lei; the credit note: 200 + 42 = 242 lei.
    const { original, credit } = await saleWithCredit(s, {
      net: '200.00',
      tax: '42.00',
      gross: '242.00',
    });
    const proposal = await s.propose('invoices.credit', {
      documentId: credit.id,
      originalDocumentId: original.id,
      account: '704',
    });
    expect(codes(proposal)).toEqual(['CREDIT_REFUND']);
    // 121 lei off the receivable, which closes; the other 121 owed to the customer.
    expect(lines(proposal)).toEqual([
      'D 4111 -121.00',
      'C 462 121.00',
      'C 704 -200.00',
      'C 4427 -42.00',
    ]);
    await s.post(await s.approve(proposal, s.reviewer, ['CREDIT_REFUND']));
    expect(await balance(s, '4111')).toEqual({ debit: '0.00', credit: '0.00' });
    expect(await balance(s, '462')).toEqual({ debit: '0.00', credit: '121.00' });
  });

  test('a credit note on an invoice already collected is a refund to the customer, paid back from its item', async () => {
    const s = await company();
    const { original, credit } = await saleWithCredit(s, {
      net: '50.00',
      tax: '10.50',
      gross: '60.50',
    });
    const evidence = async (name: string) => (await s.evidence(name)).id;
    const itemOf = async (account: string) =>
      (await s.list<{ id: string; account: string }>(s.owner, 'openItems.list', {})).find(
        (item) => item.account === account,
      )!;
    // V-10 (121 lei) collected in cash before the credit note.
    const receivable = await itemOf('4111');
    await s.book(
      'ledger.general',
      journal(await evidence('chitanta.pdf'), [
        { account: '5311', side: 'D', amount: '121.00' },
        { account: '4111', side: 'C', amount: '121.00', openItem: receivable.id },
      ]),
    );
    const proposal = await s.propose('invoices.credit', {
      documentId: credit.id,
      originalDocumentId: original.id,
      account: '704',
    });
    expect(codes(proposal)).toEqual(['CREDIT_REFUND']);
    // Nothing is left on the receivable: the whole 60.50 is owed back.
    expect(lines(proposal)).toEqual(['C 462 60.50', 'C 704 -50.00', 'C 4427 -10.50']);
    expect(proposal.effect?.taxEntries[0]).toMatchObject({ amount: '-10.50' });
    await s.post(await s.approve(proposal, s.reviewer, ['CREDIT_REFUND']));
    // The refund paid back: the item on 462 settles.
    const refund = await itemOf('462');
    await s.book(
      'ledger.general',
      journal(await evidence('plata-retur.pdf'), [
        { account: '462', side: 'D', amount: '60.50', openItem: refund.id },
        { account: '5311', side: 'C', amount: '60.50' },
      ]),
    );
    for (const account of ['462', '4111'])
      expect(await balance(s, account)).toEqual({ debit: '0.00', credit: '0.00' });
  });

  test('a supplier’s credit note on a purchase already paid is owed back by the supplier, on 461', async () => {
    const s = await company();
    const original = await importInvoice(s, { number: 'F-10' });
    await s.book('invoices.recognize', { documentId: original.id, account: '628' });
    const payable = (
      await s.list<{ id: string; account: string }>(s.owner, 'openItems.list', {})
    ).find((item) => item.account === '401')!;
    // F-10 (121 lei) paid; the supplier then credits 50 + 10.50.
    await s.book(
      'ledger.general',
      journal((await s.evidence('plata.pdf')).id, [
        { account: '401', side: 'D', amount: '121.00', openItem: payable.id },
        { account: '5311', side: 'C', amount: '121.00' },
      ]),
    );
    const credit = await importInvoice(s, {
      number: 'CN-F10',
      credit: true,
      originalNumber: 'F-10',
      date: '2026-11-05',
      net: '50.00',
      tax: '10.50',
      gross: '60.50',
    });
    const proposal = await s.propose('invoices.credit', {
      documentId: credit.id,
      originalDocumentId: original.id,
      account: '628',
    });
    expect(codes(proposal)).toEqual(['CREDIT_REFUND']);
    expect(lines(proposal)).toEqual(['D 628 -50.00', 'D 4426 -10.50', 'D 461 60.50']);
    await s.post(await s.approve(proposal, s.reviewer, ['CREDIT_REFUND']));
    expect(await balance(s, '461')).toEqual({ debit: '60.50', credit: '0.00' });
    expect(await balance(s, '401')).toEqual({ debit: '0.00', credit: '0.00' });
  });

  // V-EU, issued on 2 April for a supply of 27 March (BT-72): its VAT is chargeable on 27 March,
  // at that day's 4.9800 (210.00 EUR = 1,045.80 lei, base 4,980.00), its revenue at the issue
  // date's 4.9900 (4,990.00); the receivable, 6,035.80 lei for 1,210.00 EUR, mixes the two rates.
  // CN-EU of 20 April at 5.0050: its VAT 21.00 EUR at 4.9800 = 104.58 (base 498.00), as V-EU's VAT
  // entry records it, not V-EU's 4.9900 nor its own; revenue 500.50; the receivable, carried at
  // no single rate, leaves in proportion, 6,035.80 × 121 / 1,210 = 603.58; 500.50 + 104.58 −
  // 603.58 = 1.50 gained.
  test('in euro, the VAT keeps the rate the invoice’s base was converted at, its tax point’s', async () => {
    const s = await company();
    await importRates(s);
    const original = await importEuro(
      s,
      {
        number: 'V-EU',
        direction: 'sale',
        date: '2026-04-02',
        deliveryDate: '2026-03-27',
        net: '1000.00',
        tax: '210.00',
        gross: '1210.00',
      },
      '1045.80',
    );
    const sold = await s.book('invoices.recognize', { documentId: original.id, account: '704' });
    expect(rated(sold)).toEqual([
      'D 4111 6035.80 [EUR 1210.00 @ 4.9900]',
      'C 704 4990.00 [EUR 1000.00 @ 4.9900]',
      'C 4427 1045.80 [EUR 210.00 @ 4.9800]',
    ]);
    const credit = await importEuro(
      s,
      {
        number: 'CN-EU',
        direction: 'sale',
        credit: true,
        originalNumber: 'V-EU',
        date: '2026-04-20',
        net: '100.00',
        tax: '21.00',
        gross: '121.00',
      },
      '104.58',
    );
    const proposal = await s.propose('invoices.credit', {
      documentId: credit.id,
      originalDocumentId: original.id,
      account: '704',
    });
    expect(codes(proposal)).toEqual([]);
    expect(rated(proposal)).toEqual([
      'D 4111 -603.58 [EUR -121.00 @ 5.0050]',
      'C 704 -500.50 [EUR -100.00 @ 5.0050]',
      'C 4427 -104.58 [EUR -21.00 @ 4.9800]',
      'C 7651 1.50',
    ]);
    expect(proposal.effect?.taxEntries[0]).toMatchObject({
      base: '-498.00',
      amount: '-104.58',
      taxPeriod: '2026-04',
    });
  });

  // Goods (G1, FIFO): 10 bags of coffee received on 2 March at 300.00 lei (30.00 each). V-EU2 of 1
  // April at 4.9900 sells 4: 400.00 + 84.00 EUR, VAT 419.16 lei (84.00 × 4.99), revenue 1,996.00,
  // the receivable 2,415.16; the bags leave at 120.00. CN-EU2 of 17 April at 5.0050 takes one
  // back, 100.00 + 21.00 EUR: VAT 104.79 lei at V-EU2's 4.9900, revenue 500.50, the receivable at
  // its 121.00 × 4.99 = 603.79; the bag comes back at the 30.00 the sale took it out at, in lei
  // and at no rate; 500.50 + 104.79 − 603.79 = 1.50 gained.
  test('in euro, the goods a customer brings back return at the cost the sale took them out at', async () => {
    const s = await company();
    await importRates(s);
    for (const [axis, value] of [
      ['policy.stock.valuation', 'fifo'],
      ['policy.stock.inventory', 'permanent'],
      ['policy.stock.negative', 'refuse'],
    ] as const)
      await s.invoke(s.owner, 'profile.record', {
        axis,
        value,
        effectiveFrom: '2026-01-01',
        evidenceId: (await s.evidence(`${axis}.pdf`)).id,
      });
    const coffee = await s.invoke<{ id: string }>(s.owner, 'stock.items.create', {
      code: 'CAF-1',
      name: 'Cafea boabe',
      unit: 'H87',
      account: '371',
    });
    const depot = await s.invoke<{ id: string }>(s.owner, 'stock.warehouses.create', {
      code: 'D1',
      name: 'Depozit',
      keeper: 'Ionescu Maria',
    });
    await s.book('stock.receive', {
      date: '2026-03-02',
      warehouseId: depot.id,
      supplierId: (await s.party('Furnizor Cafea SRL', '14399840')).id,
      reference: 'AV-1',
      evidenceId: (await s.evidence('aviz.pdf')).id,
      lines: [{ itemId: coffee.id, quantity: '10', value: '300.00' }],
    });
    const stock = (quantity: string) => ({
      warehouseId: depot.id,
      lines: [{ line: '1', itemId: coffee.id, quantity }],
    });
    const original = await importEuro(
      s,
      {
        number: 'V-EU2',
        direction: 'sale',
        date: '2026-04-01',
        net: '400.00',
        tax: '84.00',
        gross: '484.00',
      },
      '419.16',
    );
    const sold = await s.book('invoices.recognize', {
      documentId: original.id,
      account: '707',
      stock: stock('4'),
    });
    expect(rated(sold)).toEqual([
      'D 4111 2415.16 [EUR 484.00 @ 4.9900]',
      'C 707 1996.00 [EUR 400.00 @ 4.9900]',
      'C 4427 419.16 [EUR 84.00 @ 4.9900]',
      'C 371 120.00',
      'D 607 120.00',
    ]);
    const credit = await importEuro(
      s,
      {
        number: 'CN-EU2',
        direction: 'sale',
        credit: true,
        originalNumber: 'V-EU2',
        date: '2026-04-17',
        net: '100.00',
        tax: '21.00',
        gross: '121.00',
      },
      '104.79',
    );
    const proposal = await s.propose('invoices.credit', {
      documentId: credit.id,
      originalDocumentId: original.id,
      account: '707',
      stock: stock('1'),
    });
    expect(codes(proposal)).toEqual([]);
    expect(rated(proposal)).toEqual([
      'D 4111 -603.79 [EUR -121.00 @ 4.9900]',
      'C 707 -500.50 [EUR -100.00 @ 5.0050]',
      'C 4427 -104.79 [EUR -21.00 @ 4.9900]',
      'C 371 -30.00',
      'D 607 -30.00',
      'C 7651 1.50',
    ]);
    expect(proposal.effect?.stockMoves?.map((move) => `${move.quantity} ${move.amount}`)).toEqual([
      '1.000 30.00',
    ]);
    await s.post(await s.approve(proposal));
    expect(await balance(s, '371')).toEqual({ debit: '210.00', credit: '0.00' });
  });

  test('under VAT on collection an invoice in euro is still refused, and so none of its credit notes is booked', async () => {
    const s = await company();
    await importRates(s);
    await s.invoke(s.owner, 'profile.record', {
      axis: 'vat.cash',
      value: 'yes',
      effectiveFrom: '2026-01-01',
      evidenceId: (await s.evidence('tva-incasare.pdf')).id,
    });
    const original = await importEuro(
      s,
      { number: 'V-CASH', direction: 'sale', date: '2026-04-01', note: 'TVA la încasare' },
      '104.79',
    );
    const proposal = await s.propose('invoices.recognize', {
      documentId: original.id,
      account: '704',
    });
    expect(codes(proposal)).toContain('CASH_VAT_CURRENCY');
    const credit = await importEuro(
      s,
      {
        number: 'CN-CASH',
        direction: 'sale',
        credit: true,
        originalNumber: 'V-CASH',
        date: '2026-04-20',
        net: '50.00',
        tax: '10.50',
        gross: '60.50',
        note: 'TVA la încasare',
      },
      '52.40',
    );
    expect(
      codes(
        await s.propose('invoices.credit', {
          documentId: credit.id,
          originalDocumentId: original.id,
          account: '704',
        }),
      ),
    ).toEqual(['ORIGINAL_OPEN_ITEM']);
  });

  test('must name the invoice it credits', async () => {
    const s = await company();
    const { credit } = await saleWithCredit(s, { net: '50.00', tax: '10.50', gross: '60.50' });
    const other = await importInvoice(s, { number: 'V-11', direction: 'sale' });
    await s.book('invoices.recognize', { documentId: other.id, account: '704' });
    const proposal = await s.propose('invoices.credit', {
      documentId: credit.id,
      originalDocumentId: other.id,
      account: '704',
    });
    expect(codes(proposal)).toEqual(['REFERENCE']);
  });
});

describe('a credit note on several invoices', () => {
  /** V-30 (100 + 21 lei) and V-31 (200 + 42 lei), each booked on 704. */
  async function twoSales(s: Scenario) {
    const first = await importInvoice(s, { number: 'V-30', direction: 'sale' });
    await s.book('invoices.recognize', { documentId: first.id, account: '704' });
    const second = await importInvoice(s, {
      number: 'V-31',
      direction: 'sale',
      date: '2026-10-02',
      net: '200.00',
      tax: '42.00',
      gross: '242.00',
    });
    await s.book('invoices.recognize', { documentId: second.id, account: '704' });
    return { first, second };
  }
  const references = [
    { number: 'V-30', date: '2026-10-01' },
    { number: 'V-31', date: '2026-10-02' },
  ];
  const outstanding = async (s: Scenario) =>
    Object.fromEntries(
      (
        await s.list<{ document: string | null; account: string; balance: string }>(
          s.owner,
          'openItems.list',
          {},
        )
      ).map((item) => [`${item.account} ${item.document}`, item.balance]),
    );

  // CN-30 names both invoices (BG-3): its first line's note names V-30, its second line
  // references V-31 itself. 50 + 80 lei, VAT 27.30 on 130 shared 10.50 and 16.80.
  test('books each line against the invoice the document ties it to', async () => {
    const s = await company();
    const { first, second } = await twoSales(s);
    const credit = await importInvoice(s, {
      number: 'CN-30',
      direction: 'sale',
      credit: true,
      date: '2026-11-05',
      references,
      net: '130.00',
      tax: '27.30',
      gross: '157.30',
      lines: [
        { rate: '21', net: '50.00', note: 'Corectează factura V-30' },
        { rate: '21', net: '80.00', references: ['V-31'] },
      ],
    });
    // Against one of them the note cannot be booked: it corrects both.
    const alone = await s.propose('invoices.credit', {
      documentId: credit.id,
      originalDocumentId: first.id,
      account: '704',
    });
    expect(codes(alone)).toEqual(['CREDIT_SEVERAL']);
    const input = {
      documentId: credit.id,
      originalDocumentId: first.id,
      otherOriginalDocumentIds: [second.id],
    };
    // Split over accounts, each part names the invoice it corrects.
    const unnamed = await s.revise('invoices.credit', alone, {
      ...input,
      allocations: [{ account: '704', vat: 'S-21', amount: '130.00' }],
    });
    expect(unnamed.issues.map((issue) => [issue.code, issue.message])).toContainEqual([
      'ALLOCATION',
      'Pentru o notă de credit care corectează mai multe facturi, fiecare parte a repartizării trebuie să indice factura pe care o corectează (original).',
    ]);
    const split = await s.revise('invoices.credit', unnamed, {
      ...input,
      allocations: [
        { account: '704', vat: 'S-21', amount: '50.00', original: first.id },
        { account: '704', vat: 'S-21', amount: '80.00', original: second.id },
      ],
    });
    expect(codes(split)).toEqual([]);
    const proposal = await s.revise('invoices.credit', split, { ...input, account: '704' });
    expect(codes(proposal)).toEqual([]);
    expect(lines(proposal)).toEqual([
      'D 4111 -60.50',
      'C 704 -50.00',
      'C 4427 -10.50',
      'D 4111 -96.80',
      'C 704 -80.00',
      'C 4427 -16.80',
    ]);
    expect(lines(split)).toEqual(lines(proposal));
    expect(
      proposal.effect?.taxEntries.map((entry) => `${entry.key} ${entry.base} ${entry.amount}`),
    ).toEqual(['vat:1:S-21 -50.00 -10.50', 'vat:2:S-21 -80.00 -16.80']);
    // Each entry names the note's lines booked against its invoice, for the reports.
    expect(proposal.effect?.taxEntries.map((entry) => entry.attributes.lines)).toEqual([
      '["1"]',
      '["2"]',
    ]);
    expect(proposal.effect?.explanation.details).toMatchObject({
      lines: [
        { line: '1', original: 'V-30', by: 'number' },
        { line: '2', original: 'V-31', by: 'reference' },
      ],
    });
    await s.post(await s.approve(proposal));
    expect(await outstanding(s)).toEqual({ '4111 V-30': '60.50', '4111 V-31': '145.20' });
    expect(await balance(s, '4427')).toEqual({ debit: '0.00', credit: '35.70' });
  });

  test('a line the document does not tie to one invoice is a question naming what is unclear', async () => {
    const s = await company();
    const { first, second } = await twoSales(s);
    const credit = await importInvoice(s, {
      number: 'CN-31',
      direction: 'sale',
      credit: true,
      date: '2026-11-05',
      references,
      net: '130.00',
      tax: '27.30',
      gross: '157.30',
      lines: [
        { rate: '21', net: '50.00', note: 'Corectează facturile V-30 și V-31' },
        { rate: '21', net: '80.00', references: ['V-31'] },
      ],
    });
    const input = {
      documentId: credit.id,
      originalDocumentId: first.id,
      otherOriginalDocumentIds: [second.id],
      account: '704',
    };
    const asking = await s.propose('invoices.credit', input);
    expect(codes(asking)).toEqual(['CREDIT_LINE_ORIGINAL']);
    const question = (asking.issues[0]!.details as { question: Record<string, unknown> })
      .question as {
      kind: string;
      params: { question: string; options: { value: string; label: string }[] };
    };
    expect(question.params.question).toBe(
      'Nota de credit CN-31, linia 1 („Servicii documentate”, 50.00 lei): linia menționează facturile V-30 și V-31. Ce factură corectează această linie?',
    );
    expect(question.params.options).toEqual([
      { value: first.id, label: 'Factura V-30 din 2026-10-01' },
      { value: second.id, label: 'Factura V-31 din 2026-10-02' },
    ]);
    const asked = await s.invoke<{ id: string }>(s.owner, 'questions.ask', question);
    await s.invoke(s.owner, 'questions.answer', {
      questionId: asked.id,
      value: { value: second.id },
    });
    const answered = await s.invoke<ProposalView>(s.owner, 'proposals.revise', {
      proposalId: asking.id,
      version: asking.version,
      input,
      basis: { answers: [asked.id] },
    });
    // Both lines correct V-31: V-30, named by the document, has nothing to book.
    expect(codes(answered)).toEqual(['ORIGINAL']);
    // Every invoice the note names is given, and only those.
    const third = await importInvoice(s, { number: 'V-32', direction: 'sale', date: '2026-10-03' });
    const wrong = await s.revise('invoices.credit', answered, {
      ...input,
      otherOriginalDocumentIds: [third.id],
    });
    expect(
      wrong.issues.filter((issue) => issue.code === 'REFERENCE').map((issue) => issue.message),
    ).toEqual([
      'Nota de credit corectează și factura V-31, pe care nu o indicați (otherOriginalDocumentIds).',
      'Nota de credit nu face referire la factura V-32.',
    ]);
    // Several, each named as many: „facturile”, „le”.
    const fourth = await importInvoice(s, {
      number: 'V-33',
      direction: 'sale',
      date: '2026-10-04',
    });
    const wrongs = await s.revise('invoices.credit', wrong, {
      ...input,
      originalDocumentId: third.id,
      otherOriginalDocumentIds: [fourth.id],
    });
    expect(
      wrongs.issues.filter((issue) => issue.code === 'REFERENCE').map((issue) => issue.message),
    ).toEqual([
      'Nota de credit corectează și facturile V-30 și V-31, pe care nu le indicați (otherOriginalDocumentIds).',
      'Nota de credit nu face referire la facturile V-32 și V-33.',
    ]);

    // Without a note, a line whose description is on both invoices asks the same way.
    const unnamed = await importInvoice(s, {
      number: 'CN-32',
      direction: 'sale',
      credit: true,
      date: '2026-11-06',
      references,
      net: '130.00',
      tax: '27.30',
      gross: '157.30',
      lines: [
        { rate: '21', net: '50.00' },
        { rate: '21', net: '80.00', references: ['V-31'] },
      ],
    });
    const other = await s.propose('invoices.credit', { ...input, documentId: unnamed.id });
    expect(codes(other)).toEqual(['CREDIT_LINE_ORIGINAL']);
    expect(other.issues[0]!.message).toBe(
      'Nota de credit CN-32, linia 1 („Servicii documentate”, 50.00 lei): linia nu menționează factura pe care o corectează, iar descrierea ei apare pe facturile V-30 și V-31. Ce factură corectează această linie?',
    );
  });

  test('what such a note does not yet cover is refused, each by its own code', async () => {
    const s = await company();
    const { first, second } = await twoSales(s);
    const both = { originalDocumentId: first.id, otherOriginalDocumentIds: [second.id] };
    const note = (number: string, input: Partial<XmlInput> = {}) =>
      importInvoice(s, {
        number,
        direction: 'sale',
        credit: true,
        date: '2026-11-05',
        references,
        net: '130.00',
        tax: '27.30',
        gross: '157.30',
        lines: [
          { rate: '21', net: '50.00', note: 'Corectează factura V-30' },
          { rate: '21', net: '80.00', references: ['V-31'] },
        ],
        ...input,
      });
    const messages = (proposal: ProposalView) =>
      proposal.issues.map((issue) => [issue.code, issue.message]);
    const plain = await note('CN-40');
    // The same invoice twice.
    expect(
      messages(
        await s.propose('invoices.credit', {
          documentId: plain.id,
          originalDocumentId: first.id,
          otherOriginalDocumentIds: [first.id],
          account: '704',
        }),
      ),
    ).toContainEqual([
      'ORIGINAL',
      'Fiecare factură corectată se indică o singură dată, iar facturile indicate trebuie să aibă numere diferite.',
    ]);
    // Goods returned.
    expect(
      messages(
        await s.propose('invoices.credit', {
          documentId: (await note('CN-46')).id,
          ...both,
          account: '704',
          stock: {
            warehouseId: '00000000-0000-4000-8000-0000000000a1',
            lines: [{ line: '1', itemId: '00000000-0000-4000-8000-0000000000b1', quantity: '1' }],
          },
        }),
      ),
    ).toContainEqual([
      'CREDIT_SEVERAL_STOCK',
      'Mărfurile returnate cu o notă de credit care corectează mai multe facturi nu sunt încă acoperite.',
    ]);
    // In a currency.
    const euro = await importEuro(
      s,
      {
        number: 'CN-41',
        direction: 'sale',
        credit: true,
        date: '2026-11-05',
        references,
        net: '130.00',
        tax: '27.30',
        gross: '157.30',
        lines: [
          { rate: '21', net: '50.00', note: 'Corectează factura V-30' },
          { rate: '21', net: '80.00', references: ['V-31'] },
        ],
      },
      '136.23',
    );
    expect(
      messages(
        await s.propose('invoices.credit', { documentId: euro.id, ...both, account: '704' }),
      ),
    ).toContainEqual([
      'CREDIT_SEVERAL_CURRENCY',
      'O notă de credit care corectează mai multe facturi se înregistrează deocamdată doar în lei.',
    ]);
    // An allowance on the document, which names no invoice.
    const allowed = await note('CN-42', {
      lineNet: '140.00',
      lines: [
        { rate: '21', net: '60.00', note: 'Corectează factura V-30' },
        { rate: '21', net: '80.00', references: ['V-31'] },
      ],
      allowances: [{ rate: '21', amount: '10.00', reason: 'Reducere comercială' }],
    });
    expect(
      messages(
        await s.propose('invoices.credit', { documentId: allowed.id, ...both, account: '704' }),
      ),
    ).toContainEqual([
      'CREDIT_SEVERAL_ADJUSTMENT',
      'Nota de credit are reduceri sau majorări la nivelul documentului, care nu indică factura corectată: o asemenea notă nu este încă acoperită.',
    ]);
    // A VAT two lei from its base.
    const off = await note('CN-43', { tax: '29.30', gross: '159.30' });
    expect(
      messages(await s.propose('invoices.credit', { documentId: off.id, ...both, account: '704' })),
    ).toContainEqual([
      'TAX_BREAKDOWN',
      'TVA aferentă categoriei S-21 din document (29.30 lei) diferă cu 2.00 lei de TVA calculată din baza ei (27.30 lei); standardul european admite o diferență mai mică de 1.00 lei (BR-CO-17).',
    ]);
    // A line that adds to the invoice it corrects: its VAT has no share to take.
    const adding = await note('CN-44', {
      lines: [
        { rate: '21', net: '150.00', note: 'Corectează factura V-30' },
        { rate: '21', net: '-20.00', references: ['V-31'] },
      ],
    });
    expect(
      messages(
        await s.propose('invoices.credit', { documentId: adding.id, ...both, account: '704' }),
      ),
    ).toEqual([
      [
        'CREDIT_SEVERAL_SIGN',
        'Linia 2 a notei de credit mărește suma facturii corectate în loc să o reducă: o notă care corectează mai multe facturi și are asemenea linii nu este încă acoperită.',
      ],
    ]);
    // A note on one invoice, a part of whose allocation names another.
    const single = await importInvoice(s, {
      number: 'CN-45',
      direction: 'sale',
      credit: true,
      date: '2026-11-05',
      originalNumber: 'V-30',
      net: '50.00',
      tax: '10.50',
      gross: '60.50',
    });
    expect(
      messages(
        await s.propose('invoices.credit', {
          documentId: single.id,
          originalDocumentId: first.id,
          allocations: [{ account: '704', vat: 'S-21', amount: '50.00', original: second.id }],
        }),
      ),
    ).toContainEqual([
      'ALLOCATION',
      'O parte a repartizării indică altă factură decât cea corectată (original).',
    ]);
    // A negative line on a note that corrects one invoice is refused at import, as it always was.
    const negative = await s.refused(
      importInvoice(s, {
        number: 'CN-47',
        direction: 'sale',
        credit: true,
        date: '2026-11-05',
        originalNumber: 'V-30',
        net: '40.00',
        tax: '8.40',
        gross: '48.40',
        lines: [
          { rate: '21', net: '50.00' },
          { rate: '21', net: '-10.00' },
        ],
      }),
    );
    expect(negative?.code).toBe('VALIDATION');
  });
});

describe('corrections', () => {
  test('a reversed invoice is free for a new booking, which its credit note then reads', async () => {
    const s = await company();
    const sale = await importInvoice(s, { number: 'V-20', direction: 'sale' });
    const first = await s.book('invoices.recognize', { documentId: sale.id, account: '704' });
    const other = { documentId: sale.id, account: '706' };
    // While the booking stands, the document is taken.
    expect((await s.refused(s.propose('invoices.recognize', other)))?.code).toBe('SUBJECT_EXISTS');
    // Booked on the wrong revenue account: the correction is a reversal and a new proposal.
    const { id: note } = await s.evidence('nota-storno.pdf');
    const reversal = {
      date: '2026-10-20',
      reason: 'Venitul a fost înregistrat pe alt cont decât cel al serviciului.',
      evidenceId: note,
      method: 'red' as const,
    };
    const reversed = await s.book('ledger.reverse', { entryId: first.entry!.id, ...reversal });
    // The document waits for a booking again, and the worklist says how to propose it.
    const work = await s.work(s.owner, { kinds: ['document.unproposed'] });
    expect(work.find((item) => item.subject.id === sale.id)?.next[0]).toEqual(
      expect.objectContaining({
        operation: 'proposals.propose',
        inputHint: { treatment: 'invoices.recognize', input: { documentId: sale.id } },
      }),
    );
    const again = await s.book('invoices.recognize', other);
    expect(again).toMatchObject({ status: 'posted', subject: first.subject });
    expect(again.id).not.toBe(first.id);
    // Booked otherwise once more only after this one is reversed too.
    expect(
      (await s.refused(s.propose('invoices.recognize', { ...other, account: '704' })))?.code,
    ).toBe('SUBJECT_EXISTS');
    // The first booking's receivable was cleared by its reversal; the new one's stays open.
    expect(await balance(s, '4111')).toEqual({ debit: '121.00', credit: '0.00' });
    expect(await balance(s, '704')).toEqual({ debit: '0.00', credit: '0.00' });
    expect(await balance(s, '706')).toEqual({ debit: '0.00', credit: '100.00' });
    // A credit note reduces the new booking's receivable, never the reversed one's.
    const credit = await importInvoice(s, {
      number: 'CN-20',
      direction: 'sale',
      credit: true,
      originalNumber: 'V-20',
      date: '2026-11-05',
      net: '50.00',
      tax: '10.50',
      gross: '60.50',
    });
    const credited = await s.book('invoices.credit', {
      documentId: credit.id,
      originalDocumentId: sale.id,
      account: '706',
    });
    expect(credited.effect?.lines[0]).toMatchObject({
      account: '4111',
      amount: '-60.50',
      openItem: again.effect!.openItems[0]!.id,
    });
    expect(await balance(s, '4111')).toEqual({ debit: '60.50', credit: '0.00' });
    // A reversal is never reversed: the subject it freed is booked again instead.
    const undo = await s.propose('ledger.reverse', { entryId: reversed.entry!.id, ...reversal });
    expect(codes(undo)).toContain('REVERSAL_OF_REVERSAL');
  });
});

describe('VAT journals', () => {
  test("a quarterly payer's tax entries fall in the quarter, which a lock closes", async () => {
    const s = await company();
    const { id: evidenceId } = await s.evidence('notificare-trimestrial.pdf');
    await s.invoke(s.owner, 'profile.record', {
      axis: 'vat.period',
      value: 'quarterly',
      effectiveFrom: '2026-01-01',
      evidenceId,
    });
    const sale = await importInvoice(s, { number: 'V-40', direction: 'sale', date: '2026-11-05' });
    await s.book('invoices.recognize', { documentId: sale.id, account: '704' });
    const journal = await s.invoke<{ rows: { taxPeriod: string; document: string }[] }>(
      s.owner,
      'vat.journal',
      { direction: 'output', from: '2026-Q4', to: '2026-Q4' },
    );
    expect(journal.rows.map((row) => `${row.taxPeriod} ${row.document}`)).toEqual(['2026-Q4 V-40']);

    await lockTaxPeriod(s.db, s.company.id, s.owner.actorId, 'VAT', '2026-Q4');
    const late = await importInvoice(s, { number: 'V-41', direction: 'sale', date: '2026-12-01' });
    const proposal = await s.propose('invoices.recognize', { documentId: late.id, account: '704' });
    expect(proposal.issues.map((issue) => issue.code)).toContain('TAX_PERIOD_LOCKED');
  });

  test('list each tax entry in its period, with credits in their own period', async () => {
    const s = await company();
    const original = await importInvoice(s, { number: 'V-20', direction: 'sale' });
    await s.book('invoices.recognize', { documentId: original.id, account: '704' });
    const credit = await importInvoice(s, {
      number: 'CN-2',
      direction: 'sale',
      credit: true,
      originalNumber: 'V-20',
      date: '2026-11-05',
      net: '10.00',
      tax: '2.10',
      gross: '12.10',
    });
    await s.book('invoices.credit', {
      documentId: credit.id,
      originalDocumentId: original.id,
      account: '704',
    });
    const purchase = await importInvoice(s, { number: 'F-20' });
    await s.book('invoices.recognize', { documentId: purchase.id, account: '628' });
    const sales = await s.invoke<{
      rows: { document: string; taxPeriod: string; vat: string }[];
      totals: unknown[];
    }>(s.owner, 'vat.journal', { direction: 'output', from: '2026-10', to: '2026-11' });
    expect(sales.rows.map((row) => `${row.taxPeriod} ${row.document} ${row.vat}`)).toEqual([
      '2026-10 V-20 21.00',
      '2026-11 CN-2 -2.10',
    ]);
    expect(sales.totals).toEqual([
      { code: 'S-21', base: '90.00', vat: '18.90', deductible: '0.00' },
    ]);
    const purchases = await s.invoke<{ totals: unknown[] }>(s.owner, 'vat.journal', {
      direction: 'input',
      from: '2026-10',
      to: '2026-10',
    });
    expect(purchases.totals).toEqual([
      { code: 'S-21', base: '100.00', vat: '21.00', deductible: '21.00' },
    ]);
  });
});

// A sale to a French consumer below the threshold (art. 278^1: Romanian VAT, `invoices.euConsumer`
// at the place of origin) and its credit note on the receivable revalued in between. By hand:
//   EB-1 (10 March, 4.9765): 1,000.00 + 210.00 EUR; the receivable 1,210.00 × 4.9765 = 6,021.57;
//   VAT base 4,976.50, VAT 21% of it 1,045.07; revenue 6,021.57 − 1,045.07 = 4,976.50.
//   Revalued on 31 March at 4.9900: 6,037.90 (16.33 gained).
//   CN-EB1 (8 April, 5.0100): 200.00 + 42.00 EUR; its VAT base keeps EB-1's rate (art. 282 alin.
//   (9)): 200.00 × 4.9765 = 995.30, VAT 209.01; the receivable it reverses at its own rate,
//   242.00 × 5.0100 = 1,212.42, its revenue 1,212.42 − 209.01 = 1,003.41; the receivable leaves at
//   4.9900, 1,207.58: 4.84 gained.
describe('a consumer’s credit note at the place of origin, in D406', () => {
  const rates = `<?xml version="1.0" encoding="utf-8"?>
<DataSet xmlns="http://www.bnr.ro/xsd"><Header><Publisher>National Bank of Romania</Publisher><PublishingDate>2026-04-08</PublishingDate><MessageType>DR</MessageType></Header>
<Body><Subject>Reference rates</Subject><OrigCurrency>RON</OrigCurrency>
<Cube date="2026-03-09"><Rate currency="EUR">4.9765</Rate></Cube>
<Cube date="2026-03-10"><Rate currency="EUR">4.9765</Rate></Cube>
<Cube date="2026-03-31"><Rate currency="EUR">4.9900</Rate></Cube>
<Cube date="2026-04-07"><Rate currency="EUR">5.0100</Rate></Cube>
<Cube date="2026-04-08"><Rate currency="EUR">5.0100</Rate></Cube>
</Body></DataSet>`;
  const saftKit = path.join(
    import.meta.dir,
    '../../../..',
    '.validators/anaf-saft/duk_SAFT_an_luna/dist',
  );
  const official = DukIntegrator.available(saftKit) && Bun.which('java') ? test : test.skip;

  async function consumer(validator?: DeclarationValidator) {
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
    await fact('vat.distance', 'origin');
    const file = async (filename: string, text: string) =>
      (
        await s.invoke<{ id: string }>(s.owner, 'evidence.record', {
          filename,
          mediaType: 'application/xml',
          base64: Buffer.from(text).toString('base64'),
        })
      ).id;
    await s.invoke(s.owner, 'fx.importBnr', { evidenceId: await file('bnr.xml', rates) });
    await s.invoke(s.owner, 'sales.seller.record', {
      details: {
        name: 'Exemplu Servicii SRL',
        vatId: 'RO18547290',
        address: { lines: ['Str. Lungă 10'], city: 'Galați', subdivision: 'RO-GL', country: 'RO' },
      },
    });
    await s.invoke(s.owner, 'treasury.createAccount', {
      kind: 'bank',
      name: 'Cont curent',
      iban: 'RO49AAAA1B31007593840000',
      currency: 'RON',
      ledgerAccount: '5121',
      openedOn: '2026-01-01',
    });
    const book = async (input: XmlInput, extra: Record<string, unknown>) => {
      const imported = await s.invoke<{ id: string; partyId: string }>(s.owner, 'invoices.import', {
        evidenceId: await file(
          `${input.number}.xml`,
          invoiceXml({
            company: '18547290',
            direction: 'sale',
            counterparty: '0000000000000',
            country: 'FR',
            currency: 'EUR',
            ...input,
          }),
        ),
      });
      const proposal = await s.propose('invoices.euConsumer', {
        documentId: imported.id,
        account: '704',
        supply: 'electronic',
        ...extra,
      });
      expect(proposal.issues.filter((issue) => issue.severity === 'block')).toEqual([]);
      return {
        imported,
        posted: await s.post(
          await s.approve(
            proposal,
            s.reviewer,
            proposal.issues.filter((issue) => issue.severity === 'ack').map((issue) => issue.code),
          ),
        ),
      };
    };
    const sale = await book(
      {
        number: 'EB-1',
        date: '2026-03-10',
        net: '1000.00',
        tax: '210.00',
        gross: '1210.00',
      },
      {
        location: [
          { kind: 'billing_address', country: 'FR' },
          { kind: 'ip', country: 'FR' },
        ],
      },
    );
    await s.invoke(s.owner, 'parties.recordDetails', {
      partyId: sale.imported.partyId,
      details: {
        name: 'Jeanne Martin',
        legalId: '0000000000000',
        address: { lines: ['12 rue de la Paix'], city: 'Paris', country: 'FR' },
      },
    });
    const revalued = await s.book('fx.revalue', { date: '2026-03-31' });
    const credit = await book(
      {
        number: 'CN-EB1',
        credit: true,
        originalNumber: 'EB-1',
        date: '2026-04-08',
        net: '200.00',
        tax: '42.00',
        gross: '242.00',
      },
      { originalDocumentId: sale.imported.id },
    );
    const prepare = (period: string) =>
      s.invoke<{ state: string; evidenceId: string; steps: { detail: string | null }[] }>(
        s.owner,
        'declarations.prepare',
        {
          kind: 'D406',
          period,
          options: { contact: { firstName: 'Ana', lastName: 'Popescu', phone: '0236000000' } },
        },
      );
    return { s, sale: sale.posted, revalued, credit: credit.posted, prepare };
  }
  const all = (node: XmlElement, local: string): XmlElement[] =>
    node.children.flatMap((child) => (child.local === local ? [child] : all(child, local)));
  const text = (node: XmlElement, local: string) =>
    node.children.find((child) => child.local === local)?.text.trim();
  /** Each VAT of the lines: TaxCode, TaxBase and TaxAmount, and whether the base at the code's 21%
   * gives the VAT within a ban, as ANAF's consistency tests 20–22 check (`D406_VAT`). */
  const vat = (lines: XmlElement[]) =>
    lines.flatMap((line) =>
      all(line, 'TaxInformation')
        .filter((tax) => text(tax, 'TaxType') === '300')
        .map((tax) => {
          const base = text(tax, 'TaxBase')!;
          const amount = text(all(tax, 'TaxAmount')[0]!, 'Amount')!;
          const off = Math.abs(Math.round(Number(base) * 21) - Math.round(Number(amount) * 100));
          return `${text(tax, 'TaxCode')} ${base} ${amount}${off > 1 ? ` (21% din bază: ${(Math.round(Number(base) * 21) / 100).toFixed(2)})` : ''}`;
        }),
    );

  test('its VAT base keeps the sale’s rate in the ledger and in its invoice, which the base gives the VAT of', async () => {
    const { s, sale, revalued, credit, prepare } = await consumer();
    expect(rated(sale)).toEqual([
      'D 4111 6021.57 [EUR 1210.00 @ 4.9765]',
      'C 704 4976.50',
      'C 4427 1045.07',
    ]);
    expect(rated(revalued)).toEqual(['D 4111 16.33 [EUR 0.00 @ 4.9900]', 'C 7651 16.33']);
    expect(rated(credit)).toEqual([
      'D 4111 -1207.58 [EUR -242.00 @ 4.9900]',
      'C 704 -1003.41',
      'C 4427 -209.01',
      'C 7651 4.84',
    ]);
    expect(credit.effect!.taxEntries[0]).toMatchObject({ base: '-995.30', amount: '-209.01' });
    const april = sourceXml(
      (await s.engine.evidence.read(s.owner, (await prepare('2026-04')).evidenceId)).bytes,
    );
    // The ledger's revenue line and the invoice's line: the VAT base at EB-1's rate, 21% of it
    // the VAT, not the line's lei at the receivable's rate (−200.00 × 4.9900 = −998.00).
    const transaction = all(april, 'Transaction').find((node) =>
      all(node, 'SourceDocumentID').some((id) => id.text.trim() === 'CN-EB1'),
    )!;
    expect(vat(all(transaction, 'TransactionLine'))).toEqual(['310346 -995.30 -209.01']);
    const invoice = all(april, 'Invoice').find((node) => text(node, 'InvoiceNo') === 'CN-EB1')!;
    expect(vat(all(invoice, 'InvoiceLine'))).toEqual(['310346 -995.30 -209.01']);
    expect(
      all(invoice, 'InvoiceLine').map(
        (line) => text(all(line, 'InvoiceLineAmount')[0]!, 'Amount') ?? null,
      ),
    ).toEqual(['-998.00']);
  });

  official(
    "its months pass ANAF's SAF-T validator",
    async () => {
      const { prepare } = await consumer(
        new AnafKits({ saft: new DukIntegrator(saftKit, saftKitId) }),
      );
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
