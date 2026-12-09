import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import fc from 'fast-check';
import {
  calculateInvoice,
  checkInvoice,
  compareInvoices,
  fromInvoicer,
  personBuyer,
  readInvoice,
  verifyInvoice,
  writeInvoice,
  type InvoiceDraft,
  type InvoicerInvoice,
} from '../src/einvoice';
import { DomainError } from '../src/errors';
import { bucharestSector, countryCode, countyCode } from '../src/ro/geo';
import { isValidCnp, isValidCui } from '../src/ro/identifiers';

const bytes = (text: string) => new TextEncoder().encode(text);
const roundTrip = (draft: InvoiceDraft) => {
  const invoice = calculateInvoice(draft);
  return { invoice, read: readInvoice(bytes(writeInvoice(invoice))) };
};

const seller = {
  name: 'Exemplu Servicii SRL',
  vatId: 'RO18547290',
  address: { lines: ['Str. Lungă 10'], city: 'Galați', subdivision: 'RO-GL', country: 'RO' },
};
const buyer = {
  name: 'Client Test SRL',
  vatId: 'RO14399840',
  address: { lines: ['Bd. Unirii 5'], city: 'SECTOR3', subdivision: 'RO-B', country: 'RO' },
};
const draft = (lines: InvoiceDraft['lines'], extra: Partial<InvoiceDraft> = {}): InvoiceDraft => ({
  typeCode: '380',
  number: 'XF-1',
  issueDate: '2026-03-10',
  currency: 'RON',
  seller,
  buyer,
  lines,
  ...extra,
});
const service = (price: string, quantity = '1', rate = '21') => ({
  name: 'Servicii',
  quantity,
  unitCode: 'C62',
  price,
  vat: { category: 'S' as const, rate },
});

describe('e-Factura calculation', () => {
  test('rounds each line, adjustment and VAT category once, half away from zero', () => {
    const invoice = calculateInvoice(
      draft([
        service('12.345', '2.5', '19'), // 30.8625 → 30.86
        service('10.005', '1', '19'), // 10.005 → 10.01
        {
          ...service('199.99', '3', '19'), // 599.97, 10% = 59.997 → 60.00
          adjustments: [{ charge: false, reason: 'Discount volum', percent: '10' }],
        },
      ]),
    );
    expect(invoice.lines.map((line) => line.netAmount)).toEqual(['30.86', '10.01', '539.97']);
    expect(invoice.lines[2]!.adjustments).toEqual([
      { charge: false, reason: 'Discount volum', amount: '60.00', percent: '10', base: '599.97' },
    ]);
    // 580.84 × 19% = 110.3596
    expect(invoice.vatBreakdown).toEqual([
      { category: 'S', rate: '19', taxable: '580.84', tax: '110.36' },
    ]);
    expect(invoice.totals).toEqual({
      lines: '580.84',
      allowances: '0.00',
      charges: '0.00',
      taxExclusive: '580.84',
      tax: '110.36',
      taxInclusive: '691.20',
      prepaid: '0.00',
      rounding: '0.00',
      payable: '691.20',
    });
  });

  test('keeps a breakdown per rate and applies document adjustments to their category', () => {
    const invoice = calculateInvoice(
      draft([service('1000', '1', '19'), service('1000', '1', '21')], {
        adjustments: [
          { charge: false, reason: 'Reducere', percent: '5', vat: { category: 'S', rate: '21' } },
          { charge: true, reason: 'Transport', amount: '50', vat: { category: 'S', rate: '19' } },
        ],
        prepaid: '100',
      }),
    );
    expect(invoice.vatBreakdown).toEqual([
      { category: 'S', rate: '19', taxable: '1050.00', tax: '199.50' },
      { category: 'S', rate: '21', taxable: '950.00', tax: '199.50' },
    ]);
    expect(invoice.totals).toMatchObject({
      lines: '2000.00',
      allowances: '50.00',
      charges: '50.00',
      taxExclusive: '2000.00',
      tax: '399.00',
      taxInclusive: '2399.00',
      prepaid: '100.00',
      payable: '2299.00',
    });
  });

  test('rounds negative storno amounts symmetrically', () => {
    const invoice = calculateInvoice(draft([service('0.335', '-1', '21'), service('100', '-1')]));
    expect(invoice.lines.map((line) => line.netAmount)).toEqual(['-0.34', '-100.00']);
    // -100.34 × 21% = -21.0714
    expect(invoice.totals).toMatchObject({ tax: '-21.07', payable: '-121.41' });
  });

  test('states 0 for zero-rated categories, none for O, and moves exemptions to the breakdown', () => {
    const invoice = calculateInvoice(
      draft([
        { ...service('100'), vat: { category: 'E', exemptionCode: 'VATEX-EU-132' } },
        { ...service('50'), vat: { category: 'E', exemptionCode: 'VATEX-EU-132' } },
      ]),
    );
    expect(invoice.lines[0]!.vat).toEqual({ category: 'E', rate: '0' });
    expect(invoice.vatBreakdown).toEqual([
      { category: 'E', rate: '0', taxable: '150.00', tax: '0.00', exemptionCode: 'VATEX-EU-132' },
    ]);
    expect(() =>
      calculateInvoice(draft([{ ...service('1'), vat: { category: 'O', rate: '0' } }])),
    ).toThrow('nu au cotă');
    expect(() => calculateInvoice(draft([{ ...service('1'), vat: { category: 'S' } }]))).toThrow(
      'cotă pozitivă',
    );
  });

  test('rejects amounts it would otherwise have to round silently', () => {
    expect(() => calculateInvoice(draft([service('1.123456789')]))).toThrow();
    expect(() =>
      calculateInvoice(
        draft([
          { ...service('10'), adjustments: [{ charge: false, reason: 'X', amount: '1.005' }] },
        ]),
      ),
    ).toThrow();
  });
});

describe('e-Factura UBL', () => {
  test('writes and reads back invoices and credit notes unchanged', () => {
    for (const extra of [
      {},
      {
        typeCode: '381' as const,
        precedingInvoices: [{ number: 'XF-0', issueDate: '2026-02-01' }],
        dueDate: '2026-04-10',
        payment: { meansCode: '30', accounts: [{ id: 'RO49AAAA1B31007593840000' }] },
      },
      {
        currency: 'EUR',
        vatCurrency: 'RON' as const,
        vatAccountingTotal: '104.30',
        notes: ['Curs BNR 4,9670 lei/euro'],
        invoicingPeriod: { start: '2026-02-01', end: '2026-02-28' },
        deliveryDate: '2026-02-28',
        taxPointCode: '3' as const,
      },
      // A credit note in euro, its VAT in lei at its invoice's rate (Codul fiscal art. 282 alin.
      // (9)): 22.05 EUR × 4.9670 = 109.52.
      {
        typeCode: '381' as const,
        precedingInvoices: [{ number: 'XF-0', issueDate: '2026-02-01' }],
        currency: 'EUR',
        vatCurrency: 'RON' as const,
        vatAccountingTotal: '109.52',
        notes: ['Curs BNR 4,9670 lei/euro, al facturii XF-0'],
        payment: { meansCode: '30', accounts: [{ id: 'RO49AAAA1B31007593840000' }] },
      },
    ]) {
      const { invoice, read } = roundTrip(
        draft(
          [
            {
              ...service('100'),
              description: 'Detalii & condiții <speciale>',
              adjustments: [{ charge: true, reason: 'Urgență', amount: '5' }],
            },
          ],
          extra,
        ),
      );
      expect(read).toEqual(invoice);
      expect(verifyInvoice(read)).toEqual([]);
    }
  });

  test('is canonical and follows the UBL element order', () => {
    const invoice = calculateInvoice(
      draft([service('100')], { dueDate: '2026-04-09', notes: ['N'] }),
    );
    const xml = writeInvoice(invoice);
    expect(writeInvoice(readInvoice(bytes(xml)))).toBe(xml);
    const order = [...xml.matchAll(/^  <(cac|cbc):(\w+)/gm)].map((match) => match[2]);
    expect(order).toEqual([
      'CustomizationID',
      'ID',
      'IssueDate',
      'DueDate',
      'InvoiceTypeCode',
      'Note',
      'DocumentCurrencyCode',
      'AccountingSupplierParty',
      'AccountingCustomerParty',
      'TaxTotal',
      'LegalMonetaryTotal',
      'InvoiceLine',
    ]);
  });

  test('reports stated amounts that disagree with the recalculation', () => {
    const xml = writeInvoice(calculateInvoice(draft([service('100')]))).replace(
      '<cbc:PayableAmount currencyID="RON">121.00</cbc:PayableAmount>',
      '<cbc:PayableAmount currencyID="RON">121.01</cbc:PayableAmount>',
    );
    expect(verifyInvoice(readInvoice(bytes(xml)))).toEqual(['total payable: 121.01 ≠ 121.00']);
  });

  test('property: any calculated invoice survives writing and reading', () => {
    const decimal = (max: number, scale: number) =>
      fc
        .tuple(fc.integer({ min: 0, max }), fc.integer({ min: 0, max: 10 ** scale - 1 }))
        .map(([whole, fraction]) => `${whole}.${String(fraction).padStart(scale, '0')}`);
    const text = fc.string({ minLength: 1, maxLength: 40 }).filter((value) => {
      const trimmed = value.trim();
      return trimmed.length > 0 && !/[\u0000-\u001f￾￿]/.test(value) && trimmed === value;
    });
    const line = fc.record({
      name: text,
      quantity: fc
        .tuple(decimal(9999, 3), fc.boolean())
        .map(([value, negative]) => (negative ? `-${value}` : value)),
      unitCode: fc.constantFrom('C62', 'H87', 'HUR'),
      price: decimal(99999, 4),
      vat: fc.constantFrom(
        { category: 'S' as const, rate: '21' },
        { category: 'S' as const, rate: '11' },
        { category: 'Z' as const },
        { category: 'AE' as const, exemptionCode: 'VATEX-EU-AE' },
      ),
      adjustments: fc.array(
        fc.oneof(
          fc.record({ charge: fc.boolean(), reason: text, amount: decimal(99, 2) }),
          fc.record({ charge: fc.boolean(), reason: text, percent: decimal(50, 2) }),
        ),
        { maxLength: 2 },
      ),
    });
    fc.assert(
      fc.property(
        fc.array(line, { minLength: 1, maxLength: 6 }),
        fc.constantFrom('380', '381'),
        (lines, typeCode) => {
          const { invoice, read } = roundTrip(
            draft(lines, { typeCode: typeCode as '380' | '381' }),
          );
          expect(read).toEqual(invoice);
          expect(verifyInvoice(read)).toEqual([]);
        },
      ),
      { numRuns: 300 },
    );
  });
});

describe('invoice checks', () => {
  test('flag Romanian addresses, lei VAT for foreign currency and VAT identifiers', () => {
    const invoice = calculateInvoice(
      draft([service('100')], {
        currency: 'EUR',
        seller: { ...seller, vatId: undefined },
        buyer: { ...buyer, address: { ...buyer.address, city: 'București' } },
      }),
    );
    expect(checkInvoice(invoice).map((check) => check.code)).toEqual([
      'RO_SECTOR',
      'VAT_CURRENCY',
      'SELLER_VAT_ID',
    ]);
    expect(checkInvoice(calculateInvoice(draft([service('100')])))).toEqual([]);
  });

  test('a seller without a VAT code invoices outside the scope of VAT, without VAT codes', () => {
    const { draft: converted, notes } = fromInvoicer({
      id: 'non-payer',
      seller: {
        name: 'PFA Exemplu',
        vatNumber: '18547290',
        vatPayer: false,
        address: 'Str. A 1',
        city: 'Cluj-Napoca',
        county: 'Cluj',
        country: 'România',
      },
      buyer: {
        name: 'Client Test SRL',
        vatNumber: 'RO14399840',
        vatPayer: true,
        address: 'Bd. B 2',
        city: 'Brașov',
        county: 'Brașov',
        country: 'România',
      },
      metadata: {
        number: '1',
        currency: 'RON',
        issueDate: Date.parse('2026-03-10T10:00:00Z'),
        dueDate: Date.parse('2026-03-20T10:00:00Z'),
      },
      products: [{ name: 'Servicii', price: 500, quantity: 1, vatRate: 0 }],
    });
    const invoice = calculateInvoice(converted);
    expect(invoice.seller).toMatchObject({ legalId: '18547290' });
    expect(invoice.buyer).toMatchObject({ legalId: '14399840' });
    expect(invoice.buyer.vatId).toBeUndefined();
    expect(invoice.vatBreakdown).toEqual([
      {
        category: 'O',
        taxable: '500.00',
        tax: '0.00',
        exemptionCode: 'VATEX-EU-O',
        exemptionReason: 'Neplătitor de TVA',
      },
    ]);
    expect(notes.map((note) => note.code)).toContain('BUYER_VAT_ID_OMITTED');
    expect(checkInvoice(invoice)).toEqual([]);
  });
});

describe('Romanian identifiers and places', () => {
  test('normalizes counties, Bucharest sectors and countries without defaulting', () => {
    expect(
      ['Galaţi', 'Neamț', 'Arges', 'Municipiul Bucureşti', 'Mun. București', 'RO-CJ', 'IF'].map(
        countyCode,
      ),
    ).toEqual(['RO-GL', 'RO-NT', 'RO-AG', 'RO-B', 'RO-B', 'RO-CJ', 'RO-IF']);
    expect(countyCode('Atlantis')).toBeUndefined();
    expect(
      ['Sector 3', 'Sectorul 6', 'sector1', 'București Sectorul 2', 'Sector 7', 'Ilfov'].map(
        bucharestSector,
      ),
    ).toEqual(['SECTOR3', 'SECTOR6', 'SECTOR1', 'SECTOR2', undefined, undefined]);
    expect(
      ['România', 'Germania', 'Republica Moldova', 'Regatul Unit', 'de'].map(countryCode),
    ).toEqual(['RO', 'DE', 'MD', 'GB', 'DE']);
    expect(countryCode('Republica')).toBeUndefined();
  });

  test('checks CNP control digits', () => {
    // Synthetic: sex and century 1, born 1980-01-01, county 40, serial 001, control 6.
    expect(
      ['1800101400016', '1800101400013', '180010140001', '0800101400016'].map(isValidCnp),
    ).toEqual([true, false, false, false]);
  });

  test('checks CUI control digits', () => {
    expect(['18547290', 'RO14399840', '12345678', '0123', 'RO'].map(isValidCui)).toEqual([
      true,
      true,
      false,
      false,
      false,
    ]);
  });
});

/**
 * The synthetic invoices in fixtures/einvoice/invoicer.json, written by the previous PHP
 * generator (josemmo/einvoicing through xfactura-web/scripts/php-oracle.ts). The TypeScript
 * writer must agree on every field except these intentional differences.
 */
const fixtures = path.join(import.meta.dir, 'fixtures/einvoice');
const intended: Record<string, Record<string, string | undefined>> = {
  // Prices are written as entered or derived (4 decimals), not rounded to 2.
  'decimal-quantity': { 'lines.0.price': '12.345', 'lines.1.price': '10.005' },
  'rounding-many-lines': {
    'lines.0.price': '0.335',
    'lines.1.price': '0.335',
    'lines.2.price': '0.335',
    'lines.3.price': '33.333',
  },
  'vat-included': { 'lines.1.price': '84.0336' },
  // An RO-prefixed code is a VAT identifier (BT-31), not a legal registration number (BT-30).
  'seller-vat-payer-absent': { 'seller.legalId': undefined, 'seller.vatId': 'RO18547290' },
  // The issue date is the Romanian calendar date, not the UTC date.
  'local-midnight': { issueDate: '2026-01-01', dueDate: '2026-01-31' },
  // A foreign buyer keeps its country and VAT code.
  euro: { 'buyer.address.country': 'DE', 'buyer.vatId': 'DE123456789' },
};

describe('agreement with the previous PHP generator', () => {
  const sources = JSON.parse(
    readFileSync(path.join(fixtures, 'invoicer.json'), 'utf8'),
  ) as InvoicerInvoice[];
  test('covers every fixture', () => {
    expect(readdirSync(path.join(fixtures, 'php')).sort()).toEqual(
      sources.map((item) => `${item.id}.xml`).sort(),
    );
  });
  for (const source of sources)
    test(source.id, () => {
      const expected = readInvoice(readFileSync(path.join(fixtures, 'php', `${source.id}.xml`)));
      const actual = calculateInvoice(fromInvoicer(source).draft);
      const differences = Object.fromEntries(
        compareInvoices(expected, actual)
          // The seller's IBAN is now written as a payment instruction (BG-16).
          .filter((difference) => !difference.path.startsWith('payment.'))
          .map((difference) => [difference.path, difference.actual]),
      );
      expect(differences).toEqual(intended[source.id] ?? {});
      expect(verifyInvoice(readInvoice(bytes(writeInvoice(actual))))).toEqual([]);
    });
});

/** Stored invoicer documents: synthetic companies, the repository's synthetic CUIs and CNP. */
describe('invoicer storno, corrected invoices and private buyers', () => {
  const company = {
    name: 'Exemplu Servicii SRL',
    vatNumber: 'RO18547290',
    vatPayer: true,
    address: 'Str. Lungă 10',
    city: 'Galați',
    county: 'Galați',
    country: 'România',
  };
  const stored = (
    products: InvoicerInvoice['products'],
    metadata: Partial<InvoicerInvoice['metadata']> = {},
    buyer: Partial<InvoicerInvoice['buyer']> = {},
  ): InvoicerInvoice => ({
    id: 'storno',
    seller: company,
    buyer: { ...company, name: 'Client Test SRL', vatNumber: 'RO14399840', ...buyer },
    metadata: {
      number: 'XF-2',
      currency: 'RON',
      issueDate: Date.parse('2026-10-15T09:00:00Z'),
      dueDate: Date.parse('2026-11-14T09:00:00Z'),
      ...metadata,
    },
    products,
  });
  const line = (quantity: number, price = 100) => ({
    name: 'Servicii',
    price,
    quantity,
    vatRate: 21,
    vatIncluded: false,
  });
  const original = { number: 'XF-1', issueDate: Date.parse('2026-09-30T22:30:00Z') };
  const xmlOf = (source: InvoicerInvoice) =>
    writeInvoice(calculateInvoice(fromInvoicer(source).draft));
  const refusal = (source: InvoicerInvoice) => {
    try {
      fromInvoicer(source);
    } catch (error) {
      return error instanceof DomainError
        ? [error.code, error.message, error.details]
        : String(error);
    }
    return undefined;
  };

  test('converts the corrected invoices to BG-3 and writes them as billing references', () => {
    const source = stored([line(-2)], {
      correctedInvoices: [
        original,
        { number: ' XF-0 ', issueDate: Date.parse('2026-08-31T21:30:00Z') },
      ],
    });
    // Each stored instant is the next day in Romania, as the invoicer wrote the originals' dates.
    expect(fromInvoicer(source).draft.precedingInvoices).toEqual([
      { number: 'XF-1', issueDate: '2026-10-01' },
      { number: 'XF-0', issueDate: '2026-09-01' },
    ]);
    const xml = xmlOf(source);
    expect(xml).toContain(
      [
        '  <cac:BillingReference>',
        '    <cac:InvoiceDocumentReference>',
        '      <cbc:ID>XF-1</cbc:ID>',
        '      <cbc:IssueDate>2026-10-01</cbc:IssueDate>',
        '    </cac:InvoiceDocumentReference>',
        '  </cac:BillingReference>',
        '  <cac:BillingReference>',
        '    <cac:InvoiceDocumentReference>',
        '      <cbc:ID>XF-0</cbc:ID>',
        '      <cbc:IssueDate>2026-09-01</cbc:IssueDate>',
        '    </cac:InvoiceDocumentReference>',
        '  </cac:BillingReference>',
      ].join('\n'),
    );
    expect(xml).toContain('<cbc:InvoiceTypeCode>380</cbc:InvoiceTypeCode>');
    expect(xml).toContain('<cbc:InvoicedQuantity unitCode="C62">-2</cbc:InvoicedQuantity>');
    expect(xml).toContain('<cbc:PayableAmount currencyID="RON">-242.00</cbc:PayableAmount>');
    expect(verifyInvoice(readInvoice(bytes(xml)))).toEqual([]);

    // An invoice that is not negative may name a reference without its date.
    const positive = stored([line(1)], {
      correctedInvoices: [{ number: 'XF-0', issueDate: null }],
    });
    expect(fromInvoicer(positive).draft.precedingInvoices).toEqual([{ number: 'XF-0' }]);
    expect(xmlOf(positive)).toContain(
      [
        '  <cac:BillingReference>',
        '    <cac:InvoiceDocumentReference>',
        '      <cbc:ID>XF-0</cbc:ID>',
        '    </cac:InvoiceDocumentReference>',
        '  </cac:BillingReference>',
      ].join('\n'),
    );
  });

  test('refuses a negative invoice whose corrected invoice has no date, naming it', () => {
    expect(refusal(stored([line(-2)], { correctedInvoices: [{ number: 'XF-1' }] }))).toEqual([
      'INVOICER_CORRECTED_DATE',
      'Completați data facturii corectate XF-1.',
      { index: 0, field: 'issueDate' },
    ]);
    expect(
      refusal(
        stored([line(-2)], {
          correctedInvoices: [original, { number: 'XF-0', issueDate: null }],
        }),
      ),
    ).toEqual([
      'INVOICER_CORRECTED_DATE',
      'Completați data facturii corectate XF-0.',
      { index: 1, field: 'issueDate' },
    ]);
  });

  test('refuses a negative invoice that names no corrected invoice, with what to fill', () => {
    const none = [
      'INVOICER_CORRECTED_INVOICE',
      'Totalul facturii este negativ: completați numărul și data facturii corectate.',
      { field: 'correctedInvoices' },
    ];
    expect(refusal(stored([line(-2)]))).toEqual(none);
    expect(refusal(stored([line(-2)], { correctedInvoices: [] }))).toEqual(none);
    // A negative total after a line allowance is negative as well.
    expect(
      refusal(
        stored([{ ...line(1, 10), allowance: { amount: 20, reason: 'Retur', fixedAmount: true } }]),
      ),
    ).toEqual(none);
    expect(refusal(stored([line(-2)], { correctedInvoices: [original] }))).toBeUndefined();
    expect(refusal(stored([line(-2)], { correctedInvoices: [{ number: ' ' }] }))).toEqual([
      'INVOICER_CORRECTED_NUMBER',
      'Completați numărul facturii corectate 1.',
      { index: 0, field: 'number' },
    ]);
  });

  test('accepts a positive invoice with a negative line, such as an advance deducted', () => {
    const source = stored([line(1, 1000), { ...line(-1, 300), name: 'Avans încasat' }]);
    expect(refusal(source)).toBeUndefined();
    const xml = xmlOf(source);
    expect(xml).not.toContain('BillingReference');
    expect(xml).toContain(
      '<cbc:TaxExclusiveAmount currencyID="RON">700.00</cbc:TaxExclusiveAmount>',
    );
    // A total of zero is not negative either.
    expect(refusal(stored([line(1), line(-1)]))).toBeUndefined();
  });

  test('writes a CNP buyer as the legal identifier BT-47, never as a VAT identifier', () => {
    const cnp = '1800101400016';
    for (const vatNumber of [`RO${cnp}`, cnp, `ro ${cnp}`])
      for (const vatPayer of [true, false]) {
        const source = stored([line(1)], {}, { name: 'Ion Exemplu', vatNumber, vatPayer });
        const { draft, notes } = fromInvoicer(source);
        expect(draft.buyer.legalId).toBe(cnp);
        expect(draft.buyer.vatId).toBeUndefined();
        const xml = xmlOf(source);
        const customer = xml.slice(
          xml.indexOf('<cac:AccountingCustomerParty>'),
          xml.indexOf('</cac:AccountingCustomerParty>'),
        );
        expect(customer).not.toContain('PartyTaxScheme');
        expect(customer).toContain(`<cbc:CompanyID>${cnp}</cbc:CompanyID>`);
        expect(xml).not.toContain(`RO${cnp}`);
        expect(xml.match(/<cac:PartyTaxScheme>/g)).toHaveLength(1);
        expect(notes.map((note) => note.code)).toContain('PERSONAL_ID');
        expect(notes.filter((note) => note.message.includes(cnp))).toEqual([]);
        // The stored code is not rewritten.
        expect(source.buyer.vatNumber).toBe(vatNumber);
      }
    const issued = Date.parse('2026-10-15T09:00:00Z');
    expect(
      [`RO${cnp}`, cnp, ' 1800101400016 ', '1800101400013', 'RO14399840', '14399840'].map(
        (vatNumber) => personBuyer({ vatNumber, country: 'România' }, issued),
      ),
    ).toEqual(['cnp', 'cnp', 'cnp', undefined, undefined, undefined]);
    expect(personBuyer({ vatNumber: cnp, country: 'Germania' }, issued)).toBeUndefined();
  });

  test('writes the thirteen-zero code of a person who gave no CNP as BT-47, never called a CNP', () => {
    const zeros = '0000000000000';
    for (const vatNumber of [zeros, `RO${zeros}`, '000 000 000 0000', `ro ${zeros}`])
      for (const vatPayer of [true, false]) {
        const source = stored([line(1)], {}, { name: 'Client Exemplu', vatNumber, vatPayer });
        const { draft, notes } = fromInvoicer(source);
        expect(draft.buyer.legalId).toBe(zeros);
        expect(draft.buyer.vatId).toBeUndefined();
        const xml = xmlOf(source);
        const customer = xml.slice(
          xml.indexOf('<cac:AccountingCustomerParty>'),
          xml.indexOf('</cac:AccountingCustomerParty>'),
        );
        expect(customer).not.toContain('PartyTaxScheme');
        expect(customer).toContain(`<cbc:CompanyID>${zeros}</cbc:CompanyID>`);
        expect(xml).not.toContain(`RO${zeros}`);
        // The note says what the code means, that the buyer did not give a CNP; it never calls
        // the code one.
        expect(notes.map((note) => [note.code, note.message])).toEqual([
          ['UNIDENTIFIED_PERSON', 'Cumpărătorul, persoană fizică, nu și-a comunicat CNP-ul.'],
        ]);
      }
    const issued = Date.parse('2026-10-15T09:00:00Z');
    expect(personBuyer({ vatNumber: `RO${zeros}`, country: 'România' }, issued)).toBe(
      'unidentified',
    );
    // Thirteen digits that are neither a CNP nor the register's code: a company's code, as before.
    expect(personBuyer({ vatNumber: '1234567890123', country: 'România' }, issued)).toBeUndefined();
    // Before the register's version the code cannot be told apart: refused, not guessed.
    const early = Date.parse('2026-03-10T09:00:00Z');
    expect(personBuyer({ vatNumber: zeros, country: 'România' }, early)).toBe('rule_gap');
    expect(
      refusal(stored([line(1)], { issueDate: early }, { vatNumber: zeros, vatPayer: true })),
    ).toEqual([
      'INVOICER_B2C_RULE',
      'Codul cumpărătorului nu este un CNP valid: verificați-l. Dacă cumpărătorul nu și-a comunicat CNP-ul, factura electronică din 10.03.2026 nu poate fi generată deocamdată.',
      undefined,
    ]);
    // Nor after the horizon its review reaches (31 December 2026), until a review extends it.
    const late = Date.parse('2027-01-02T09:00:00Z');
    expect(personBuyer({ vatNumber: zeros, country: 'România' }, late)).toBe('rule_gap');
    expect(refusal(stored([line(1)], { issueDate: late }, { vatNumber: zeros }))?.[0]).toBe(
      'INVOICER_B2C_RULE',
    );
  });

  test("keeps the seller's identifiers, and no note repeats a seller's CNP", () => {
    const cnp = '1800101400016';
    const seller = (vatNumber: string, vatPayer: boolean) =>
      fromInvoicer({
        ...stored([line(1)]),
        seller: { ...company, vatNumber, vatPayer },
      });
    expect(seller(`RO${cnp}`, false).draft.seller.vatId).toBe(`RO${cnp}`);
    expect(seller(cnp, true).draft.seller.vatId).toBe(`RO${cnp}`);
    for (const { notes } of [seller(`RO${cnp}`, false), seller(cnp, true)])
      expect(notes.filter((note) => note.message.includes(cnp))).toEqual([]);
    expect(seller('18547290', true).notes.map((note) => note.message)).toContain(
      'Codul de TVA al vânzătorului devine RO18547290.',
    );
  });

  test('converts an older stored invoice, without the new fields, byte for byte as before', () => {
    const sources = JSON.parse(
      readFileSync(path.join(fixtures, 'invoicer.json'), 'utf8'),
    ) as InvoicerInvoice[];
    const source = sources.find((item) => item.id === 'string-amounts')!;
    expect(source.metadata).not.toHaveProperty('correctedInvoices');
    expect(typeof source.products[0]!.price).toBe('string');
    expect(xmlOf(source)).toBe(
      readFileSync(path.join(fixtures, 'pinned/string-amounts.xml'), 'utf8'),
    );
  });
});
