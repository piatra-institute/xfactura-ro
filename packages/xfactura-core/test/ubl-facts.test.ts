import { describe, expect, test } from 'bun:test';
import { canonical, hashOf } from '../src/hash';
import {
  parseInvoiceXml,
  recordedAs,
  withoutStatedFacts,
  type InvoiceDocument,
} from '../src/ubl/invoice-document';
import { invoiceXml, type XmlInput } from '../../xfactura-api/test/engine/fixtures/invoice';

/*
 * The facts a UBL invoice states beside its amounts: kept in the body, computing nothing, and
 * never a reason to refuse a document or to take a file read before for another document.
 */

const read = (xml: string) => parseInvoiceXml(new TextEncoder().encode(xml));
const iban = 'RO49AAAA1B31007593840000';
const full: XmlInput = {
  dueDate: '2026-10-31',
  paymentReference: 'OP 77',
  iban: 'RO49 AAAA 1B31 0075 9384 0000',
  supplierAddress: { street: 'Str. Exemplu 1', city: 'Cluj-Napoca', county: 'RO-CJ' },
  customerAddress: { street: 'Bd. Model 2', city: 'SECTOR1', postalCode: '010101' },
};
const line = (from: string, to: string, input: XmlInput = {}) => {
  const xml = invoiceXml(input);
  expect(xml).toContain(from);
  return read(xml.replaceAll(from, to)).lines[0]!;
};

describe('the facts an invoice states', () => {
  test('due date, payment, addresses, quantity and unit are read', () => {
    const body = read(invoiceXml(full));
    expect(body).toMatchObject({
      dueDate: '2026-10-31',
      paymentReference: 'OP 77',
      payeeIbans: [iban],
    });
    expect(body.supplier.address).toEqual({
      lines: ['Str. Exemplu 1'],
      city: 'Cluj-Napoca',
      subdivision: 'RO-CJ',
      country: 'RO',
    });
    expect(body.customer.address).toEqual({
      lines: ['Bd. Model 2'],
      city: 'SECTOR1',
      postalCode: '010101',
      country: 'RO',
    });
    expect(body.lines[0]).toMatchObject({ quantity: '1', unitCode: 'HUR' });
  });

  test('a credit note states its due date with its payment means', () => {
    expect(read(invoiceXml({ credit: true, dueDate: '2026-11-05' })).dueDate).toBe('2026-11-05');
  });

  test('a line keeps the identifiers of its item, with their schemes', () => {
    const ids =
      '<cac:BuyersItemIdentification><cbc:ID>B-9</cbc:ID></cac:BuyersItemIdentification>' +
      '<cac:SellersItemIdentification><cbc:ID>S-1</cbc:ID></cac:SellersItemIdentification>' +
      '<cac:StandardItemIdentification><cbc:ID schemeID="0160">5940000000017</cbc:ID></cac:StandardItemIdentification>' +
      '<cac:CommodityClassification><cbc:ItemClassificationCode listID="HS">10059000</cbc:ItemClassificationCode></cac:CommodityClassification>';
    expect(
      line('<cac:ClassifiedTaxCategory>', `${ids}<cac:ClassifiedTaxCategory>`).itemIds,
    ).toEqual({
      seller: 'S-1',
      buyer: 'B-9',
      standard: { code: '5940000000017', scheme: '0160' },
      classifications: [{ code: '10059000', scheme: 'HS' }],
    });
  });

  test('a negative invoice’s quantity takes the sign its amounts are read with', () => {
    const body = read(
      invoiceXml({
        net: '-100.00',
        tax: '-21.00',
        gross: '-121.00',
        originalNumber: 'INV-0',
        originalDate: '2026-09-01',
      }),
    );
    expect(body.documentType).toBe('credit_note');
    expect(body.lines[0]).toMatchObject({ net: '100.00', quantity: '1', unitCode: 'HUR' });
    expect(body.sourceInvoice!.lines[0]!.quantity).toBe('-1');
  });

  test('an address of only a country is none, and nothing stated is left out, not empty', () => {
    const body = read(invoiceXml());
    for (const key of ['dueDate', 'payeeIbans', 'paymentReference'])
      expect(body).not.toHaveProperty(key);
    expect(body.supplier).not.toHaveProperty('address');
    expect(body.lines[0]).not.toHaveProperty('itemIds');
  });

  test('a fact written in an unknown form never refuses the invoice', () => {
    const odd = read(
      invoiceXml({ ...full, dueDate: '31.10.2026', iban: 'cont 12' }).replace(
        '<cbc:InvoicedQuantity unitCode="HUR">1<',
        '<cbc:InvoicedQuantity unitCode="HUR">una<',
      ),
    );
    expect(odd).not.toHaveProperty('dueDate');
    // Not absent: written, and not read.
    expect(odd.unread).toEqual(['dueDate']);
    expect(read(invoiceXml())).not.toHaveProperty('unread');
    expect(odd).not.toHaveProperty('payeeIbans');
    expect(odd.lines[0]).not.toHaveProperty('quantity');
    expect(odd.totals.gross).toBe('121.00');
    // Two payment means naming different references state no single one.
    const means = /<cac:PaymentMeans>.*<\/cac:PaymentMeans>/.exec(invoiceXml(full))![0];
    const twice = read(
      invoiceXml(full).replace(means, `${means}${means.replace('OP 77', 'OP 78')}`),
    );
    expect(twice).not.toHaveProperty('paymentReference');
    expect(twice.payeeIbans).toEqual([iban]);
  });
});

describe('the forms XML allows', () => {
  test('a date with a time zone is its day', () => {
    for (const zone of ['+02:00', 'Z']) {
      const body = read(invoiceXml(full).replace('</cbc:DueDate>', `${zone}</cbc:DueDate>`));
      expect(body.dueDate).toBe(read(invoiceXml(full)).dueDate!);
      expect(body).not.toHaveProperty('unread');
    }
  });

  test('a decimal without its zero or with its sign is a number', () => {
    const quantity = (written: string) =>
      read(
        invoiceXml(full).replace(
          '<cbc:InvoicedQuantity unitCode="HUR">1<',
          `<cbc:InvoicedQuantity unitCode="HUR">${written}<`,
        ),
      ).lines[0]!.quantity;
    expect(['.5', '-.5', '+5', '5.', '1.50'].map(quantity)).toEqual([
      '0.5',
      '-0.5',
      '5',
      '5',
      '1.5',
    ]);
    expect(['1e3', '.', '+', '1,5'].map(quantity)).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
  });

  test('the payee named beside the supplier is kept: the accounts are theirs', () => {
    const payee = (inner: string) =>
      read(
        invoiceXml(full).replace(
          '<cac:PaymentMeans>',
          `<cac:PayeeParty>${inner}</cac:PayeeParty><cac:PaymentMeans>`,
        ),
      );
    const body = payee(
      '<cac:PartyIdentification><cbc:ID>RO26000020</cbc:ID></cac:PartyIdentification><cac:PartyName><cbc:Name>FACTOR EXEMPLU SA</cbc:Name></cac:PartyName>',
    );
    expect(body.payee).toEqual({ name: 'FACTOR EXEMPLU SA', id: 'RO26000020' });
    expect(body.payeeIbans).toEqual([iban]);
    expect(hashOf(withoutStatedFacts(body))).toBe(
      hashOf(withoutStatedFacts(read(invoiceXml(full)))),
    );
    expect(payee('')).not.toHaveProperty('payee');
  });
});

describe('an invoice recorded before its facts were kept', () => {
  test('reads the same without them, to the hash', () => {
    // The hash of the plain fixture's body as the reader gave it before it kept these facts.
    const before = '09d57af7ac23bd306d4dad8c30710a8bda58037e973dc0232699c409d5192386';
    expect(hashOf(withoutStatedFacts(read(invoiceXml())))).toBe(before);
    expect(hashOf(withoutStatedFacts(read(invoiceXml(full))))).toBe(before);
  });

  test('is the same document; another content is not', () => {
    const body = read(invoiceXml(full));
    expect(recordedAs(canonical(withoutStatedFacts(body)), body)).toBe(true);
    expect(recordedAs(canonical(body), body)).toBe(true);
    const other = (change: Partial<InvoiceDocument>) => canonical({ ...body, ...change });
    expect(recordedAs(other({ dueDate: '2026-11-30' }), body)).toBe(false);
    expect(
      recordedAs(canonical(withoutStatedFacts(read(invoiceXml({ ...full, number: 'X' })))), body),
    ).toBe(false);
  });
});
