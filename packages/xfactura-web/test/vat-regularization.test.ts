import { expect, test } from 'bun:test';
import {
  balanceDifferenceOf,
  decisionsPaidOf,
  keptAheadAskedOf,
  outsideDifferencesOf,
  regularizationsOf,
  unpaidAskedOf,
} from '../components/accounting/deadlines';
import { rowCaption } from '../components/accounting/d300-summary';
import { answerVariants } from '../components/accounting/question-schema';
import { creditErrorRevision } from '../components/accounting/review';

test('the return form offers to leave VAT paid ahead only where the engine asks what it paid', () => {
  const details = { amount: '500.00', treatment: 'ledger.general', input: {} };
  expect(keptAheadAskedOf({ problems: [{ code: 'VAT_PAYMENT_UNPLACED', details }] })).toBe(
    '500.00',
  );
  for (const other of [null, undefined, {}, { problems: 'x' }, { problems: [{ code: 'CAEN' }] }])
    expect(keptAheadAskedOf(other)).toBeNull();
});

test('the return form offers to confirm what the books put on a decision not outstanding', () => {
  const details = {
    documentId: 'd',
    amount: '500.00',
    question: { kind: 'vat.decision', params: { number: '101' } },
  };
  expect(
    decisionsPaidOf({ problems: [{ code: 'CAEN' }, { code: 'VAT_DECISION_PAID', details }] }),
  ).toEqual([{ documentId: 'd', amount: '500.00', number: '101' }]);
  for (const other of [null, undefined, {}, { problems: 'x' }, { problems: [{ code: 'CAEN' }] }])
    expect(decisionsPaidOf(other)).toEqual([]);
});

test('the return form asks to confirm the entries the engine names, and only those', () => {
  const asked = {
    problems: [{ code: 'CAEN' }, { code: 'VAT_REGULARIZATIONS', details: { entries: ['a', 'b'] } }],
  };
  expect(regularizationsOf(asked)).toEqual(['a', 'b']);
  for (const other of [null, undefined, {}, { problems: 'x' }, { problems: [{ code: 'CAEN' }] }])
    expect(regularizationsOf(other)).toEqual([]);
});

test('the return form offers each difference of a return filed outside as the engine states it', () => {
  const difference = { period: '2026-01', difference: '-210.00' };
  const details = {
    problems: [
      { code: 'CAEN' },
      {
        code: 'OUTSIDE_VAT_DIFFERS',
        details: { differences: [{ ...difference, filed: '0.00', books: '210.00' }] },
      },
    ],
  };
  expect(outsideDifferencesOf(details)).toEqual([difference]);
  for (const other of [null, {}, { problems: [{ code: 'CAEN' }] }])
    expect(outsideDifferencesOf(other)).toEqual([]);
});

test('the return form asks what is unpaid of a return only when the engine cannot say it', () => {
  const details = { period: '2026-03', declared: 1000 };
  expect(unpaidAskedOf({ problems: [{ code: 'PREVIOUS_BY_HAND', details }] })).toEqual(details);
  for (const other of [null, {}, { problems: [{ code: 'CAEN' }] }])
    expect(unpaidAskedOf(other)).toBeNull();
});

test('the return form offers the difference from the accounts as the engine states it', () => {
  const details = { difference: '500.00', declared: '2000.00', books: '1500.00' };
  expect(balanceDifferenceOf({ problems: [{ code: 'VAT_BALANCE_DIFFERS', details }] })).toBe(
    '500.00',
  );
  for (const other of [null, {}, { problems: [{ code: 'CAEN' }] }])
    expect(balanceDifferenceOf(other)).toBeNull();
});

test('a credit note is revised as an error without losing its input; a redacted one is not', () => {
  const proposal = { id: 'p', version: 2, input: { documentId: 'd' }, redacted: false };
  type Read = Parameters<typeof creditErrorRevision>[0];
  expect(creditErrorRevision(proposal as unknown as Read)).toEqual({
    proposalId: 'p',
    version: 2,
    input: { documentId: 'd', cause: 'error' },
  });
  expect(creditErrorRevision({ ...proposal, redacted: true } as unknown as Read)).toBeNull();
});

test('the balances of a return are named by the rows of its own period’s form', () => {
  const labels = (period: string) =>
    answerVariants('obligation.filed', { kind: 'D300', period })![0]!
      .fields.filter(({ name }) => name === 'payable' || name === 'negative')
      .map(({ label }) => label);
  expect(labels('2025-12')).toEqual(['TVA de plată (rd. 45), lei', 'Suma negativă (rd. 46), lei']);
  expect(labels('2025-Q4')).toEqual(labels('2025-12'));
  expect(labels('2026-03')).toEqual(['TVA de plată (rd. 44), lei', 'Suma negativă (rd. 45), lei']);
  // A form the map does not have: the balances in words.
  expect(labels('2025-07')).toEqual(['TVA de plată, lei', 'Suma negativă, lei']);
  const label = 'Sold TVA de plată la sfârşitul perioadei de raportare';
  expect(rowCaption('R41_2', '2025-12')).toBe(`Rd. 45: ${label}`);
  expect(rowCaption('R41_2', '2026-01')).toBe(`Rd. 44: ${label}`);
});
