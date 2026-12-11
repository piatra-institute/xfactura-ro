/// <reference types="bun" />
import { afterEach, expect, setSystemTime, test } from 'bun:test';
import {
  calculateInvoice,
  fromInvoicer,
  personBuyer,
  writeInvoice,
  type InvoicerInvoice,
} from 'xfactura-core/einvoice';
import { newInvoiceLine, standardVatRate } from '../../logic/financial';

afterEach(() => {
  setSystemTime();
});

const zeros = '0000000000000';

/** Synthetic seller, and a person who gave no tax code, invoiced today. */
const invoiceToday = (products: InvoicerInvoice['products']): InvoicerInvoice => {
  const seller = {
    name: 'Exemplu Servicii SRL',
    vatNumber: 'RO18547290',
    vatPayer: true,
    address: 'Str. Lungă 10',
    city: 'Galați',
    county: 'Galați',
    country: 'România',
  };
  return {
    id: 'b2c-2027',
    seller,
    buyer: { ...seller, name: 'Client Exemplu', vatNumber: zeros, vatPayer: false },
    metadata: {
      number: 'XF-1',
      currency: 'RON',
      issueDate: Date.now(),
      dueDate: Date.now() + 30 * 86_400_000,
    },
    products,
  };
};

test('on 4 January 2027 the invoicer still reads the standard rate and the thirteen-zero code', () => {
  setSystemTime(new Date('2027-01-04T09:00:00Z'));
  const now = Date.now();
  expect(standardVatRate(now)).toBe(21);
  const line = newInvoiceLine(now);
  expect(line.vatRate).toBe(21);
  expect(personBuyer({ vatNumber: zeros, country: 'România' }, now)).toBe('unidentified');

  const { draft } = fromInvoicer(invoiceToday([{ ...line, name: 'Servicii' }]));
  expect(draft.issueDate).toBe('2027-01-04');
  expect(draft.buyer.legalId).toBe(zeros);
  expect(draft.buyer.vatId).toBeUndefined();
  const xml = writeInvoice(calculateInvoice(draft));
  expect(xml).toContain(`<cbc:CompanyID>${zeros}</cbc:CompanyID>`);
  expect(xml).toContain('<cbc:Percent>21</cbc:Percent>');
});

test('past the review horizon (30 June 2027) the rate is typed and the code is refused', () => {
  setSystemTime(new Date('2027-07-01T09:00:00Z'));
  const now = Date.now();
  expect(standardVatRate(now)).toBeUndefined();
  expect(newInvoiceLine(now).vatRate).toBeNaN();
  expect(personBuyer({ vatNumber: zeros, country: 'România' }, now)).toBe('rule_gap');
});
