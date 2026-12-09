import { afterAll, expect, test } from 'bun:test';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { synthetics, summarizeQuestions } from '../src/run/questions';
import { DifferenceStore } from '../src/compare/store';
import { labAssumptionsSchema } from '../src/run/assumptions';
import { replayCompany } from '../src/run/driver';
import { openReplayEngine } from '../src/run/engine';
import { companyCui, replayBooksMapping } from './fixtures/replay-books';
import { sixMonthFilings, sixMonthReadings } from './fixtures/replay-six-months';
import { line as filedLine, transaction } from './fixtures/replay';

const line: typeof filedLine = (account, side, amount, extra) =>
  filedLine(account, side, amount, { customer: undefined, supplier: undefined, ...extra });

const directories: string[] = [];
afterAll(async () => {
  await Promise.all(directories.map((path) => rm(path, { recursive: true, force: true })));
});
async function run(
  files = sixMonthFilings(),
  readings: unknown[] = [],
  previous?: DifferenceStore,
  accept: unknown[] = [],
  range: { from?: string; to?: string } = {},
) {
  const root = await mkdtemp(join(tmpdir(), 'replay-states-'));
  directories.push(root);
  const store = previous ?? new DifferenceStore(join(root, '.private'), 'synthetic', 'replay');
  const directory = join(root, 'engine');
  await mkdir(directory);
  const result = await replayCompany({
    ...range,
    alias: 'synthetic',
    filings: files,
    mapping: replayBooksMapping(files),
    store,
    assumptions: labAssumptionsSchema.parse({
      schemaVersion: 1,
      statedBy: 'Contabil Inventat',
      transactions: readings,
      accept,
    }),
    open: (clock) =>
      openReplayEngine(directory, {
        secret: 'synthetic-replay-secret-of-32-chars!',
        seed: 'states',
        clock,
      }),
    after: async ({ invoke }) => {
      const journal = await invoke<{ entries: { proposalId: string }[] }>('ledger.journal', {
        from: '2026-01-01',
        to: '2026-01-31',
        limit: 100,
      });
      for (const entry of journal.entries) {
        const proposal = await invoke<{
          subject: string;
          effect: {
            journalClass: string;
            date: string;
            description: string;
            lines: unknown[];
            taxEntries: unknown[];
            explanation: {
              details: {
                reference: string;
                lines: { account: string; side: string; taxCodes: string[] }[];
              };
            };
          };
        }>('proposals.get', { id: entry.proposalId, recheck: false });
        if (!proposal.subject.includes('ZERO-')) continue;
        expect(proposal.effect.journalClass).toBe('memo');
        expect(proposal.effect.lines).toEqual([]);
        expect(proposal.effect.taxEntries).toEqual([]);
        expect(proposal.effect.description).toContain('inventată');
        expect(proposal.effect.date).toMatch(/^2026-01-0[78]$/);
        expect(proposal.effect.explanation.details.reference).toContain('PRIVATE');
        if (proposal.subject.includes('ZERO-TAX'))
          expect(proposal.effect.explanation.details.lines).toEqual([
            { account: '4426', side: 'D', taxCodes: ['308302'] },
            { account: '401', side: 'C', taxCodes: [] },
          ]);
      }
    },
  });
  if (result.status !== 'completed') throw new Error(JSON.stringify(result.summary));
  return { ...result, store, open: (await store.read()).filter((item) => item.status === 'open') };
}

test('six months distinguish exact explanations, memos, outside books and zero presence', async () => {
  const { summary, manifest, open } = await run();
  expect(summary.transactions).toMatchObject({
    read: 5,
    posted: 1,
    memo: 2,
    refused: 2,
    refusedByReason: { 'proposal:TAX_LINE_UNEXPLAINED': 1, 'translate:TAX_CODE_AMBIGUOUS': 1 },
  });
  expect(summary.periods).toMatchObject({ selected: 6, balanced: 1, explained: 5, unexplained: 0 });
  expect(summary.periods.list.map((item) => item.state)).toEqual([
    'balanced',
    'explained',
    'explained',
    'explained',
    'explained',
    'explained',
  ]);
  expect(
    summary.periods.list.every((item) => item.outsideDoubleEntry.accounts.includes('8039')),
  ).toBe(true);
  expect(summary.openQuestions).toEqual([
    { kind: 'filed-chain-break', periods: ['2026-05'], transactions: 0, accounts: ['5311'] },
    { kind: 'tax-code-ambiguous', periods: ['2026-03'], transactions: 1, accounts: ['462', '628'] },
    {
      kind: 'tax-line-unexplained',
      periods: ['2026-02'],
      transactions: 1,
      accounts: ['401', '4426', '628'],
    },
    {
      kind: 'zero-transaction',
      periods: ['2026-01'],
      transactions: 2,
      accounts: ['401', '4426', '628'],
    },
  ]);
  expect(manifest.transactions.filter((item) => item.outcome === 'memo')).toHaveLength(2);
  expect(
    open.filter(
      (item) => item.kind.startsWith('journal-') && item.locator.subject?.includes('ZERO-'),
    ),
  ).toEqual([]);
  expect(open.some((item) => item.kind === 'balance-presence-zero')).toBe(true);
  const attributed = open.filter((item) => item.context?.cause?.reason === 'REFUSED_TRANSACTION');
  expect(attributed.length).toBeGreaterThan(0);
  expect(
    attributed.every(
      (item) =>
        item.class === 'unsupported' &&
        item.context?.attributions?.every(
          (cause) => cause.subject?.includes('PRIVATE') && cause.questions.length,
        ),
    ),
  ).toBe(true);
  expect(
    open.filter((item) => item.kind === 'balance-only-engine' && item.locator.account === '462'),
  ).toHaveLength(2);
  expect(open.filter((item) => item.class === 'unclassified')).toEqual([]);
  const printed = JSON.stringify(summary);
  for (const privateValue of [
    companyCui,
    'Reluare Sintetică',
    'Contabil Inventat',
    'PRIVATE',
    'Notă',
    '731.47',
    '83.17',
    '17.43',
    '100.60',
    '49.37',
    '132.54',
    '46.82',
    '684.47',
  ])
    expect(printed).not.toContain(privateValue);
});

test('a closing side with no finding cannot hide a refused credit', async () => {
  const files = sixMonthFilings();
  files[5]!.filed.generalLedgerEntries.journals[0]!.transactions.push(
    transaction('PARTIAL-PAYMENT', '2026-06-11', [
      line('401', 'debit', '40.00'),
      line('5311', 'credit', '40.00'),
    ]),
  );
  const accounts = files[5]!.filed.masterFiles.accounts;
  const payable = accounts.find((item) => item.id === '401')!;
  payable.closingCredit = '0';
  accounts.find((item) => item.id === '5311')!.closingDebit = '644.47';
  const result = await run(files);
  expect(result.summary.periods.list[5]!.state).toBe('unexplained');
  expect(result.summary.periods.list[5]!.unexplained.accounts).toContain('401');
  const closing = result.open.filter(
    (item) =>
      item.period === '2026-06' &&
      item.locator.account === '401' &&
      item.locator.field?.startsWith('closing.'),
  );
  expect(closing).toHaveLength(1);
  expect(closing[0]!.locator.field).toBe('closing.debit');
  expect(closing[0]!.context?.attributions).toBeUndefined();
  payable.closingCredit = '60.60';
  expect((await run(files)).summary.periods.list[5]!.state).toBe('explained');
});

test('a touched row is checked even when its closing has no finding', async () => {
  const files = sixMonthFilings();
  files[1]!.filed.generalLedgerEntries.journals[0]!.transactions.push(
    transaction('POSTED-EXPENSE', '2026-02-11', [
      line('628', 'debit', '20.00'),
      line('5311', 'credit', '20.00'),
    ]),
  );
  const accounts = files[1]!.filed.masterFiles.accounts;
  accounts.find((item) => item.id === '628')!.closingDebit = '20.00';
  accounts.find((item) => item.id === '5311')!.closingDebit = '711.47';
  const result = await run(files);
  expect(result.summary.periods.list[1]!.state).toBe('unexplained');
  expect(result.summary.periods.list[1]!.unexplained.accounts).toContain('628');
  expect(
    result.open.filter(
      (item) =>
        item.period === '2026-02' &&
        item.locator.account === '628' &&
        item.locator.field?.startsWith('closing.'),
    ),
  ).toEqual([]);
  accounts.find((item) => item.id === '628')!.closingDebit = '103.17';
  expect((await run(files)).summary.periods.list[1]!.state).toBe('explained');
});

test('a transaction without a date has a code-derived open question', async () => {
  const files = sixMonthFilings();
  const purchase = files[1]!.filed.generalLedgerEntries.journals[0]!.transactions[0]!;
  delete purchase.date;
  delete purchase.posted;
  const result = await run(files);
  expect(result.summary.periods.list[1]!.state).toBe('explained');
  expect(result.summary.openQuestions).toContainEqual({
    kind: 'refused:TRANSACTION_DATE',
    periods: ['2026-02'],
    transactions: 1,
    accounts: ['401', '4426', '628'],
  });
});

test('an unchanged rerun appends no store events', async () => {
  const first = await run();
  const before = await readFile(first.store.path, 'utf8');
  await run(sixMonthFilings(), [], first.store);
  expect(await readFile(first.store.path, 'utf8')).toBe(before);
});

test('readings outside the selected period range are counted without being applied', async () => {
  const result = await run(sixMonthFilings(), [...sixMonthReadings], undefined, [], {
    from: '2026-01',
    to: '2026-02',
  });
  expect(result.summary.labAssumptions).toMatchObject({ applied: 1, outOfRange: 1 });
  expect(result.manifest.assumptions!.applied.map((item) => item.id)).toEqual(['transactions.0']);
});

test('one unrelated ban stays unclassified, including after an exact classification in the same store', async () => {
  const first = await run();
  const files = sixMonthFilings();
  files[5]!.filed.masterFiles.accounts.find((item) => item.id === '628')!.closingDebit = '132.55';
  const changed = await run(files, [], first.store, [{ kind: 'account', sourceId: '628' }]);
  expect(changed.summary.periods).toMatchObject({ balanced: 1, explained: 4, unexplained: 1 });
  expect(changed.summary.periods.list[5]!.unexplained).toEqual({
    differences: 1,
    accounts: ['628'],
  });
  const remainder = changed.open.filter((item) => item.class === 'unclassified');
  expect(remainder).toHaveLength(1);
  expect(remainder[0]).toMatchObject({
    kind: 'balance-only-source',
    locator: { account: '628' },
    source: { opening: { debit: '132.54' }, closing: { debit: '132.55' } },
  });
  expect(remainder[0]!.context?.attributions).toBeUndefined();
  expect(remainder[0]!.context?.assumptions).toEqual(['accept.0']);
});

test('a chain break cannot explain an extra ban or an unrelated turnover', async () => {
  const files = sixMonthFilings();
  files[5]!.filed.masterFiles.accounts.find((item) => item.id === '5311')!.closingDebit = '684.48';
  const result = await run(files);
  expect(result.summary.periods.list[5]!.state).toBe('unexplained');
  const cash = result.open.filter(
    (item) => item.period === '2026-06' && item.locator.account === '5311',
  );
  expect(cash.find((item) => item.locator.field === 'opening.debit')!.context?.cause?.reason).toBe(
    'AFTER_FILED_CHAIN_BREAK',
  );
  expect(cash.find((item) => item.locator.field === 'closing.debit')!.class).toBe('unclassified');
});

test('named readings resolve both refusals, mark later differences, and leave only the source chain explained', async () => {
  const result = await run(sixMonthFilings(), [...sixMonthReadings]);
  expect(result.summary.transactions).toMatchObject({ posted: 3, memo: 2, refused: 0 });
  expect(result.summary.periods).toMatchObject({ balanced: 4, explained: 2, unexplained: 0 });
  expect(result.summary.periods.list[2]!.state).toBe('balanced');
  expect(result.summary.labAssumptions).toMatchObject({
    applied: 2,
    byKind: { 'tax-line-unexplained': 1, 'tax-code-ambiguous': 1 },
    touchedTransactions: 2,
  });
  expect(result.summary.openQuestions.map((item) => item.kind)).toEqual([
    'filed-chain-break',
    'zero-transaction',
  ]);
  expect(result.manifest.assumptions?.applied.map((item) => item.reading?.statedBy)).toEqual([
    'Contabil Inventat',
    'Contabil Inventat',
  ]);
  const changed = sixMonthFilings();
  changed[5]!.filed.masterFiles.accounts.find((item) => item.id === '628')!.closingDebit = '132.55';
  const residual = await run(changed, [...sixMonthReadings]);
  expect(
    residual.open.find((item) => item.period === '2026-06' && item.locator.account === '628')!
      .context?.assumptions,
  ).toEqual(['transactions.0', 'transactions.1']);
});

test('stale, unallowed, duplicate, unknown and unsigned readings fail with typed codes', async () => {
  await expect(run(sixMonthFilings(), [{ ...sixMonthReadings[1], code: 'S-21' }])).rejects.toThrow(
    'ASSUMPTION_CODE_NOT_ALLOWED',
  );
  await expect(run(sixMonthFilings(), [{ ...sixMonthReadings[0], line: 0 }])).rejects.toThrow(
    'ASSUMPTION_NOT_NEEDED',
  );
  await expect(
    run(sixMonthFilings(), [{ ...sixMonthReadings[0], taxCode: '000000' }]),
  ).rejects.toThrow('ASSUMPTION_CODE_NOT_ALLOWED');
  await expect(
    run(sixMonthFilings(), [{ ...sixMonthReadings[0], reference: 'absent' }]),
  ).rejects.toThrow('ASSUMPTION_ENTRY_UNKNOWN');
  await expect(run(sixMonthFilings(), [sixMonthReadings[0], sixMonthReadings[0]])).rejects.toThrow(
    'ASSUMPTION_DUPLICATE',
  );
  const stale = sixMonthFilings();
  stale[1]!.filed.generalLedgerEntries.journals[0]!.transactions[0]!.lines[1]!.tax = [
    { type: '300', code: '301104', amount: '0' },
  ];
  await expect(run(stale, [sixMonthReadings[0]])).rejects.toThrow('ASSUMPTION_NOT_NEEDED');
  await expect(
    run(sixMonthFilings(), [{ ...sixMonthReadings[1], taxCode: '301104' }]),
  ).rejects.toThrow('ASSUMPTION_NOT_NEEDED');
  await expect(
    run(sixMonthFilings(), [{ ...sixMonthReadings[0], taxCode: '310344' }]),
  ).rejects.toThrow('ASSUMPTION_CODE_NOT_ALLOWED');
  await expect(
    run(sixMonthFilings(), [
      { ...sixMonthReadings[0], reference: '2026-01-01/J/ZERO-TAX-PRIVATE', line: 0 },
    ]),
  ).rejects.toThrow('ASSUMPTION_NOT_NEEDED');
  for (const property of ['statedBy', 'reason'])
    expect(
      labAssumptionsSchema.safeParse({
        schemaVersion: 1,
        statedBy: 'test',
        transactions: [{ ...sixMonthReadings[0], [property]: '' }],
      }).success,
    ).toBe(false);
});

test('a renumbering on one engine account is a known net-zero chain change', async () => {
  const files = sixMonthFilings();
  for (const filing of files.slice(4)) {
    const cash = filing.filed.masterFiles.accounts.find((item) => item.id === '5311')!;
    cash.id = 'CASH-RENUMBERED';
    cash.standard = '5311';
  }
  // Keep the cash unchanged across the boundary so only its source identity changes.
  for (const filing of files.slice(4)) {
    const cash = filing.filed.masterFiles.accounts.find((item) => item.id === 'CASH-RENUMBERED')!;
    cash.openingDebit = '682.10';
    cash.closingDebit = '682.10';
  }
  const result = await run(files);
  expect(result.summary.periods).toMatchObject({ balanced: 1, explained: 5, unexplained: 0 });
  expect(result.summary.openQuestions.some((item) => item.kind === 'filed-chain-break')).toBe(
    false,
  );
  expect(
    result.open.filter(
      (item) =>
        item.kind === 'source-chain-only-previous' || item.kind === 'source-chain-only-next',
    ),
  ).toHaveLength(2);
  expect(
    result.summary.periods.list.every((item) => item.balanced === (item.state === 'balanced')),
  ).toBe(true);
});

test('readings mark their own journal and replay findings and later balances only on touched accounts', async () => {
  const files = sixMonthFilings();
  const supplier = '0090000033';
  for (const filing of files)
    filing.filed.masterFiles.suppliers.push({
      id: supplier,
      name: 'Furnizor Inventat',
      account: '401',
      address: { country: 'RO' },
      openingCredit: '0',
    });
  const purchase = files[1]!.filed.generalLedgerEntries.journals[0]!.transactions[0]!;
  purchase.lines[0]!.tax = [{ type: '100', code: '999999', amount: '1.00' }];
  purchase.lines[2]!.supplier = supplier;
  purchase.lines[2]!.document = 'DOCUMENT-ABSENT';
  const later = structuredClone(purchase);
  later.id = 'UNRELATED-LATER';
  later.date = later.posted = '2026-06-11';
  later.period = '6';
  later.lines[1]!.tax = [{ type: '300', code: '301104', amount: '0.00' }];
  files[5]!.filed.generalLedgerEntries.journals[0]!.transactions.push(later);
  const result = await run(files, [...sixMonthReadings]);
  const own = result.open.filter((item) => item.locator.subject?.endsWith('/MISSING-TAX-PRIVATE'));
  expect(own.some((item) => item.kind === 'journal-tax')).toBe(true);
  expect(own.some((item) => item.kind === 'replay-settlement-unallocated')).toBe(true);
  for (const item of own) expect(item.context?.assumptions).toEqual(['transactions.0']);
  const unrelated = result.open.filter((item) =>
    item.locator.subject?.endsWith('/UNRELATED-LATER'),
  );
  expect(unrelated.some((item) => item.kind === 'journal-tax')).toBe(true);
  expect(unrelated.some((item) => item.kind === 'replay-settlement-unallocated')).toBe(true);
  for (const item of unrelated) expect(item.context?.assumptions).toBeUndefined();
  const laterBalances = result.open.filter(
    (item) => item.period === '2026-06' && item.kind === 'balance-field',
  );
  for (const account of ['401', '4426', '628']) {
    const findings = laterBalances.filter((item) => item.locator.account === account);
    expect(findings.length).toBeGreaterThan(0);
    for (const item of findings)
      expect(item.context?.assumptions).toEqual(
        account === '628' ? ['transactions.0', 'transactions.1'] : ['transactions.0'],
      );
  }
  expect(laterBalances.filter((item) => item.locator.account === '5311').length).toBeGreaterThan(0);
  for (const item of laterBalances.filter((item) => item.locator.account === '5311'))
    expect(item.context?.assumptions).toBeUndefined();
  for (const item of result.open.filter((item) => item.period === '2026-01'))
    expect(item.context?.assumptions).toBeUndefined();
  expect(result.summary.labAssumptions.touchedDifferences).toBe(
    result.open.filter((item) => item.context?.assumptions?.length).length,
  );
});

test('public account lists reduce dotted analytics and discard five- and six-digit codes', () => {
  const accounts = [
    '628.private',
    '5311.private',
    '628',
    '12345',
    '123456',
    '99999.secret',
    '123456.secret',
  ];
  expect(synthetics(accounts)).toEqual(['5311', '628']);
  expect(
    summarizeQuestions([
      {
        kind: 'refused:TRANSACTION_DATE',
        period: '2026-02',
        subject: 'PRIVATE',
        accounts,
      },
    ]),
  ).toEqual([
    {
      kind: 'refused:TRANSACTION_DATE',
      periods: ['2026-02'],
      transactions: 1,
      accounts: ['5311', '628'],
    },
  ]);
});
