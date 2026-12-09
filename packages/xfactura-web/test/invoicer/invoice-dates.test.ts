/// <reference types="bun" />
import { expect, test } from 'bun:test';
import type { Metadata } from '../../data/interfaces';
import { checkInvoiceDates, correctedInvoiceList } from '../../logic/validation';

const metadata = (extra: Partial<Metadata> = {}): Metadata => ({
  number: 'XF-2',
  currency: 'RON',
  issueDate: Date.parse('2026-10-01T09:00:00Z'),
  dueDate: Date.parse('2026-10-31T09:00:00Z'),
  ...extra,
});

test('the PDF and the e-Factura are refused at the date that is no date, issue or due', () => {
  expect(checkInvoiceDates(metadata())).toBeUndefined();
  // An instant before 1997 the calendar cannot place, one past the year 9999 no AAAA-LL-ZZ date
  // writes, and values a stored record may hold.
  for (const issueDate of [
    1,
    0,
    8.64e15,
    Date.parse('9999-12-31T22:00:00Z'),
    Number.NaN,
    null,
    '2026-10-01',
  ] as unknown as number[]) {
    expect(checkInvoiceDates(metadata({ issueDate }))).toEqual({
      field: 'issueDate',
      message: 'Data emiterii nu este validă: alegeți-o din calendar.',
    });
    expect(checkInvoiceDates(metadata({ dueDate: issueDate }))).toEqual({
      field: 'dueDate',
      message: 'Data scadenței nu este validă: alegeți-o din calendar.',
    });
  }
});

test('a corrected invoice’s date is refused at its field when it is no date, and may be absent', () => {
  const issued = Date.parse('2026-09-15T09:00:00Z');
  expect(
    checkInvoiceDates(
      metadata({
        correctedInvoices: [
          { number: 'XF-1', issueDate: issued },
          { number: 'XF-0' },
          { number: 'XF-00', issueDate: null as unknown as number },
        ],
      }),
    ),
  ).toBeUndefined();
  expect(
    checkInvoiceDates(
      metadata({
        correctedInvoices: [
          { number: 'XF-1', issueDate: issued },
          { number: ' XF-0 ', issueDate: 1 },
        ],
      }),
    ),
  ).toEqual({
    field: 'correctedInvoices',
    index: 1,
    message: 'Data facturii corectate XF-0 nu este validă: completați-o din nou.',
  });
  // Without its number, the reference is named by its position.
  expect(
    checkInvoiceDates(metadata({ correctedInvoices: [{ number: '', issueDate: 1 }] }))?.message,
  ).toBe('Data facturii corectate 1 nu este validă: completați-o din nou.');
  // A stored date that is no number is refused too, not skipped.
  for (const issueDate of ['2026-09-15', Number.NaN, 8.64e15] as unknown as number[])
    expect(
      checkInvoiceDates(metadata({ correctedInvoices: [{ number: 'XF-1', issueDate }] })),
    ).toEqual({
      field: 'correctedInvoices',
      index: 0,
      message: 'Data facturii corectate XF-1 nu este validă: completați-o din nou.',
    });
});

test('a stored record whose corrected invoices are no list names none, and opens', () => {
  for (const correctedInvoices of [{}, 'XF-1', 1] as unknown as Metadata['correctedInvoices'][])
    expect(checkInvoiceDates(metadata({ correctedInvoices }))).toBeUndefined();
});

test('only entries with a text number name a corrected invoice; the refusal names its row', () => {
  const issued = Date.parse('2026-09-15T09:00:00Z');
  const stored = [
    null,
    { number: 'XF-1', issueDate: issued },
    'XF-2',
    7,
    [],
    {},
    { number: 3, issueDate: issued },
    { number: null },
    { number: 'XF-0', issueDate: 1 },
  ] as unknown as Metadata['correctedInvoices'];
  expect(correctedInvoiceList(metadata({ correctedInvoices: stored }))).toEqual([
    { number: 'XF-1', issueDate: issued },
    { number: 'XF-0', issueDate: 1 },
  ]);
  // The index is the row the editor shows, among the entries kept.
  expect(checkInvoiceDates(metadata({ correctedInvoices: stored }))).toEqual({
    field: 'correctedInvoices',
    index: 1,
    message: 'Data facturii corectate XF-0 nu este validă: completați-o din nou.',
  });
  expect(
    checkInvoiceDates(
      metadata({ correctedInvoices: [null, null] as unknown as Metadata['correctedInvoices'] }),
    ),
  ).toBeUndefined();
});
