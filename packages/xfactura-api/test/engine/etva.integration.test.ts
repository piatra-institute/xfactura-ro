import { afterAll, describe, expect, test } from 'bun:test';
import type { DeclarationValidator } from '../../source/engine/adapters/declaration-validator';
import { FakeEFactura } from './fakes/efactura';
import { invoiceXml } from './fixtures/invoice';
import { sellerDetails } from './fixtures/sales';
import { scenario, type Scenario } from './scenario';

const open: Scenario[] = [];
afterAll(async () => {
  await Promise.all(open.map((s) => s.dispose()));
});

const accept: DeclarationValidator = {
  id: 'validator de test',
  validate: async () => ({ ok: true, messages: [] }),
  pdf: async () => ({ ok: false, messages: [] }),
};

const cui = '18547290';

type Check = {
  rows: { element: string; declared: number; prefilled: number; significant: boolean | null }[];
  threshold: { percent: string; lei: string } | null;
  significant: number | null;
  notice?: string;
  documents: {
    notBooked: { number: string }[];
    deductedLater: { number: string; taxPeriod: string }[];
    outsideEfactura: { number: string }[];
  };
};

describe('RO e-TVA', () => {
  test("finds the return's significant differences and the invoices behind them", async () => {
    const fake = new FakeEFactura();
    fake.now = Date.parse('2026-10-31T10:00:00Z');
    const s = await scenario({
      cui,
      efactura: fake,
      clock: () => fake.now,
      declarationValidator: accept,
    });
    open.push(s);
    await s.invoke(s.owner, 'profile.record', {
      axis: 'vat.status',
      value: 'normal_vat',
      effectiveFrom: '2026-01-01',
      evidenceId: (await s.evidence('certificat.pdf')).id,
    });
    await s.invoke(s.owner, 'sales.seller.record', {
      details: { ...sellerDetails, vatId: `RO${cui}` },
    });
    // A purchase ANAF holds through e-Factura, not booked yet.
    fake.deliver(
      cui,
      invoiceXml({
        company: cui,
        number: 'F-SPV',
        date: '2026-10-05',
        net: '10000.00',
        tax: '2100.00',
        gross: '12100.00',
      }),
    );
    await s.invoke(s.owner, 'spv.sync', {
      from: '2026-10-01T00:00:00Z',
      to: new Date(fake.now).toISOString(),
    });
    // A purchase booked from a file received outside e-Factura.
    const { id } = await s.invoke<{ id: string }>(s.owner, 'evidence.record', {
      filename: 'F-MAN.xml',
      mediaType: 'application/xml',
      base64: Buffer.from(
        invoiceXml({ company: cui, number: 'F-MAN', date: '2026-10-07' }),
      ).toString('base64'),
    });
    const document = await s.invoke<{ id: string }>(s.owner, 'invoices.import', { evidenceId: id });
    await s.book('invoices.recognize', { documentId: document.id, account: '628' });

    const check = (prefilled: Record<string, number>) =>
      s.invoke<Check>(s.owner, 'vat.etva.check', { period: '2026-10', prefilled });
    expect((await s.refused(check({})))?.code).toBe('D300_MISSING');
    await s.invoke(s.owner, 'declarations.prepare', {
      kind: 'D300',
      period: '2026-10',
      options: {
        declarant: { lastName: 'Popescu', firstName: 'Ana', role: 'Administrator' },
        caen: '6201',
        bank: 'Banca Exemplu',
        account: 'RO49AAAA1B31007593840000',
      },
    });
    // The pre-filled return holds the e-Factura purchase; the books hold the other one.
    const result = await check({ R22_1: 10000, R22_2: 2100 });
    expect(result.rows.find((row) => row.element === 'R22_2')).toMatchObject({
      declared: 21,
      prefilled: 2100,
      significant: null,
    });
    // October 2026 has no threshold (OUG nr. 13/2026 art. IV): the differences, no count of zero.
    expect(result).toMatchObject({ threshold: null, significant: null });
    expect(result.notice).toContain('OUG nr. 13/2026');
    expect(result.documents.notBooked.map((item) => item.number)).toEqual(['F-SPV']);
    expect(result.documents.outsideEfactura.map((item) => item.number)).toEqual(['F-MAN']);
    expect(result.documents.deductedLater).toEqual([]);

    // January 2026 still had it, but not for a company on VAT on collection.
    await s.invoke(s.owner, 'declarations.prepare', {
      kind: 'D300',
      period: '2026-01',
      options: {
        declarant: { lastName: 'Popescu', firstName: 'Ana', role: 'Administrator' },
        caen: '6201',
        bank: 'Banca Exemplu',
        account: 'RO49AAAA1B31007593840000',
      },
    });
    const january = () =>
      s.invoke<Check>(s.owner, 'vat.etva.check', {
        period: '2026-01',
        prefilled: { R22_1: 50000, R22_2: 10500 },
      });
    expect(await january()).toMatchObject({
      threshold: { percent: '20', lei: '5000' },
      significant: 1,
    });
    await s.invoke(s.owner, 'profile.record', {
      axis: 'vat.cash',
      value: 'yes',
      effectiveFrom: '2026-01-01',
      evidenceId: (await s.evidence('registru-tva-incasare.pdf')).id,
    });
    const onCollection = await january();
    expect(onCollection).toMatchObject({ threshold: null, significant: null });
    expect(onCollection.notice).toContain('firmele care aplică TVA la încasare');
    expect((await check({ R22_1: 10000, R22_2: 2100 })).notice).toContain(
      'suspendate și înainte de abrogare',
    );
  });

  // An invoice of 30 October, 10,000 + 2,100, in SPV from 2 November: deducted in November.
  const held = async () => {
    const fake = new FakeEFactura();
    fake.now = Date.parse('2026-11-02T10:00:00Z');
    const s = await scenario({
      cui,
      efactura: fake,
      clock: () => fake.now,
      declarationValidator: accept,
    });
    open.push(s);
    await s.invoke(s.owner, 'profile.record', {
      axis: 'vat.status',
      value: 'normal_vat',
      effectiveFrom: '2026-01-01',
      evidenceId: (await s.evidence('certificat.pdf')).id,
    });
    await s.invoke(s.owner, 'sales.seller.record', {
      details: { ...sellerDetails, vatId: `RO${cui}` },
    });
    fake.deliver(
      cui,
      invoiceXml({
        company: cui,
        number: 'F-END',
        date: '2026-10-30',
        net: '10000.00',
        tax: '2100.00',
        gross: '12100.00',
      }),
    );
    await s.invoke(s.owner, 'spv.sync', {
      from: '2026-10-01T00:00:00Z',
      to: new Date(fake.now).toISOString(),
    });
    const [invoice] = await s.list<{ id: string }>(s.owner, 'documents.list', {
      kinds: ['invoice.received'],
    });
    const booked = await s.book('invoices.recognize', { documentId: invoice!.id, account: '628' });
    /** The VAT the month's return deducts on rows 24 and 33, and its check's documents. */
    const month = async (period: string) => {
      fake.now = Date.parse(period === '2026-10' ? '2026-11-20T10:00:00Z' : '2026-12-02T10:00:00Z');
      const prepared = await s.invoke<{ steps: { detail: string }[] }>(
        s.owner,
        'declarations.prepare',
        {
          kind: 'D300',
          period,
          options: {
            declarant: { lastName: 'Popescu', firstName: 'Ana', role: 'Administrator' },
            caen: '6201',
            bank: 'Banca Exemplu',
            account: 'RO49AAAA1B31007593840000',
          },
        },
      );
      const { rows } = JSON.parse(prepared.steps[0]!.detail) as { rows: Record<string, number> };
      const { documents } = await s.invoke<Check>(s.owner, 'vat.etva.check', {
        period,
        prefilled: {},
      });
      return {
        deducted: [rows.R22_2 ?? 0, rows.R30_2 ?? 0],
        notBooked: documents.notBooked.map((item) => item.number),
        later: documents.deductedLater.map((item) => `${item.number} ${item.taxPeriod}`),
      };
    };
    return { s, invoice: invoice!, booked, month };
  };

  test('an invoice booked and deducted in the next return is listed with its period, not as unbooked', async () => {
    const { month } = await held();
    expect(await month('2026-10')).toEqual({
      deducted: [0, 0],
      notBooked: [],
      later: ['F-END 2026-11'],
    });
    expect(await month('2026-11')).toEqual({ deducted: [0, 2100], notBooked: [], later: [] });
  });

  test('a storno dated before the deduction cancels it in its return, and unbooks the invoice', async () => {
    const { s, invoice, booked, month } = await held();
    await s.book('ledger.reverse', {
      entryId: booked.entry!.id,
      date: '2026-10-31',
      method: 'red',
      evidenceId: (await s.evidence('corectie.pdf')).id,
      reason: 'Factură înregistrată greșit',
    });
    // Proposed again but not posted: still not booked.
    await s.propose('invoices.recognize', { documentId: invoice.id, account: '628' });
    expect(await month('2026-10')).toEqual({ deducted: [0, 0], notBooked: ['F-END'], later: [] });
    expect((await month('2026-11')).deducted).toEqual([0, 0]);
  });

  test('a credit note dated before the deduction reduces it in its return', async () => {
    const { s, invoice, month } = await held();
    const { id } = await s.invoke<{ id: string }>(s.owner, 'evidence.record', {
      filename: 'CN-END.xml',
      mediaType: 'application/xml',
      base64: Buffer.from(
        invoiceXml({
          company: cui,
          number: 'CN-END',
          credit: true,
          date: '2026-10-31',
          net: '4000.00',
          tax: '840.00',
          gross: '4840.00',
          originalNumber: 'F-END',
          originalDate: '2026-10-30',
        }),
      ).toString('base64'),
    });
    const note = await s.invoke<{ id: string }>(s.owner, 'invoices.import', { evidenceId: id });
    await s.book('invoices.credit', {
      documentId: note.id,
      originalDocumentId: invoice.id,
      account: '628',
    });
    expect((await month('2026-10')).deducted).toEqual([0, 0]);
    expect((await month('2026-11')).deducted).toEqual([0, 1260]);
  });
});
