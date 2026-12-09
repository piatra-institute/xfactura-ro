import { expect, test } from 'bun:test';
import { BalanceAttribution, type Attribution } from '../src/run/attribution';
import { difference } from '../src/compare/differences';
import type { BalanceField, BalanceRow, BalanceValues } from '../src/compare/balances';
import { line, transaction } from './fixtures/replay';

const named = (subject: string): Attribution => ({
  reason: 'REFUSED_TRANSACTION',
  period: '2026-02',
  subject,
  questions: ['tax-line-unexplained'],
  class: 'unsupported',
});
const values = (
  openingDebit = '0',
  openingCredit = '0',
  debitTurnover = '0',
  creditTurnover = '0',
  closingDebit = '0',
  closingCredit = '0',
): BalanceValues => ({
  opening: { debit: openingDebit, credit: openingCredit },
  debitTurnover,
  creditTurnover,
  closing: { debit: closingDebit, credit: closingCredit },
});
const row = (source: BalanceValues | null, engine: BalanceValues | null): BalanceRow => ({
  period: '2026-03',
  account: '628',
  source,
  engine,
});
const field = (field: BalanceField) =>
  difference({
    kind: 'balance-field',
    period: '2026-03',
    locator: { account: '628', field },
    source: null,
    engine: null,
  });
const mapping = () => '628';
const chain = (amount: string, side = 'debit', period = '2026-02') =>
  difference({
    kind: 'source-chain-balance',
    period,
    locator: { sourceAccount: 'invented', field: side, previousPeriod: '2026-01' },
    source: '0',
    engine: amount,
    delta: amount,
  });

test('multiple refusals accumulate signed movements, preserve both turnover sides and cross balance sides', () => {
  const attribution = new BalanceAttribution();
  attribution.refuse(
    1,
    transaction('first', '2026-02-01', [
      line('invented', 'debit', '12.34'),
      line('invented', 'credit', '5.67'),
    ]),
    mapping,
    named('first'),
  );
  attribution.refuse(
    2,
    transaction('second', '2026-03-01', [line('invented', 'debit', '-1.23')]),
    mapping,
    named('second'),
  );
  // Missing February net +6.67 turns the engine's credit 2 into the filed debit 4.67.
  const balances = row(
    values('4.67', '0', '-1.23', '0', '3.44', '0'),
    values('0', '2', '0', '0', '0', '2'),
  );
  expect(
    attribution
      .explain(field('opening.debit'), balances, 2)
      .attributions?.map((item) => item.subject),
  ).toEqual(['first']);
  expect(
    attribution
      .explain(field('opening.credit'), balances, 2)
      .attributions?.map((item) => item.subject),
  ).toEqual(['first']);
  expect(
    attribution
      .explain(field('closing.debit'), balances, 2)
      .attributions?.map((item) => item.subject),
  ).toEqual(['first', 'second']);
  expect(
    attribution
      .explain(field('debitTurnover'), balances, 2)
      .attributions?.map((item) => item.subject),
  ).toEqual(['second']);
  const wrong = structuredClone(balances);
  wrong.source!.closing.debit = '3.45';
  expect(attribution.explain(field('closing.debit'), wrong, 2)).toEqual({});
  // Same-period opening predates the refused transaction.
  expect(attribution.explain(field('opening.debit'), balances, 1)).toEqual({});
});

test('a refusal and a chain break explain only their full sum, with both identities', () => {
  const attribution = new BalanceAttribution();
  attribution.refuse(
    1,
    transaction('missing', '2026-02-01', [line('invented', 'debit', '6.67')]),
    mapping,
    named('missing'),
  );
  attribution.chain(1, [chain('2.33')], mapping);
  const balances = row(values('9', '0', '0', '0', '9'), values());
  expect(
    attribution
      .explain(field('closing.debit'), balances, 2)
      .attributions?.map((item) => item.reason),
  ).toEqual(['REFUSED_TRANSACTION', 'AFTER_FILED_CHAIN_BREAK']);
  balances.source!.closing.debit = '6.67';
  expect(attribution.explain(field('closing.debit'), balances, 2)).toEqual({});
  balances.source!.debitTurnover = '2.33';
  expect(attribution.explain(field('debitTurnover'), balances, 2)).toEqual({});
});

test('presence findings require all six fields to match, with no rounding or unknown defaults', () => {
  const attribution = new BalanceAttribution();
  attribution.refuse(
    1,
    transaction('missing', '2026-02-01', [line('invented', 'debit', '6.67')]),
    mapping,
    named('missing'),
  );
  const presence = difference({
    kind: 'balance-only-source',
    period: '2026-03',
    locator: { account: '628' },
    source: null,
    engine: null,
  });
  const balances = row(values('6.67', '0', '0', '0', '6.67'), null);
  expect(attribution.explain(presence, balances, 2).cause?.reason).toBe('REFUSED_TRANSACTION');
  balances.source!.creditTurnover = '0.01';
  expect(attribution.explain(presence, balances, 2)).toEqual({});
  balances.source!.creditTurnover = '0';
  balances.source!.opening.debit = null;
  expect(attribution.explain(presence, balances, 2)).toEqual({});
  balances.source!.opening.debit = '6.6701';
  expect(attribution.explain(presence, balances, 2)).toEqual({});
  // Unknown filed movements invalidate an otherwise matching numerical explanation.
  attribution.refuse(
    1,
    transaction('unknown', '2026-02-01', [{ account: 'invented', side: 'debit' }]),
    mapping,
    named('unknown'),
  );
  expect(attribution.explain(field('closing.debit'), balances, 2)).toEqual({});
});

test('chain corrections sum by sign, and missing chain evidence prevents exact attribution', () => {
  const attribution = new BalanceAttribution();
  attribution.chain(1, [chain('2.33')], mapping);
  attribution.chain(2, [chain('-1.11', 'debit', '2026-03')], mapping);
  const balances = row(values('1.22', '0', '0', '0', '1.22'), values());
  expect(attribution.explain(field('closing.debit'), balances, 2).attributions).toHaveLength(2);
  attribution.chain(
    2,
    [
      difference({
        kind: 'source-chain-evidence',
        period: '2026-03',
        locator: { sourceAccount: 'invented', field: 'credit' },
        source: null,
        engine: '0',
      }),
    ],
    mapping,
  );
  expect(attribution.explain(field('closing.debit'), balances, 2)).toEqual({});
});

test('one-sided chain balances are named signed changes, independent of refusals', () => {
  const attribution = new BalanceAttribution();
  const previous = difference({
    kind: 'source-chain-only-previous',
    period: '2026-02',
    locator: { sourceAccount: 'old' },
    source: { debit: '0', credit: '12.34' },
    engine: null,
  });
  const next = difference({
    kind: 'source-chain-only-next',
    period: '2026-02',
    locator: { sourceAccount: 'new' },
    source: null,
    engine: { debit: '0', credit: '10.00' },
  });
  expect(attribution.chain(1, [previous, next], mapping)).toEqual(['628']);
  const balances = row(
    values('0', '10', '0', '0', '0', '10'),
    values('0', '12.34', '0', '0', '0', '12.34'),
  );
  const explanation = attribution.explain(field('closing.credit'), balances, 2);
  expect(explanation.cause?.reason).toBe('FILED_ACCOUNT_CHANGE');
  expect(explanation.attributions?.map((item) => item.finding)).toEqual([previous.id, next.id]);
  expect(explanation.attributions?.every((item) => item.reason === 'FILED_ACCOUNT_CHANGE')).toBe(
    true,
  );
  expect(attribution.unexplainedAccounts(new Map([['628', balances]]), 2)).toEqual([]);
});

test('full row validation checks equal rows, absent rows and future movements at their own periods', () => {
  const attribution = new BalanceAttribution();
  attribution.refuse(
    5,
    transaction('last', '2026-06-01', [line('invented', 'debit', '6.67')]),
    mapping,
    named('last'),
  );
  const rows = new Map([['628', row(values(), values())]]);
  expect(attribution.unexplainedAccounts(rows, 4)).toEqual([]);
  expect(attribution.unexplainedAccounts(rows, 5)).toEqual(['628']);
  expect(attribution.unexplainedAccounts(new Map(), 5)).toEqual(['628']);
  rows.set('628', row(values('0', '0', '6.67', '0', '6.67'), values()));
  expect(attribution.unexplainedAccounts(rows, 5)).toEqual([]);
  expect(attribution.unexplainedAccounts(rows, 6)).toEqual(['628']);
  rows.set('628', row(values('6.67', '0', '0', '0', '6.67'), values()));
  expect(attribution.unexplainedAccounts(rows, 6)).toEqual([]);
});
