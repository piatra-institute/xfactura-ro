import { describe, expect, test } from 'bun:test';
import {
  compareStatements,
  migrationInput,
  reconcileMigration,
  type MigrationBooks,
  type MigrationSection,
} from '../src/ro/migration';

// Amounts by hand: a foreign customer's 100.00 EUR kept at 510.00 lei, wages of 3,000.00 owed to
// two people, goods of a shop at retail price (1,210.00 with 210.00 of VAT and 300.00 of markup).
const evidenceId = '00000000-0000-4000-8000-000000000001';
const partyId = '00000000-0000-4000-8000-000000000002';
const books: MigrationBooks = {
  balances: [
    { account: '371.M1-21', bani: 121_000n },
    { account: '378.M1', bani: -30_000n },
    { account: '4428.M1-21', bani: -21_000n },
    { account: '4111', bani: 51_000n },
    { account: '421', bani: -300_000n },
    { account: '5124', bani: 102_000n },
  ],
  items: [
    {
      section: 'receivables',
      account: '4111',
      partyId,
      document: 'EX 7',
      currency: 'EUR',
      bani: 51_000n,
      minor: 10_000n,
    },
    ...[100_000n, 200_000n].map((bani) => ({
      section: 'otherItems' as const,
      account: '421',
      partyId: null,
      document: null,
      currency: 'RON',
      bani: -bani,
      minor: -bani,
    })),
  ],
  bank: [{ account: '5124', currency: 'EUR', minor: 20_000n }],
  assets: [],
  taxes: [],
  deferredVat: [],
  retailVat: -21_000n,
  stock: [],
  retail: [{ warehouse: 'M1', account: '371.M1-21', bani: 121_000n }],
  retailMarkup: [{ account: '378.M1', bani: -30_000n }],
};
const of = (section: MigrationSection, figures: unknown, given: MigrationBooks = books) =>
  reconcileMigration(migrationInput.parse({ [section]: figures }), given).find(
    (result) => result.section === section,
  )!;
/** One section of several stated at once, against books that hold only what is given. */
const proven = (figures: unknown, held: Partial<MigrationBooks>, section: MigrationSection) =>
  reconcileMigration(migrationInput.parse(figures), {
    ...books,
    items: [],
    bank: [],
    retailVat: 0n,
    retail: [],
    retailMarkup: [],
    ...held,
  }).find((result) => result.section === section)!;
const rows = (...list: unknown[]) => ({ evidenceId, rows: list });

describe('the reconciliation proof', () => {
  test('a balance in a currency agrees in the currency and in lei', () => {
    const item = { account: '4111', partyId, document: 'ex7', currency: 'EUR' };
    const equal = of(
      'receivables',
      rows({ ...item, balance: '510.00', currencyBalance: '100.00' }),
    );
    expect(equal.status).toBe('equal');
    expect(
      of('receivables', rows({ ...item, balance: '510.00', currencyBalance: '99.00' })).differences,
    ).toEqual([
      expect.objectContaining({
        unit: 'EUR',
        outgoing: '99.00',
        books: '100.00',
        difference: '1.00',
      }),
    ]);
    // A currency without its balance, or a balance without its currency, says half of it.
    for (const half of [
      { ...item, balance: '510.00' },
      { account: '4111', partyId, document: 'EX 7', balance: '510.00', currencyBalance: '100.00' },
    ])
      expect(() => of('receivables', rows(half))).toThrow('valută');
  });

  test('personnel balances are compared as totals and name nobody', () => {
    expect(of('otherItems', rows({ account: '421', balance: '-3000.00' })).status).toBe('equal');
    const named = of('otherItems', rows({ account: '421', partyId, balance: '-1000.00' }));
    expect(named.differences).toEqual([
      expect.objectContaining({ key: { account: '421' }, outgoing: '-1000.00', books: '-3000.00' }),
    ]);
  });

  test('a recorded statement must open with the balance stated', () => {
    const row = { account: '5124', currency: 'EUR', balance: '200.00' };
    const recorded = (bank: unknown, minor = 20_000n) =>
      compareStatements(migrationInput.parse({ bank }), [
        { account: '5124', currency: 'EUR', minor },
      ]);
    expect(of('bank', rows(row)).status).toBe('equal');
    expect(recorded(rows(row))).toEqual([]);
    const adjusted = {
      ...row,
      balance: '190.00',
      adjustments: [{ amount: '10.00', reason: 'Încasare în tranzit', evidenceId }],
    };
    expect(of('bank', rows(adjusted)).status).toBe('equal');
    expect(recorded(rows(adjusted))).toEqual([
      expect.objectContaining({ outgoing: '190.00', books: '200.00', unit: 'EUR' }),
    ]);
    // An account said not to exist has a statement with money on it.
    const absent = { notApplicable: { evidenceId, reason: 'Compania nu are conturi.' } };
    expect(recorded(absent)).toHaveLength(1);
    expect(recorded(absent, 0n)).toEqual([]);
  });

  test('goods at retail price agree by warehouse, with the VAT in their price', () => {
    expect(of('stock', rows({ warehouse: 'M1', retailValue: '1210.00' })).status).toBe('equal');
    expect(of('stock', rows({ warehouse: 'M1', retailValue: '1200.00' })).status).toBe('different');
    const absent = { notApplicable: { evidenceId, reason: 'Fără TVA la încasare în sold.' } };
    expect(of('cashVat', absent).status).toBe('not_applicable');
    // 4428 beyond the goods' own VAT has no invoice behind it.
    const more = { ...books, balances: [...books.balances, { account: '4428', bani: -100n }] };
    expect(of('cashVat', absent, more).status).toBe('different');
  });

  test('a synthetic account stands for its analytics, a named analytic for itself', () => {
    const others = [
      { account: '378', balance: '-300.00' },
      { account: '4428', balance: '-210.00' },
      { account: '4111', balance: '510.00' },
      { account: '421', balance: '-3000.00' },
      { account: '5124', balance: '1020.00' },
    ];
    // These six accounts alone leave 230.00 lei out: the sum itself is the difference.
    const result = of('trialBalance', rows({ account: '371', balance: '1210.00' }, ...others));
    expect(result.differences.map(({ check }) => check)).toEqual(['debits_equal_credits']);
    const missing = of('trialBalance', rows(...others));
    expect(missing.differences).toContainEqual(
      expect.objectContaining({
        key: { account: '371.M1-21' },
        outgoing: '0.00',
        books: '1210.00',
      }),
    );
  });

  test('a goods account the register does not explain is stated by value or differs', () => {
    const held = {
      ...books,
      balances: [{ account: '302', bani: 5_000n }],
      retail: [],
      retailMarkup: [],
    };
    expect(of('stock', rows({ account: '302', value: '50.00' }), held).status).toBe('equal');
    expect(of('stock', rows({ account: '302', value: '49.00' }), held).status).toBe('different');
  });

  test('a value never closes the gap of an account the register keeps by item', () => {
    const held = {
      ...books,
      balances: [{ account: '371', bani: 800n }],
      stock: [{ warehouse: 'D', item: 'A', account: '371', quantity: 1000n, bani: 500n }],
      retail: [],
      retailMarkup: [],
    };
    const goods = { warehouse: 'D', item: 'A', quantity: '1', value: '5.00' };
    expect(
      of('stock', rows(goods, { account: '371', value: '3.00' }), held).differences.map(
        ({ check }) => check,
      ),
    ).toEqual(['register_on_account', 'value_beside_register']);
  });

  test('what is owed and owed back without a document is never one balance', () => {
    const item = { ...books.items[0]!, document: null, currency: 'RON' };
    const held = {
      ...books,
      balances: [{ account: '4111', bani: 10_000n }],
      items: [
        { ...item, bani: 30_000n, minor: 30_000n },
        { ...item, bani: -20_000n, minor: -20_000n },
      ],
    };
    const row = (balance: string) => ({ account: '4111', partyId, balance });
    expect(of('receivables', rows(row('100.00')), held).differences).toHaveLength(2);
    expect(of('receivables', rows(row('300.00'), row('-200.00')), held).status).toBe('equal');
  });

  test('rows of nothing but zeros prove nothing', () => {
    expect(of('payables', rows({ account: '401', partyId, balance: '0' })).status).toBe('unproven');
  });

  test('every balance has a section that answers for it, once', () => {
    const empty = { ...books, items: [], bank: [], retail: [], retailMarkup: [], retailVat: 0n };
    const absent = { notApplicable: { evidenceId, reason: 'Nu există astfel de solduri.' } };
    const where = (account: string) => {
      const sections = ['receivables', 'payables', 'otherItems', 'assets', 'taxes', 'stock'];
      const input = migrationInput.parse(
        Object.fromEntries(sections.map((name) => [name, absent])),
      );
      return reconcileMigration(input, { ...empty, balances: [{ account, bani: 100n }] })
        .filter(({ status }) => status === 'different')
        .map(({ section }) => section);
    };
    const expected: Record<string, string> = {
      receivables: '4118 413 4111 445 4451 491',
      payables: '401 403 405 451 453 4551',
      otherItems: '151 162 1621 4091 421 425 428 471 473 475 481',
      assets: '211 231 261 281 291',
      taxes: '431 4381 4423 4426 448 4482',
      stock: '301 308 348 371 378 391',
    };
    for (const [section, accounts] of Object.entries(expected))
      for (const account of accounts.split(' '))
        expect(where(account), account).toEqual([section as MigrationSection]);
    // Capital and results are the trial balance's alone.
    expect(where('1012')).toEqual([]);
  });

  test('a synthetic row stands for its analytics among the accounts without a card', () => {
    const assets = (...rows: { account: string; balance: string }[]) =>
      proven(
        { assets: { evidenceId, rows } },
        {
          balances: [
            { account: '231.X', bani: 500n },
            { account: '231.Y', bani: 300n },
          ],
        },
        'assets',
      );
    expect(assets({ account: '231', balance: '8.00' }).status).toBe('equal');
    expect(
      assets({ account: '231', balance: '3.00' }, { account: '231.X', balance: '5.00' }).status,
    ).toBe('equal');
    expect(assets({ account: '231', balance: '7.00' }).differences).toMatchObject([
      { key: { account: '231' }, outgoing: '7.00', books: '8.00' },
    ]);
  });

  test('a stock value on the synthetic stands for the analytics outside the register', () => {
    const stock = (value: string) =>
      proven(
        {
          stock: {
            evidenceId,
            rows: [
              { warehouse: 'D', item: 'A', quantity: '1', value: '5.00' },
              { account: '371', value },
            ],
          },
        },
        {
          stock: [{ warehouse: 'D', item: 'A', account: '371.A', quantity: 1000n, bani: 500n }],
          balances: [
            { account: '371.A', bani: 500n },
            { account: '371.B', bani: 300n },
          ],
        },
        'stock',
      );
    expect(stock('3.00').status).toBe('equal');
    expect(stock('8.00').status).toBe('different');
  });

  test('what an account total cannot compare, or compares elsewhere, is said', () => {
    const input = {
      receivables: {
        evidenceId,
        rows: [
          { account: '4118', balance: '60.00', currency: 'EUR', currencyBalance: '99.00' },
          { account: '451', balance: '100.00' },
        ],
      },
      payables: { evidenceId, rows: [{ account: '451', balance: '-40.00' }] },
    };
    const held = {
      balances: [
        { account: '4118', bani: 6000n },
        { account: '451', bani: 6000n },
      ],
    };
    const receivables = proven(input, held, 'receivables');
    expect(receivables.status).toBe('equal');
    expect(receivables.notCompared).toEqual([
      { account: '4118', currency: 'EUR', balance: '99.00' },
    ]);
    expect(receivables.listedIn).toBeUndefined();
    const payables = proven(input, held, 'payables');
    expect(payables.status).toBe('unproven');
    expect(payables.listedIn).toEqual([{ account: '451', section: 'receivables' }]);
  });

  test('a balance kept by account is stated once, in the section that lists it', () => {
    const held = {
      ...books,
      balances: [
        { account: '451.01', bani: 700n },
        { account: '451.02', bani: -200n },
      ],
      items: [],
    };
    const absent = { notApplicable: { evidenceId, reason: 'Nu există astfel de solduri.' } };
    const input = (balance: string) =>
      migrationInput.parse({ receivables: rows({ account: '451', balance }), payables: absent });
    const statusOf = (balance: string) =>
      reconcileMigration(input(balance), held)
        .slice(1, 3)
        .map(({ status }) => status);
    expect(statusOf('5.00')).toEqual(['equal', 'not_applicable']);
    expect(statusOf('7.00')).toEqual(['different', 'not_applicable']);
  });
});
