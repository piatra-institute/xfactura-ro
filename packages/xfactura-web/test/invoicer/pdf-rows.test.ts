/// <reference types="bun" />
import { expect, test } from 'bun:test';
import { metadataRows } from '../../logic/pdf/rows';

test('the PDF dates the invoice and its corrected invoices as the e-Factura does, in any timezone', () => {
  const zone = process.env.TZ;
  process.env.TZ = 'UTC';
  try {
    // 1 October 2026 at 01:30 in Romania; the same instant is still 30 September in UTC.
    const instant = Date.parse('2026-09-30T22:30:00Z');
    expect(new Date(instant).toLocaleDateString('ro-RO')).toBe('30.09.2026');
    expect(
      metadataRows({
        number: 'XF-2',
        currency: 'RON',
        issueDate: instant,
        dueDate: instant,
        correctedInvoices: [{ number: 'XF-1', issueDate: instant }, { number: 'XF-0' }],
      }),
    ).toEqual([
      ['Număr', 'XF-2'],
      ['Emitere', '01.10.2026'],
      ['Scadență', '01.10.2026'],
      ['Moneda', 'RON'],
      ['Factură corectată', 'XF-1 din 01.10.2026'],
      ['Factură corectată', 'XF-0'],
    ]);
  } finally {
    if (zone === undefined) delete process.env.TZ;
    else process.env.TZ = zone;
  }
});

test('the PDF writes no date past the year 9999, and no corrected invoice from a record without a list', () => {
  expect(
    metadataRows({
      number: 'XF-2',
      currency: 'RON',
      issueDate: 8.64e15,
      dueDate: 8.64e15,
      correctedInvoices: {} as unknown as [],
    }),
  ).toEqual([
    ['Număr', 'XF-2'],
    ['Emitere', ''],
    ['Scadență', ''],
    ['Moneda', 'RON'],
  ]);
});

test('the PDF names only the corrected invoices with a text number', () => {
  expect(
    metadataRows({
      number: 'XF-2',
      currency: 'RON',
      issueDate: Date.parse('2026-10-01T09:00:00Z'),
      dueDate: Date.parse('2026-10-31T09:00:00Z'),
      correctedInvoices: [null, { number: 'XF-1' }, { number: 4 }] as unknown as [],
    }).slice(4),
  ).toEqual([['Factură corectată', 'XF-1']]);
});
