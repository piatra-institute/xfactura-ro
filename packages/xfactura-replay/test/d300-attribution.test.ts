import { describe, expect, test } from 'bun:test';
import {
  attributeRow,
  blockedBy,
  computedCauses,
  deductedBeyondRows,
  deferredOpen,
  deferredTotals,
  filedShareOf,
  saftCodeMove,
  type EngineTaxRow,
  type RowParts,
} from '../src/run/d300-attribution';
import { calculated, engineRows, rowRate } from '../src/run/d300-rows';
import { carriedInvoice, type ReplayedTransaction } from '../src/run/driver';
import type { SagaInvoice } from '../src/read/saga-documents';
import {
  carriedLeft,
  deferredEffects,
  deferredRowCause,
  headerSourceOf,
  markerBasesExplain,
  rebuiltRow,
  roundings,
  roundingSplitExplains,
  rowCause,
  saftCodeRowsOf,
  splitRounding,
  stillDeferred,
  taxLineNote,
  taxLineNotes,
  textShape,
  uncodedPurchaseRow,
} from '../src/run/returns';
import { line, marker, transaction, vat } from './fixtures/replay';

/** A filed transaction with the synthetic account of each AccountID its lines use, as the account
 * mapping gives it: the AccountID itself, unless `chart` names another (an analytic of 4428
 * written as 4428 followed by digits). */
const mapped = (
  filed: ReturnType<typeof transaction>,
  chart: Readonly<Record<string, string>> = {},
) => ({
  transaction: filed,
  accounts: Object.fromEntries(
    filed.lines.flatMap((item) =>
      item.account === undefined ? [] : [[item.account, chart[item.account] ?? item.account]],
    ),
  ),
});

// Invented amounts only, in bani.
let counter = 0;
const entry = (
  direction: 'input' | 'output',
  code: string,
  amounts: { base?: bigint; tax: bigint; deductible?: bigint },
  extra: {
    period?: string;
    exigible?: boolean;
    entryId?: string;
    attributes?: object;
    foreign?: { currency: string; base: bigint; tax: bigint };
  } = {},
): EngineTaxRow =>
  ({
    companyId: 'company',
    entryId: extra.entryId ?? `entry-${++counter}`,
    taxNo: 1,
    key: `key-${counter}`,
    lineNo: 1,
    tax: 'VAT',
    code,
    direction,
    baseBani: amounts.base ?? 0n,
    taxBani: amounts.tax,
    deductibleBani: amounts.deductible ?? (direction === 'input' ? amounts.tax : 0n),
    ledgerBani: amounts.tax,
    taxPoint: '2026-05-10',
    exigibility: extra.exigible === false ? null : 'invoice',
    taxPeriod: extra.period ?? '2026-05',
    partyId: null,
    documentId: null,
    originTaxEntry: null,
    currency: extra.foreign?.currency ?? null,
    baseMinor: extra.foreign?.base ?? null,
    taxMinor: extra.foreign?.tax ?? null,
    fxRateId: null,
    fxRate: null,
    attributes: extra.attributes ?? {},
  }) as unknown as EngineTaxRow;

describe('a D300 the engine stops on D300_DEDUCTED', () => {
  test('R28 adds each row’s deduction rounded on its own, as R27 adds its rows: rounding alone is no excess', () => {
    // R22 10.40 and R23 5.40 round to 10 and 5; R28 is 10 + 5, not 15.80 rounded to 16.
    const entries = [
      entry('input', 'S-21', { base: 4952n, tax: 1040n }),
      entry('input', 'S-11', { base: 4909n, tax: 540n }),
    ];
    expect(deductedBeyondRows(entries, '2026-05')).toEqual({
      excess: 'notReproduced',
      entries: [],
    });
    // Two markers deducting 0.40 each on row 24, whose VAT they do not hold: 10.40 and 0.80
    // deducted on R22 round to 11, above its 10.
    const markers = [
      ...entries,
      ...[1, 2].map(() =>
        entry(
          'input',
          'S-21',
          { tax: 0n, deductible: 40n },
          { attributes: { role: 'marker', saftTaxCode: '301305' } },
        ),
      ),
    ];
    expect(deductedBeyondRows(markers, '2026-05')).toEqual({
      excess: 'entries',
      entries: [
        {
          code: 'S-21',
          taxCode: '301305',
          kind: 'marker',
          reason: 'deductibleAboveVat',
          entries: 2,
        },
      ],
    });
  });

  test('a 4426 marker deducting VAT it does not hold, and a self-assessed deduction without its collected side, are counted by code, TaxCode and kind', () => {
    const entries = [
      entry('input', 'S-21', { base: 100000n, tax: 21000n }),
      entry(
        'input',
        'S-21',
        { tax: 0n, deductible: 10500n },
        { attributes: { role: 'marker', saftTaxCode: '301305' } },
      ),
      entry(
        'input',
        'S-21',
        { tax: 0n, deductible: 2100n },
        { attributes: { role: 'marker', saftTaxCode: '301305' } },
      ),
      // The collected side in the next period: R27 takes none of it here.
      entry(
        'input',
        'RC-EU-SERV',
        { base: 10000n, tax: 2100n },
        { attributes: { role: 'operation', saftTaxCode: '300704' } },
      ),
      entry('output', 'RC-EU-SERV', { base: 10000n, tax: 2100n }, { period: '2026-06' }),
      // A deferred entry is not in the period's deduction.
      entry('input', 'S-21', { base: 50000n, tax: 10500n }, { exigible: false }),
    ];
    expect(deductedBeyondRows(entries, '2026-05')).toEqual({
      excess: 'entries',
      entries: [
        {
          code: 'S-21',
          taxCode: '301305',
          kind: 'marker',
          reason: 'deductibleAboveVat',
          entries: 2,
        },
        {
          code: 'RC-EU-SERV',
          taxCode: '300704',
          kind: 'operation',
          reason: 'outputBelowDeduction',
          entries: 1,
        },
      ],
    });
  });

  test('a stopped D300 is put down to the entries of the unlinked releases only when they make the stop', () => {
    const release = (entryId: string, deductible: bigint) =>
      entry(
        'input',
        'S-21',
        { tax: 0n, deductible },
        { entryId, attributes: { role: 'marker', saftTaxCode: '301305' } },
      );
    const purchase = entry('input', 'S-21', { base: 100000n, tax: 21000n });
    // R1's 4426 marker deducts 21.00 the period does not hold: without it R28 is R27.
    expect(
      blockedBy('D300_DEDUCTED', [purchase, release('r1', 2100n)], '2026-05', new Set(['r1'])),
    ).toBe(true);
    // A second marker of another note deducts beyond R27 too: the release is not the whole cause.
    const both = [purchase, release('r1', 2100n), release('m2', 1050n)];
    expect(blockedBy('D300_DEDUCTED', both, '2026-05', new Set(['r1']))).toBe(false);
    expect(blockedBy('D300_DEDUCTED', both, '2026-05', new Set(['r1', 'm2']))).toBe(true);
    // Nothing beyond R27: nothing to put down.
    expect(blockedBy('D300_DEDUCTED', [purchase], '2026-05', new Set(['r1']))).toBe(false);
    // D300_DEFERRED: every entry deferring VAT up to the period without its invoice is theirs.
    const deferred = (entryId: string, period: string, attributes: object = {}) =>
      entry(
        'input',
        'S-21',
        { base: 1000n, tax: 210n },
        { entryId, period, exigible: false, attributes },
      );
    const entries = [
      deferred('d1', '2026-04'),
      deferred('d2', '2026-05', { invoice: 'invoice-2' }),
      deferred('d3', '2026-06'),
    ];
    expect(blockedBy('D300_DEFERRED', entries, '2026-05', new Set(['d1']))).toBe(true);
    expect(blockedBy('D300_DEFERRED', entries, '2026-06', new Set(['d1']))).toBe(false);
    expect(blockedBy('D300_DEFERRED', entries, '2026-06', new Set(['d1', 'd3']))).toBe(true);
    expect(blockedBy('D300_DEFERRED', entries.slice(1, 2), '2026-05', new Set(['d2']))).toBe(false);
  });

  test('an input entry whose VAT goes to no row of R27 is counted as such', () => {
    const exempt = engineRows('input', 'O');
    expect(exempt).toEqual([['R26_1', null]]);
    const entries = [
      entry('input', 'S-21', { base: 1000n, tax: 210n }),
      entry('input', 'O', { base: 5000n, tax: 0n, deductible: 300n }),
    ];
    expect(deductedBeyondRows(entries, '2026-05')).toEqual({
      excess: 'entries',
      entries: [{ code: 'O', taxCode: '', kind: 'native', reason: 'vatInNoRow', entries: 1 }],
    });
  });
});

describe('a row difference put down to its transactions', () => {
  const months = { from: '2025-10', to: '2025-10' };
  const replayedItem = (
    id: string,
    outcome: ReplayedTransaction['outcome'],
    entryId: string | null,
    lines: Parameters<typeof transaction>[2],
    month = '2025-10',
  ): ReplayedTransaction => ({
    month,
    id,
    entryId,
    outcome,
    subject: `migration:synthetic:${id}`,
    ...mapped(transaction(id, `${month}-15`, lines)),
  });
  // A service bought in the Union: 300704 reports to rows 7, 7.1, 22 and 22.1 at once.
  const service = (amount: string, base: string, extra = {}) => [
    line('628', 'debit', base, { tax: [vat('300704', base, amount)], ...extra }),
    line('4426', 'debit', amount, { tax: [marker('300704')] }),
    line('4427', 'credit', amount, { tax: [marker('300704')] }),
    line('401', 'credit', base),
  ];

  test('each transaction whose share differs is classed, and the row is exact on both sides', () => {
    const entries = [
      // T1 as filed.
      entry(
        'output',
        'RC-EU-SERV',
        { base: 10000n, tax: 2100n },
        { period: '2025-10', entryId: 'e1' },
      ),
      // T3 the engine holds in November, as no replayed transaction is held (each entry's VAT
      // period is its transaction's month): no share of October's.
      entry(
        'output',
        'RC-EU-SERV',
        { base: 5000n, tax: 1050n },
        { period: '2025-11', entryId: 'e3' },
      ),
      // T4 the engine reads as a domestic sale, on row 9.
      entry('output', 'S-21', { base: 2000n, tax: 420n }, { period: '2025-10', entryId: 'e4' }),
      // T5 with another amount than filed.
      entry(
        'output',
        'RC-EU-SERV',
        { base: 3000n, tax: 600n },
        { period: '2025-10', entryId: 'e5' },
      ),
      // T6 in euro: the same 1.70 EUR as filed, at another rate.
      entry(
        'output',
        'RC-EU-SERV',
        { base: 4000n, tax: 850n },
        {
          period: '2025-10',
          entryId: 'e6',
          foreign: { currency: 'EUR', base: 800n, tax: 170n },
        },
      ),
    ];
    const euro = [
      line('628', 'debit', '40.00', {
        amount: { amount: '40.00', currencyCode: 'EUR', currencyAmount: '8.00' },
        tax: [{ ...vat('300704', '40.00', '8.40'), currencyCode: 'EUR', currencyAmount: '1.70' }],
      }),
      ...service('8.40', '40.00').slice(1),
    ];
    const replayed = [
      replayedItem('T1', 'posted', 'e1', service('21.00', '100.00')),
      replayedItem('T2', 'refused', null, service('19.00', '90.48')),
      replayedItem('T3', 'posted', 'e3', service('10.50', '50.00')),
      replayedItem('T4', 'posted', 'e4', service('4.20', '20.00')),
      replayedItem('T5', 'posted', 'e5', service('6.30', '30.00')),
      replayedItem('T6', 'posted', 'e6', euro),
    ];
    // Engine 21.00 + 6.00 + 8.50 = 35.50 → 36; filed 21.00 + 19.00 + 10.50 + 4.20 + 6.30 + 8.40
    // = 69.40 → 69. T4's 4.20 the engine holds exactly on row 9; T3's 10.50, held in November,
    // is the engine's: another VAT period is no class.
    expect(
      attributeRow('R7_2', '2025-10', months, { engine: 36n, filed: 69n }, entries, replayed),
    ).toEqual({
      attribution: {
        exact: { engine: true, filed: true },
        codes: { '300704': 6 },
        // The engine's entries name no TaxCode here; the filing reads its D406.
        sides: { engine: { none: 3 }, filed: { '300704': 6 } },
        // Counts only: the TransactionIDs are the manifest's.
        transactions: { engine: 2, fx: 1, otherRow: 1, refused: 1 },
      },
      ids: {
        byClass: {
          engine: ['T3', 'T5'],
          fx: ['T6'],
          otherRow: ['T4'],
          refused: ['T2'],
        },
        byCode: {
          '300704': {
            filedOnly: ['T2', 'T3', 'T4'],
            differs: ['T5', 'T6'],
          },
        },
        unstated: [],
      },
      totals: { engine: 3550n, filed: 6940n, differing: 5 },
      // No release in the row, and transactions differing: its shares are not all known alike.
      // T2, refused, is the one the engine does not hold; with others differing too, the row is
      // not known but for it either.
      parts: {
        other: 6940n,
        released: 0n,
        releases: 0,
        alike: false,
        known: false,
        refused: { subjects: ['migration:synthetic:T2'], bani: 1900n },
        knownButRefused: false,
        importRates: [],
      },
    });
    // A value neither side adds up to is not exact: the transactions are counted by TaxCode and
    // gap, their TransactionIDs kept apart.
    const inexact = attributeRow(
      'R7_2',
      '2025-10',
      months,
      { engine: 37n, filed: 69n },
      entries,
      replayed,
    )!.attribution;
    expect(
      rowCause(
        attributeRow('R7_2', '2025-10', months, { engine: 36n, filed: 69n }, entries, replayed)!
          .attribution,
      ),
    ).toEqual({ class: 'engine-defect', reason: 'ROW:engine+fx+otherRow+refused' });
    expect(inexact.exact).toEqual({ engine: false, filed: true });
    expect(rowCause(inexact)).toBeUndefined();
    expect(inexact.byCode).toEqual({ '300704': { filedOnly: 3, differs: 2 } });
    expect(JSON.stringify(inexact)).not.toContain('T2');
    // Each class only for the whole gap: T3 held 5.00 in November and 3.00 here, T4 4.00 on row 9,
    // T6 at 1.60 EUR, are each the engine's.
    const partial = attributeRow(
      'R7_2',
      '2025-10',
      months,
      { engine: 36n, filed: 69n },
      [
        entries[0]!,
        entry('output', 'RC-EU-SERV', { base: 3000n, tax: 300n }, { entryId: 'e3' }),
        entry(
          'output',
          'RC-EU-SERV',
          { base: 2500n, tax: 500n },
          { period: '2025-11', entryId: 'e3' },
        ),
        entry('output', 'S-21', { base: 2000n, tax: 400n }, { entryId: 'e4' }),
        entries[3]!,
        entry(
          'output',
          'RC-EU-SERV',
          { base: 4000n, tax: 850n },
          { entryId: 'e6', foreign: { currency: 'EUR', base: 800n, tax: 160n } },
        ),
      ],
      replayed,
    )!;
    expect(partial.ids.byClass).toEqual({ engine: ['T3', 'T4', 'T5', 'T6'], refused: ['T2'] });
    // A transaction of another month the engine holds here, whatever its D406 states: the
    // engine's, since a replayed transaction's entries lie in its own month.
    const november = { from: '2025-11', to: '2025-11' };
    const late = (tax: bigint) =>
      attributeRow(
        'R7_2',
        '2025-11',
        november,
        { engine: tax / 100n, filed: 0n },
        [entry('output', 'RC-EU-SERV', { base: 5000n, tax }, { period: '2025-11', entryId: 'e3' })],
        [replayed[2]!],
      )!.ids.byClass;
    expect(late(1050n)).toEqual({ engine: ['T3'] });
    expect(late(1100n)).toEqual({ engine: ['T3'] });
    // A total names no code's row: it follows from the rows instead.
    expect(
      attributeRow('R27_2', '2025-10', months, { engine: 1n, filed: 2n }, entries, replayed),
    ).toBeUndefined();
  });

  test('a cash-VAT release states its VAT on the 4426 line it moves from 4428, its base not at all', () => {
    const release = (amount: string) => [
      line('401', 'debit', '121.00'),
      line('5121', 'credit', '121.00'),
      line('4426', 'debit', amount, { tax: [marker('301305')] }),
      line('4428', 'credit', amount),
    ];
    const entries = [
      entry('input', 'S-21', { base: 10000n, tax: 2100n }, { period: '2025-11', entryId: 'p1' }),
    ];
    const replayed = [
      replayedItem('P1', 'posted', 'p1', release('21.00'), '2025-11'),
      replayedItem('P2', 'posted', null, release('10.50'), '2025-11'),
    ];
    const november = { from: '2025-11', to: '2025-11' };
    // P2, which the engine holds on no row, is the engine's: no other row holds its share.
    expect(
      attributeRow('R22_2', '2025-11', november, { engine: 21n, filed: 32n }, entries, replayed)
        ?.attribution,
    ).toEqual({
      exact: { engine: true, filed: true },
      codes: { '301305': 2 },
      sides: { engine: { none: 1 }, filed: { '301305': 2 } },
      transactions: { engine: 1 },
    });
    const base = attributeRow(
      'R22_1',
      '2025-11',
      november,
      { engine: 100n, filed: 150n },
      entries,
      replayed,
    )!;
    expect(base.attribution).toEqual({
      exact: { engine: true, filed: false },
      codes: { '301305': 2 },
      sides: { engine: { none: 1 }, filed: { '301305': 2 } },
      transactions: {},
      unstated: 2,
    });
    expect(base.ids.unstated).toEqual(['P1', 'P2']);
    // In two parts, as a filing may round the row: the releases' VAT off their 4428 lines, their
    // bases the engine's. P2's VAT the engine does not hold: the VAT column's shares are not all
    // known alike; its base, unstated, is the engine's (none), and the base column's are.
    expect(
      attributeRow('R22_2', '2025-11', november, { engine: 21n, filed: 32n }, entries, replayed)
        ?.parts,
    ).toEqual({
      other: 0n,
      released: 3150n,
      releases: 2,
      alike: false,
      known: false,
      refused: { subjects: [], bani: 0n },
      knownButRefused: false,
      importRates: [],
    });
    expect(base.parts).toEqual({
      other: 0n,
      released: 10000n,
      releases: 2,
      alike: true,
      known: true,
      refused: { subjects: [], bani: 0n },
      knownButRefused: true,
      importRates: [],
    });
    const linked = attributeRow(
      'R22_2',
      '2025-11',
      november,
      { engine: 21n, filed: 21n },
      entries,
      replayed.slice(0, 1),
    )!;
    expect(linked.parts).toEqual({
      other: 0n,
      released: 2100n,
      releases: 1,
      alike: true,
      known: true,
      refused: { subjects: [], bani: 0n },
      knownButRefused: true,
      importRates: [],
    });
    // The engine's value not what its entries add up to: the shares are alike, but the row is
    // not known, with or without refused transactions.
    expect(
      attributeRow(
        'R22_2',
        '2025-11',
        november,
        { engine: 22n, filed: 21n },
        entries,
        replayed.slice(0, 1),
      )!.parts,
    ).toMatchObject({ alike: true, known: false, knownButRefused: false });
    // A payment note the journal refuses (TAX_LINE_UNEXPLAINED, its 4426 line unread): its
    // release is a refused share the engine does not hold, but a release's, which no rebuild of
    // the row counts.
    const refusedRelease = attributeRow(
      'R22_2',
      '2025-11',
      november,
      { engine: 21n, filed: 32n },
      entries,
      [replayed[0]!, replayedItem('P2', 'refused', null, release('10.50'), '2025-11')],
    )!;
    expect(refusedRelease.parts).toMatchObject({
      releases: 2,
      refused: { subjects: ['migration:synthetic:P2'], bani: 1050n },
      knownButRefused: false,
    });
    // A 4426 AccountID the account mapping does not resolve, though spelled 4426: no share.
    const unmapped = replayedItem('P3', 'posted', null, release('21.00'), '2025-11');
    expect(filedShareOf(unmapped, 'R22_2')).toMatchObject({ share: 2100n, release: true });
    const { '4426': _input, ...rest } = unmapped.accounts;
    expect(filedShareOf({ ...unmapped, accounts: rest }, 'R22_2')).toMatchObject({
      share: 0n,
      release: false,
    });
    // Filed at what the stated shares add up to (none), the side is still not exact: D406 does
    // not state the releases' bases.
    expect(
      attributeRow('R22_1', '2025-11', november, { engine: 100n, filed: 0n }, entries, replayed)!
        .attribution.exact,
    ).toEqual({ engine: true, filed: false });
    // A release reversed (4428 debit, 4426 credit) takes its VAT back: a negative share.
    const reversed = transaction('P3', '2025-11-20', [
      line('5121', 'debit', '121.00'),
      line('401', 'credit', '121.00'),
      line('4426', 'credit', '21.00', { tax: [marker('301305')] }),
      line('4428', 'debit', '21.00'),
    ]);
    expect(filedShareOf(mapped(reversed), 'R22_2').share).toBe(-2100n);
    expect(
      filedShareOf(mapped(transaction('P4', '2025-11-20', release('21.00'))), 'R22_2').share,
    ).toBe(2100n);
    // The accountant's D406 writes an analytic of 4428 as 4428 followed by digits: its synthetic
    // is the account mapping's (the analytic's standard account), so the release still moves its
    // VAT off 4428. Read by its spelling, the line is on no VAT account and releases nothing.
    const spelled = transaction('P5', '2025-11-20', [
      line('401', 'debit', '121.00'),
      line('5121', 'credit', '121.00'),
      line('4426', 'debit', '21.00'),
      line('442801', 'credit', '21.00', { tax: [marker('301305')] }),
    ]);
    const chart = { '442801': '4428' };
    expect(filedShareOf(mapped(spelled, chart), 'R22_2')).toMatchObject({
      share: 2100n,
      codes: new Set(['301305']),
    });
    expect(filedShareOf(mapped(spelled, chart), 'R22_1').unstated).toBe(true);
    expect(filedShareOf(mapped(spelled), 'R22_2').share).toBe(0n);
    expect(filedShareOf(mapped(spelled), 'R22_1').unstated).toBe(false);
  });

  test('row 24 by side and TaxCode: what only the engine deducts in the period, only the filing, both with another VAT, and a release the engine deducts in another month, which is the engine’s', () => {
    const october = { from: '2025-10', to: '2025-10' };
    const purchase = (amount: string, base: string) => [
      line('628', 'debit', base, { tax: [vat('301104', base, amount)] }),
      line('4426', 'debit', amount, { tax: [marker('301104')] }),
      line('401', 'credit', base),
    ];
    const release = (amount: string) => [
      line('401', 'debit', '121.00'),
      line('5121', 'credit', '121.00'),
      line('4426', 'debit', amount, { tax: [marker('301305')] }),
      line('4428', 'credit', amount),
    ];
    const code = (saftTaxCode: string, extra: object = {}) => ({
      attributes: { saftTaxCode, ...extra },
    });
    const entries = [
      // Q1 as filed; Q2 with another VAT; Q3 the engine alone.
      entry(
        'input',
        'S-21',
        { base: 10000n, tax: 2100n },
        {
          period: '2025-10',
          entryId: 'q1',
          ...code('301104'),
        },
      ),
      entry(
        'input',
        'S-21',
        { base: 10000n, tax: 1900n },
        {
          period: '2025-10',
          entryId: 'q2',
          ...code('301104'),
        },
      ),
      entry(
        'input',
        'S-21',
        { base: 5000n, tax: 1050n },
        {
          period: '2025-10',
          entryId: 'q3',
          ...code('301104'),
        },
      ),
      // R1's release the engine deducts in November, which the replay never does: the release's
      // chargeable side lies in its note's month.
      entry(
        'input',
        'S-21',
        { base: 10000n, tax: 2100n },
        {
          period: '2025-11',
          entryId: 'r1',
          ...code('301305', { release: 'payment' }),
        },
      ),
    ];
    const replayed = [
      replayedItem('Q1', 'posted', 'q1', purchase('21.00', '100.00')),
      replayedItem('Q2', 'posted', 'q2', purchase('21.00', '100.00')),
      replayedItem('Q3', 'posted', 'q3', [
        line('628', 'debit', '50.00'),
        line('4426', 'debit', '10.50'),
        line('401', 'credit', '60.50'),
      ]),
      replayedItem('Q4', 'posted', null, purchase('4.20', '20.00')),
      replayedItem('R1', 'posted', 'r1', release('21.00')),
    ];
    // Engine 21.00 + 19.00 + 10.50 = 50.50 → 51; filed 21.00 × 3 + 4.20 = 67.20 → 67, stated as
    // 70: neither side's transactions reach the filed value.
    const { attribution, ids } = attributeRow(
      'R22_2',
      '2025-10',
      october,
      { engine: 51n, filed: 70n },
      entries,
      replayed,
    )!;
    // Q3, which its D406 reports on no row, Q4, which the engine holds on none, and R1, which it
    // holds in November, are the engine's: neither side holds them on another row of October.
    expect(attribution).toEqual({
      exact: { engine: true, filed: false },
      codes: { '301104': 4, '301305': 1 },
      sides: { engine: { '301104': 3 }, filed: { '301104': 3, '301305': 1 } },
      transactions: { engine: 4 },
      byCode: {
        '301104': { engineOnly: 1, filedOnly: 1, differs: 1 },
        '301305': { filedOnly: 1 },
      },
    });
    expect(ids).toEqual({
      byClass: { engine: ['Q2', 'Q3', 'Q4', 'R1'] },
      byCode: {
        '301104': { engineOnly: ['Q3'], filedOnly: ['Q4'], differs: ['Q2'] },
        '301305': { filedOnly: ['R1'] },
      },
      unstated: [],
    });
    expect(rowCause(attribution)).toBeUndefined();
    // The release alone, both sides exact: the month the engine deducts it in is no cause of its
    // own, and the row is the engine's.
    const alone = attributeRow(
      'R22_2',
      '2025-10',
      october,
      { engine: 0n, filed: 21n },
      entries.slice(3),
      replayed.slice(4),
    )!.attribution;
    expect(alone).toMatchObject({ transactions: { engine: 1 } });
    expect(rowCause(alone)).toEqual({ class: 'engine-defect', reason: 'ROW:engine' });
    // The same release filed at 25.00: November's 21.00 leaves 4.00 unexplained, the engine's.
    const more = attributeRow(
      'R22_2',
      '2025-10',
      october,
      { engine: 0n, filed: 25n },
      entries.slice(3),
      [replayedItem('R1', 'posted', 'r1', release('25.00'))],
    )!.attribution;
    expect(more).toMatchObject({ transactions: { engine: 1 } });
    expect(rowCause(more)).toEqual({ class: 'engine-defect', reason: 'ROW:engine' });
    // A purchase the engine holds in November beside the release: both the engine's.
    const mixed = attributeRow(
      'R22_2',
      '2025-10',
      october,
      { engine: 0n, filed: 42n },
      [
        ...entries.slice(3),
        entry('input', 'S-21', { base: 10000n, tax: 2100n }, { period: '2025-11', entryId: 'q5' }),
      ],
      [...replayed.slice(4), replayedItem('Q5', 'posted', 'q5', purchase('21.00', '100.00'))],
    )!.attribution;
    expect(mixed).toMatchObject({ transactions: { engine: 2 } });
    expect(rowCause(mixed)).toEqual({ class: 'engine-defect', reason: 'ROW:engine' });
  });

  // The reviewer's probes, as tests of the rule each must follow.
  const note = (id: string, entryId: string, lines: Parameters<typeof transaction>[2]) =>
    replayedItem(id, 'posted', entryId, lines);
  const release = (code: string) => ({ release: 'payment', saftTaxCode: code });

  test('a release linked and deducted in its own month is no release of another month: a second gap in its note is the engine’s', () => {
    // One note pays a VAT-on-collection invoice (4428 C 21.00 to 4426) and books a purchase the
    // engine holds at 19.00 where D406 states 21.00.
    const lines = [
      line('401', 'debit', '121.00'),
      line('5121', 'credit', '121.00'),
      line('4426', 'debit', '21.00', { tax: [marker('301305')] }),
      line('4428', 'credit', '21.00', { tax: [marker('301305')] }),
      line('628', 'debit', '100.00', { tax: [vat('301104', '100.00', '21.00')] }),
      line('4426', 'debit', '21.00', { tax: [marker('301104')] }),
      line('401', 'credit', '121.00'),
    ];
    const entries = [
      // The release as deferred.ts writes it: both sides in the note's month.
      entry(
        'input',
        'S-21',
        { base: 10000n, tax: 2100n },
        {
          period: '2025-10',
          entryId: 'n1',
          attributes: release('301305'),
        },
      ),
      entry(
        'input',
        'S-21',
        { base: -10000n, tax: -2100n },
        {
          period: '2025-10',
          entryId: 'n1',
          exigible: false,
          attributes: release('301305'),
        },
      ),
      entry(
        'input',
        'S-21',
        { base: 10000n, tax: 1900n },
        {
          period: '2025-10',
          entryId: 'n1',
          attributes: { saftTaxCode: '301104' },
        },
      ),
    ];
    const result = attributeRow('R22_2', '2025-10', months, { engine: 40n, filed: 42n }, entries, [
      note('N1', 'n1', lines),
    ])!;
    expect(result.attribution).toMatchObject({
      exact: { engine: true, filed: true },
      transactions: { engine: 1 },
    });
    expect(rowCause(result.attribution)).toEqual({ class: 'engine-defect', reason: 'ROW:engine' });
    // The purchase held in November instead: the note's VAT here and there adds up to the filed,
    // but another VAT period is no class: the engine's.
    const moved = attributeRow(
      'R22_2',
      '2025-10',
      months,
      { engine: 21n, filed: 42n },
      [
        ...entries.slice(0, 2),
        entry(
          'input',
          'S-21',
          { base: 10000n, tax: 2100n },
          { period: '2025-11', entryId: 'n1', attributes: { saftTaxCode: '301104' } },
        ),
      ],
      [note('N1', 'n1', lines)],
    )!;
    expect(moved.attribution).toMatchObject({ transactions: { engine: 1 } });
    expect(rowCause(moved.attribution)).toEqual({ class: 'engine-defect', reason: 'ROW:engine' });
  });

  test('a release whose 4428 line SAGA codes at 11% is put on another row, not in another month', () => {
    const lines = [
      line('401', 'debit', '121.00'),
      line('5121', 'credit', '121.00'),
      line('4426', 'debit', '21.00', { tax: [marker('301306')] }),
      line('4428', 'credit', '21.00', { tax: [marker('301306')] }),
    ];
    const entries = [
      entry(
        'input',
        'S-21',
        { base: 10000n, tax: 2100n },
        {
          period: '2025-10',
          entryId: 'm1',
          attributes: release('301306'),
        },
      ),
      entry(
        'input',
        'S-21',
        { base: -10000n, tax: -2100n },
        {
          period: '2025-10',
          entryId: 'm1',
          exigible: false,
          attributes: release('301306'),
        },
      ),
    ];
    const result = attributeRow('R22_2', '2025-10', months, { engine: 21n, filed: 0n }, entries, [
      note('M1', 'm1', lines),
    ])!;
    expect(rowCause(result.attribution)).toEqual({
      class: 'legal-reading',
      reason: 'ROW:otherRow',
    });
    // Filed at 20.00 on row 25, the share is not the engine's 21.00: the engine's.
    const other = attributeRow('R22_2', '2025-10', months, { engine: 21n, filed: 0n }, entries, [
      note('M1', 'm1', [
        ...lines.slice(0, 2),
        line('4426', 'debit', '20.00', { tax: [marker('301306')] }),
        line('4428', 'credit', '20.00', { tax: [marker('301306')] }),
      ]),
    ])!;
    expect(rowCause(other.attribution)).toEqual({ class: 'engine-defect', reason: 'ROW:engine' });
  });

  test('a posted transaction the engine holds on no row is not put on another row', () => {
    const lines = [
      line('628', 'debit', '100.00', { tax: [vat('301104', '100.00', '21.00')] }),
      line('4426', 'debit', '21.00', { tax: [marker('301104')] }),
      line('401', 'credit', '121.00'),
    ];
    const result = attributeRow(
      'R22_2',
      '2025-10',
      months,
      { engine: 0n, filed: 21n },
      [],
      [note('Q9', 'q9', lines)],
    )!;
    expect(rowCause(result.attribution)).toEqual({ class: 'engine-defect', reason: 'ROW:engine' });
    // Exactly on row 25 in the period, it is on another row.
    const moved = attributeRow(
      'R22_2',
      '2025-10',
      months,
      { engine: 0n, filed: 21n },
      [entry('input', 'S-11', { base: 10000n, tax: 2100n }, { period: '2025-10', entryId: 'q9' })],
      [note('Q9', 'q9', lines)],
    )!;
    expect(rowCause(moved.attribution)).toEqual({
      class: 'legal-reading',
      reason: 'ROW:otherRow',
    });
  });

  test('a transaction held partly or wholly in another month is the engine’s', () => {
    const lines = [
      line('628', 'debit', '100.00', { tax: [vat('301104', '100.00', '21.00')] }),
      line('4426', 'debit', '21.00', { tax: [marker('301104')] }),
      line('401', 'credit', '121.00'),
    ];
    // 5.00 of it held in November, 10.00 here: 6.00 unaccounted for.
    const entries = [
      entry('input', 'S-21', { base: 5000n, tax: 1000n }, { period: '2025-10', entryId: 'p9' }),
      entry('input', 'S-21', { base: 2000n, tax: 500n }, { period: '2025-11', entryId: 'p9' }),
    ];
    const result = attributeRow('R22_2', '2025-10', months, { engine: 10n, filed: 21n }, entries, [
      note('P9', 'p9', lines),
    ])!;
    expect(rowCause(result.attribution)).toEqual({ class: 'engine-defect', reason: 'ROW:engine' });
    // A deferred side, exigible in no period, is no share held elsewhere.
    const deferred = attributeRow(
      'R22_2',
      '2025-10',
      months,
      { engine: 10n, filed: 21n },
      [
        entries[0]!,
        entry(
          'input',
          'S-21',
          { base: 5500n, tax: 1100n },
          {
            period: '2025-10',
            entryId: 'p9',
            exigible: false,
          },
        ),
      ],
      [note('P9', 'p9', lines)],
    )!;
    expect(deferred.attribution.transactions).toEqual({ engine: 1 });
    // All of the rest in November: still the engine's, another VAT period being no class.
    const whole = attributeRow(
      'R22_2',
      '2025-10',
      months,
      { engine: 10n, filed: 21n },
      [
        entries[0]!,
        entry('input', 'S-21', { base: 5500n, tax: 1100n }, { period: '2025-11', entryId: 'p9' }),
      ],
      [note('P9', 'p9', lines)],
    )!;
    expect(rowCause(whole.attribution)).toEqual({ class: 'engine-defect', reason: 'ROW:engine' });
  });

  test('a transaction the replay left unlinked gives its row no cause', () => {
    const lines = [
      line('401', 'debit', '121.00'),
      line('5121', 'credit', '121.00'),
      line('4426', 'debit', '21.00'),
      line('4428', 'credit', '21.00', { tax: [marker('301305')] }),
    ];
    const result = attributeRow(
      'R22_2',
      '2025-10',
      months,
      { engine: 0n, filed: 21n },
      [],
      [note('U1', 'u1', lines)],
      new Set(['u1']),
    )!;
    expect(result.attribution.transactions).toEqual({ unlinked: 1 });
    expect(result.ids.byClass).toEqual({ unlinked: ['U1'] });
    expect(rowCause(result.attribution)).toBeUndefined();
  });

  test('an import’s VAT paid at customs is read from the 4426 line its marker books', () => {
    // The marker on the customs agent's 462 line books the one 4426 line without a block.
    const imported = (agentLines: Parameters<typeof transaction>[2]) => [
      line('628', 'debit', '400.00'),
      line('401', 'credit', '400.00'),
      ...agentLines,
    ];
    const result = (lines: Parameters<typeof transaction>[2]) =>
      attributeRow(
        'R22_2',
        '2025-10',
        months,
        { engine: 84n, filed: 84n },
        [entry('input', 'IMP-21', { tax: 8400n }, { period: '2025-10', entryId: 'i1' })],
        [note('I1', 'i1', lines)],
      )!;
    const agent = [
      line('4426', 'debit', '84.00'),
      line('462', 'credit', '84.00', { tax: [marker('301204')] }),
    ];
    expect(result(imported(agent)).totals).toEqual({ engine: 8400n, filed: 8400n, differing: 0 });
    // The import's VAT is among the row's other shares, its rate named.
    expect(result(imported(agent)).parts).toEqual({
      other: 8400n,
      released: 0n,
      releases: 0,
      alike: true,
      known: true,
      refused: { subjects: [], bani: 0n },
      knownButRefused: true,
      importRates: ['21'],
    });
    // On the 4426 line itself, alike.
    expect(
      result(
        imported([
          line('4426', 'debit', '84.00', { tax: [marker('301204')] }),
          line('462', 'credit', '84.00'),
        ]),
      ).totals,
    ).toEqual({ engine: 8400n, filed: 8400n, differing: 0 });
    // Two 4426 lines without a block: the marker books neither.
    expect(
      result(imported([...agent, line('4426', 'debit', '1.00'), line('5121', 'credit', '1.00')]))
        .totals.filed,
    ).toBe(0n);
    // A 4426 line with the marker and another code's marker: not the import's alone.
    expect(
      result(
        imported([
          line('4426', 'debit', '84.00', { tax: [marker('301204'), marker('301104')] }),
          line('462', 'credit', '84.00'),
        ]),
      ).totals.filed,
    ).toBe(0n);
  });
});

/** Money in bani as D406 writes it. */
const money = (bani: bigint) =>
  `${bani < 0n ? '-' : ''}${(bani < 0n ? -bani : bani) / 100n}.${String((bani < 0n ? -bani : bani) % 100n).padStart(2, '0')}`;
/** An intra-Community acquisition bought in August 2025, its VAT self-assessed: a service
 * (300704, rows 7 and 7.1) or goods (300204, rows 5 and 5.1), the replayed transaction and the
 * engine's entry. Bani; a credit note's are negative. */
const unionAcquisition = (id: string, base: bigint, tax: bigint, goods = false) => {
  const code = goods ? '300204' : '300704';
  const item: ReplayedTransaction = {
    month: '2025-08',
    id,
    entryId: id.toLowerCase(),
    outcome: 'posted',
    subject: `migration:synthetic:${id}`,
    ...mapped(
      transaction(id, '2025-08-10', [
        line(goods ? '371' : '628', 'debit', money(base), {
          tax: [vat(code, money(base), money(tax))],
        }),
        line('4426', 'debit', money(tax), { tax: [marker(code)] }),
        line('4427', 'credit', money(tax), { tax: [marker(code)] }),
        line('401', 'credit', money(base)),
      ]),
    ),
  };
  const engineEntry = entry(
    'output',
    goods ? 'AIC-21' : 'RC-EU-SERV',
    { base, tax },
    { period: '2025-08', entryId: id.toLowerCase() },
  );
  return { item, entry: engineEntry, base, tax };
};
/** A Union service bought in August 2025, its VAT at 21%. */
const unionService = (id: string, base: bigint) =>
  unionAcquisition(id, base, (base * 21n + 50n) / 100n);
/** Union services S01, S02, … of these bases. */
const unionServices = (bases: readonly bigint[]) =>
  bases.map((base, i) => unionService(`S${String(i + 1).padStart(2, '0')}`, base));
/** The reviewer's 16 bases, from 61.37 to 497.90 lei. */
const probeBases =
  '6137 8822 11290 13451 15009 17776 19903 22134 24587 27311 30068 33420 36912 41255 45580 49790'
    .split(' ')
    .map(BigInt);
/** A return's values of rows 5 and 7, the rows 20 and 22 repeating them as a D300 does. */
const mirrored =
  (values: (element: string) => { engine: bigint; filed: bigint }) => (element: string) =>
    values(element.replace(/^R18_/, 'R5_').replace(/^R20_/, 'R7_'));
const roundLei = (bani: bigint) => (bani < 0n ? -((-bani + 50n) / 100n) : (bani + 50n) / 100n);

/** Rows 5 and 7 as the engine holds every acquisition by its code and a filing moved those at
 * `moved` (indexes) to the other row, each row rounded from bani; 20 and 22 repeat them. */
const movedBetween =
  (acquisitions: readonly ReturnType<typeof unionAcquisition>[], moved: readonly number[]) =>
  (element: string) => {
    const row = element.replace(/^R18_/, 'R5_').replace(/^R20_/, 'R7_');
    const field = row.endsWith('_2') ? 'tax' : 'base';
    const five = row.startsWith('R5');
    const goods = (item: ReturnType<typeof unionAcquisition>) => item.entry.code === 'AIC-21';
    const add = (keep: (item: (typeof acquisitions)[number], index: number) => boolean) =>
      acquisitions.reduce((sum, item, index) => sum + (keep(item, index) ? item[field] : 0n), 0n);
    return {
      engine: roundLei(add((item) => goods(item) === five)),
      filed: roundLei(add((item, index) => (goods(item) !== moved.includes(index)) === five)),
    };
  };
/** `saftCodeMove` for August's acquisitions as a filing moved those at `moved`. */
const moveOf = (
  acquisitions: readonly ReturnType<typeof unionAcquisition>[],
  moved: readonly number[] | ((element: string) => { engine: bigint; filed: bigint }),
) =>
  saftCodeMove(
    '2025-08',
    { from: '2025-08', to: '2025-08' },
    typeof moved === 'function' ? moved : movedBetween(acquisitions, moved),
    acquisitions.map((item) => item.entry),
    acquisitions.map((item) => item.item),
  );

/**
 * The oracle for a filing's rows 5 and 7 over acquisitions its code puts on row 7: every set of
 * them, by brute force in numbers, and of those whose base and VAT, taken from row 7 to row 5 in
 * bani, give each filed value rounded per row, the smallest size, how many sets of it there are
 * and the first.
 */
function fitOracle(acquisitions: readonly ReturnType<typeof unionAcquisition>[]) {
  const n = acquisitions.length;
  const base = acquisitions.map((item) => Number(item.base));
  const tax = acquisitions.map((item) => Number(item.tax));
  const total = { base: base.reduce((a, b) => a + b, 0), tax: tax.reduce((a, b) => a + b, 0) };
  const sums = {
    base: new Float64Array(1 << n),
    tax: new Float64Array(1 << n),
    size: new Uint8Array(1 << n),
  };
  for (let mask = 1; mask < 1 << n; mask++) {
    const low = 31 - Math.clz32(mask & -mask);
    const rest = mask & (mask - 1);
    sums.base[mask] = sums.base[rest]! + base[low]!;
    sums.tax[mask] = sums.tax[rest]! + tax[low]!;
    sums.size[mask] = sums.size[rest]! + 1;
  }
  const lei = (bani: number) =>
    bani < 0 ? -Math.floor((-bani + 50) / 100) : Math.floor((bani + 50) / 100);
  return (filed: (element: string) => bigint) => {
    const want = ['R5_1', 'R5_2', 'R7_1', 'R7_2'].map((element) => Number(filed(element)));
    let size: number | null = null;
    let count = 0;
    let first: number | undefined;
    for (let mask = 1; mask < 1 << n; mask++) {
      const b = sums.base[mask]!;
      const t = sums.tax[mask]!;
      if (
        lei(b) !== want[0] ||
        lei(t) !== want[1] ||
        lei(total.base - b) !== want[2] ||
        lei(total.tax - t) !== want[3]
      )
        continue;
      const s = sums.size[mask]!;
      if (size === null || s < size) [size, count, first] = [s, 1, mask];
      else if (s === size) count++;
    }
    const indexes =
      first === undefined ? undefined : [...Array(n).keys()].filter((i) => first! & (1 << i));
    return { size, count, first: indexes };
  };
}

describe('the transactions behind rows 5 and 7, and the invoices behind rows A and B', () => {
  test('the transactions a filing moved between rows 5 and 7, found by their amounts', () => {
    // S1 and S2, services, on row 7 by their code (300704); G1, goods, on row 5 (300204).
    const s1 = unionService('S1', 10000n);
    const s2 = unionService('S2', 700n);
    const g1 = { ...unionAcquisition('G1', 20000n, 4200n, true) };
    const replayed: ReplayedTransaction[] = [s1.item, g1.item, s2.item];
    const august = { from: '2025-08', to: '2025-08' };
    const entries = [s1.entry, g1.entry, s2.entry];
    // The engine's rows 5 and 5.1: 200.00 and 42.00; 7 and 7.1: 107.00 and 22.47. The filing
    // has S1 on row 5.
    const engine: Record<string, bigint> = {
      R5_1: 200n,
      R5_2: 42n,
      R5_1_1: 200n,
      R5_1_2: 42n,
      R7_1: 107n,
      R7_2: 22n,
      R7_1_1: 107n,
      R7_1_2: 22n,
    };
    const filed: Record<string, bigint> = {
      R5_1: 300n,
      R5_2: 63n,
      R5_1_1: 300n,
      R5_1_2: 63n,
      R7_1: 7n,
      R7_2: 1n,
      R7_1_1: 7n,
      R7_1_2: 1n,
    };
    const values = (moved: Record<string, bigint>) =>
      mirrored((element: string) => ({
        engine: engine[element] ?? 0n,
        filed: moved[element] ?? 0n,
      }));
    // Every transaction with a share in either row is a candidate, G1 too.
    expect(saftCodeMove('2025-08', august, values(filed), entries, replayed)).toEqual({
      candidates: ['G1', 'S1', 'S2'],
      moved: ['S1'],
      fitting: 1,
      combined: true,
      split: null,
    });
    // 8 lei of base moved, which no set of the transactions is: none, the three together
    // included.
    const seven = {
      R5_1: 208n,
      R5_2: 43n,
      R5_1_1: 208n,
      R5_1_2: 43n,
      R7_1: 99n,
      R7_2: 21n,
      R7_1_1: 99n,
      R7_1_2: 21n,
    };
    expect(saftCodeMove('2025-08', august, values(seven), entries, replayed)).toEqual({
      candidates: ['G1', 'S1', 'S2'],
      moved: null,
      fitting: 0,
      combined: true,
      split: null,
    });
    // S1 on row 5 and still on row 7: added to row 5, not moved from row 7; the rows added
    // together are not the engine's either.
    expect(
      saftCodeMove(
        '2025-08',
        august,
        values({ ...filed, R7_1: 107n, R7_2: 22n, R7_1_1: 107n, R7_1_2: 22n }),
        entries,
        replayed,
      ),
    ).toMatchObject({ moved: null, combined: false, split: null });
    // The engine's values not its entries': no set either.
    expect(
      saftCodeMove(
        '2025-08',
        august,
        (element) => ({ ...values(filed)(element), engine: values(filed)(element).engine + 1n }),
        entries,
        replayed,
      ).moved,
    ).toBeNull();
    // Rows 20 and 22 not repeating rows 5 and 7 as the move gives them: no set.
    expect(
      saftCodeMove(
        '2025-08',
        august,
        (element) => ({
          ...values(filed)(element),
          ...(element === 'R18_1' ? { filed: 299n } : element === 'R20_1' ? { filed: 8n } : {}),
        }),
        entries,
        replayed,
      ),
    ).toMatchObject({ moved: null, fitting: 0, combined: true, split: null });
    // Row 20 alone above row 5, row 22 repeating row 7: S1 moved gives rows 5 and 7 but not
    // row 20, so no set fits; a leu above, rows 20 and 22 added together can still be the
    // engine's 307.00 (300.50 + 6.50), two lei above they cannot.
    const r18 = (value: bigint) =>
      saftCodeMove(
        '2025-08',
        august,
        (element) => ({
          ...values(filed)(element),
          ...(element === 'R18_1' ? { filed: value } : {}),
        }),
        entries,
        replayed,
      );
    expect(r18(301n)).toMatchObject({ moved: null, fitting: 0, combined: true, split: null });
    expect(r18(302n)).toMatchObject({ moved: null, fitting: 0, combined: false, split: null });
    expect(
      saftCodeMove('2025-09', { from: '2025-09', to: '2025-09' }, values(filed), [], replayed),
    ).toEqual({ candidates: [], moved: null, fitting: 0, combined: false, split: null });
    // A second service of 7.00, so that two single transactions fit 7 lei moved: no set is
    // named, only how many fit, and no larger set is searched.
    const twin: ReplayedTransaction = { ...s2.item, id: 'S2b', entryId: 's2b' };
    const sevenMoved: Record<string, bigint> = {
      R5_1: 207n,
      R5_2: 43n,
      R5_1_1: 207n,
      R5_1_2: 43n,
      R7_1: 107n,
      R7_2: 22n,
      R7_1_1: 107n,
      R7_1_2: 22n,
    };
    const withTwin = mirrored((element: string) => ({
      engine:
        {
          ...engine,
          R7_1: 114n,
          R7_2: 24n,
          R7_1_1: 114n,
          R7_1_2: 24n,
        }[element] ?? 0n,
      filed: sevenMoved[element] ?? 0n,
    }));
    const twinEntries = [...entries, unionService('S2b', 700n).entry];
    expect(saftCodeMove('2025-08', august, withTwin, twinEntries, [...replayed, twin])).toEqual({
      candidates: ['G1', 'S1', 'S2', 'S2b'],
      moved: null,
      fitting: 2,
      combined: true,
      split: null,
    });
    // G1 posted but held by the engine on no row: the engine does not hold every transaction as
    // its D406 states it, and a filing with S1 on row 5 and no G1 is not read as a move.
    const unheld = mirrored((element: string) => ({
      engine: { R7_1: 107n, R7_2: 22n, R7_1_1: 107n, R7_1_2: 22n }[element] ?? 0n,
      filed:
        {
          R5_1: 100n,
          R5_2: 21n,
          R5_1_1: 100n,
          R5_1_2: 21n,
          R7_1: 7n,
          R7_2: 1n,
          R7_1_1: 7n,
          R7_1_2: 1n,
        }[element] ?? 0n,
    }));
    const notHeld = saftCodeMove(
      '2025-08',
      august,
      unheld,
      [s1.entry, s2.entry],
      [s1.item, { ...g1.item, entryId: null }, s2.item],
    );
    expect(notHeld).toEqual({
      candidates: ['G1', 'S1', 'S2'],
      moved: null,
      fitting: 0,
      combined: true,
      split: null,
      placed: false,
    });
    expect(saftCodeRowsOf(notHeld).cause).toBeUndefined();
    expect(saftCodeRowsOf(notHeld).entry).toMatchObject({ exact: false, placed: false });
  });

  test('an engine holding a transaction on the other row than its D406 code: no move is searched, and the transaction reading names it', () => {
    // G1 and G2 goods (row 5), S1 and S2 services (row 7) by their D406 code; the engine holds
    // S1 on row 5 (its entry AIC-21). The filing follows the D406 codes and moves nothing.
    const held = (id: string, base: bigint, goods: boolean, engineGoods = goods) => {
      const tax = (base * 21n + 50n) / 100n;
      const own = unionAcquisition(id, base, tax, goods);
      return { ...own, entry: unionAcquisition(id, base, tax, engineGoods).entry, goods };
    };
    const august = { from: '2025-08', to: '2025-08' };
    const valuesOf = (list: readonly ReturnType<typeof held>[]) =>
      mirrored((element: string) => {
        const field = element.endsWith('_2') ? 'tax' : 'base';
        const five = element.startsWith('R5');
        const add = (keep: (item: ReturnType<typeof held>) => boolean) =>
          list.reduce((sum, item) => sum + (keep(item) ? item[field] : 0n), 0n);
        return {
          engine: roundLei(add((item) => (item.entry.code === 'AIC-21') === five)),
          filed: roundLei(add((item) => item.goods === five)),
        };
      });
    const misplaced = [
      held('G1', 30000n, true),
      held('G2', 12000n, true),
      held('S1', 30000n, false, true),
      held('S2', 50000n, false),
    ];
    const run = (list: readonly ReturnType<typeof held>[]) =>
      saftCodeMove(
        '2025-08',
        august,
        valuesOf(list),
        list.map((item) => item.entry),
        list.map((item) => item.item),
      );
    // G1, of S1's amount, would fit a move by the filing; the engine's placement is S1's.
    const found = run(misplaced);
    expect(found).toEqual({
      candidates: ['G1', 'G2', 'S1', 'S2'],
      moved: null,
      fitting: 0,
      combined: true,
      split: null,
      placed: false,
    });
    expect(saftCodeRowsOf(found).cause).toBeUndefined();
    expect(
      attributeRow(
        'R5_1',
        '2025-08',
        august,
        valuesOf(misplaced)('R5_1'),
        misplaced.map((item) => item.entry),
        misplaced.map((item) => item.item),
      )?.ids.byClass,
    ).toEqual({ otherRow: ['S1'] });
    // Sixteen goods and a service of three goods' bases together, held on row 5: not the
    // filing's own split either.
    const goods = probeBases.map((base, i) =>
      held(`G${String(i + 1).padStart(2, '0')}`, base, true),
    );
    const sixteen = [
      ...goods,
      held('S99', probeBases[0]! + probeBases[7]! + probeBases[15]!, false, true),
    ];
    const split = run(sixteen);
    expect(split).toMatchObject({ moved: null, split: null, placed: false });
    expect(saftCodeRowsOf(split).cause).toBeUndefined();
  });

  test('a move that splits a row’s rounding: VAT under one leu moved, row 5 one leu down and row 7 one leu up, in bani', () => {
    // G1, goods, 100.00 + 21.00, and G2, a VAT adjustment of goods of 0.60 without a base, on
    // row 5; S1, a service, 49.52 + 10.40, on row 7. The engine's row 5 VAT is 21.60, 22 lei,
    // and row 7's 10.40, 10 lei; the filing has G2 on row 7: 21.00 and 11.00, so 21 and 11.
    const acquisitions = [
      unionAcquisition('G1', 10000n, 2100n, true),
      unionAcquisition('G2', 0n, 60n, true),
      unionService('S1', 4952n),
    ];
    expect(acquisitions[2]!.tax).toBe(1040n);
    const values = movedBetween(acquisitions, [1]);
    expect(
      ['R5_1', 'R5_2', 'R7_1', 'R7_2'].map((element) => [
        element,
        values(element).engine,
        values(element).filed,
      ]),
    ).toEqual([
      ['R5_1', 100n, 100n],
      ['R5_2', 22n, 21n],
      ['R7_1', 50n, 50n],
      ['R7_2', 10n, 11n],
    ]);
    expect(moveOf(acquisitions, [1])).toEqual({
      candidates: ['G1', 'G2', 'S1'],
      moved: ['G2'],
      fitting: 1,
      combined: true,
      split: null,
    });
  });

  test('credit notes a filing put on row 5 though their code puts them on row 7: their negative shares move as they are', () => {
    // S1, a service of 200.00 + 42.00, and C1 and C2, its credit notes of -50.00 - 10.50 and
    // -12.00 - 2.52, on row 7 by their code: the engine's row 7 is 138.00 + 28.98. The filing
    // declares both credit notes on row 5: -62.00 - 13.02 there, 200.00 + 42.00 on row 7.
    const acquisitions = [
      unionAcquisition('C1', -5000n, -1050n),
      unionAcquisition('C2', -1200n, -252n),
      unionAcquisition('S1', 20000n, 4200n),
    ];
    const values = movedBetween(acquisitions, [0, 1]);
    expect(
      ['R5_1', 'R5_2', 'R7_1', 'R7_2'].map((element) => [
        element,
        values(element).engine,
        values(element).filed,
      ]),
    ).toEqual([
      ['R5_1', 0n, -62n],
      ['R5_2', 0n, -13n],
      ['R7_1', 138n, 200n],
      ['R7_2', 29n, 42n],
    ]);
    expect(moveOf(acquisitions, [0, 1])).toEqual({
      candidates: ['C1', 'C2', 'S1'],
      moved: ['C1', 'C2'],
      fitting: 1,
      combined: true,
      split: null,
    });
    // One credit note alone: named alone.
    expect(moveOf(acquisitions, [0])).toMatchObject({ moved: ['C1'], fitting: 1 });
  });

  test('a filing that splits rows 5 and 7 by three transactions, which no single one or pair makes up: the rows are its own split, how many sets of three fit counted, none named', () => {
    // Four services, three of them moved, which no single service or pair makes up.
    const few = unionServices(probeBases.slice(0, 4));
    expect(moveOf(few, [0, 1, 2])).toEqual({
      candidates: ['S01', 'S02', 'S03', 'S04'],
      moved: null,
      fitting: 0,
      combined: true,
      split: { size: 3, fitting: 1 },
    });
    // 18 services, three moved: the only set of three that fits, still not named.
    const many = unionServices([...probeBases, 53861n, 58123n]);
    const split = moveOf(many, [0, 7, 15]);
    expect(split).toMatchObject({ moved: null, fitting: 0, combined: true });
    expect(split.split).toEqual({
      size: 3,
      fitting: fitOracle(many)((element) => movedBetween(many, [0, 7, 15])(element).filed).count,
    });
    expect(split.split!.fitting).toBe(1);
    // Seven lei of base and one of VAT moved, which no set of the services makes up: no split.
    const services = unionServices(probeBases.slice(0, 4));
    const seven = (element: string) => {
      const own = movedBetween(services, [])(element);
      const row = element.replace(/^R18_/, 'R5_').replace(/^R20_/, 'R7_');
      const by = row.endsWith('_2') ? 1n : 7n;
      return { engine: own.engine, filed: row.startsWith('R5') ? by : own.filed - by };
    };
    expect(moveOf(services, seven)).toEqual({
      candidates: ['S01', 'S02', 'S03', 'S04'],
      moved: null,
      fitting: 0,
      combined: true,
      split: null,
    });
    // The same moved with one leu more on row 5's VAT (and row 20's): the rows added together
    // still round so, each on its own, but no set gives the values; with two lei more they no
    // longer do, and no larger set is searched.
    const more = (by: bigint) => (element: string) => {
      const own = movedBetween(few, [0, 1, 2])(element);
      return element === 'R5_2' || element === 'R18_2' ? { ...own, filed: own.filed + by } : own;
    };
    expect(moveOf(few, more(1n))).toMatchObject({
      moved: null,
      fitting: 0,
      combined: true,
      split: null,
    });
    expect(moveOf(few, more(2n))).toMatchObject({
      moved: null,
      fitting: 0,
      combined: false,
      split: null,
    });
  });

  test('single transactions first, then pairs, whatever the number of candidates; a larger set only for the filing’s own split', () => {
    // 18 Union services of August, VAT at 21% each.
    const many = unionServices([...probeBases, 53861n, 58123n]);
    expect(moveOf(many, [5])).toEqual({
      candidates: many.map((item) => item.item.id),
      moved: ['S06'],
      fitting: 1,
      combined: true,
      split: null,
    });
    expect(moveOf(many, [2, 13])).toMatchObject({ moved: ['S03', 'S14'], fitting: 1 });
    // 100.00 moved, which S01 makes up alone and S02 with S03 together: the single transaction
    // is searched first, and named.
    const split = unionServices([10000n, 4000n, 6000n]);
    expect(moveOf(split, [0])).toMatchObject({ moved: ['S01'], fitting: 1, split: null });
    // S02 and S03 moved, as S01 alone would be: the amounts cannot tell them apart, and the single
    // transaction is named.
    expect(moveOf(split, [1, 2])).toMatchObject({ moved: ['S01'], fitting: 1, split: null });
  });

  test('16 services and arbitrary whole-lei moves: a set named only when one single transaction, or else one pair, fits; otherwise the smallest larger sets counted', () => {
    // The reviewer's probe: 16 Union services of August, bases from 61.37 to 497.90 lei, VAT 21%
    // each; a filing moves a whole-lei base, its VAT at 21%, from rows 7 and 7.1 to 5 and 5.1.
    const services = unionServices(probeBases);
    const lei = (bani: bigint) => (bani + 50n) / 100n;
    const totals = {
      base: services.reduce((sum, item) => sum + item.base, 0n),
      tax: services.reduce((sum, item) => sum + item.tax, 0n),
    };
    const engine = { base: lei(totals.base), tax: lei(totals.tax) };
    // The rule's answer against the oracle's (every one of the 65,536 sets), for a filing's
    // values: a single transaction or pair named exactly when the oracle finds it alone at its
    // size; with none, the smallest larger size and how many sets of it fit.
    const tally = { named: 0, ambiguous: 0, split: 0, none: 0 };
    const smallestFit = fitOracle(services);
    const check = (filed: (element: string) => bigint) => {
      const result = moveOf(
        services,
        mirrored((element) => ({
          engine: movedBetween(services, [])(element).engine,
          filed: filed(element),
        })),
      );
      const { size, count, first } = smallestFit(filed);
      if (size !== null && size <= 2) {
        expect(result.fitting).toBe(count);
        expect(result.moved).toEqual(
          count === 1 ? first!.map((index) => services[index]!.item.id) : null,
        );
        expect(result.split).toBeNull();
      } else {
        expect(result).toMatchObject({ moved: null, fitting: 0 });
        expect(result.split).toEqual(size === null ? null : { size, fitting: count });
      }
      tally[size === null ? 'none' : size > 2 ? 'split' : count === 1 ? 'named' : 'ambiguous']++;
      return result;
    };
    for (let i = 0; i < 40; i++) {
      const base = 100n + BigInt(i) * 97n;
      const tax = (base * 21n + 50n) / 100n;
      const filed: Record<string, bigint> = {
        R5_1: base,
        R5_2: tax,
        R5_1_1: base,
        R5_1_2: tax,
        R7_1: engine.base - base,
        R7_2: engine.tax - tax,
        R7_1_1: engine.base - base,
        R7_1_2: engine.tax - tax,
      };
      check((element) => filed[element] ?? 0n);
    }
    // Of the 40 moves, no single service or pair makes up any: sets of three to eleven make up
    // 24 of them, the filing's own split, and nothing the other 16.
    expect(tally).toEqual({ named: 0, ambiguous: 0, split: 24, none: 16 });

    // Each service moved alone, and each pair of them: a set is named when it alone fits at the
    // size that decides. Of the 136 moves, 11 pairs fit another pair as well and get no cause; 3
    // pairs make up a single service's amounts, which is searched first and named in their place.
    Object.assign(tally, { named: 0, ambiguous: 0, split: 0, none: 0 });
    let found = 0;
    const oneOrTwo = services.flatMap((_, i) => [
      [i],
      ...services.slice(i + 1).map((_, k) => [i, i + 1 + k]),
    ]);
    expect(oneOrTwo).toHaveLength(16 + 120);
    for (const moved of oneOrTwo) {
      const result = check((element) => movedBetween(services, moved)(element).filed);
      if (result.moved?.join() === moved.map((index) => services[index]!.item.id).join()) found++;
    }
    expect({ ...tally, found }).toEqual({
      named: 125,
      ambiguous: 11,
      split: 0,
      none: 0,
      found: 122,
    });
  });

  test('rows 5 and 7 take a cause with one single transaction or pair named, or the filing’s own split; several single transactions or pairs are counted, none named', () => {
    const move = { candidates: ['S1', 'S2', 'S2b'], combined: true, split: null };
    expect(saftCodeRowsOf({ ...move, moved: ['S1'], fitting: 1 })).toEqual({
      entry: {
        exact: true,
        cause: 'FILED_ROW_DIFFERS_FROM_SAFT_CODE',
        transactions: 3,
        moved: 1,
        combined: true,
      },
      manifest: { transactions: ['S1', 'S2', 'S2b'], moved: ['S1'] },
      cause: 'FILED_ROW_DIFFERS_FROM_SAFT_CODE',
    });
    expect(saftCodeRowsOf({ ...move, moved: null, fitting: 2 })).toEqual({
      entry: { exact: false, transactions: 3, fitting: 2, combined: true },
      manifest: { transactions: ['S1', 'S2', 'S2b'] },
    });
    // No single transaction or pair fits, the rows added together are the engine's and sets of
    // three fit: the filing's own split, none named.
    expect(
      saftCodeRowsOf({ ...move, moved: null, fitting: 0, split: { size: 3, fitting: 4 } }),
    ).toEqual({
      entry: {
        exact: true,
        cause: 'FILED_ROWS_5_7_SPLIT',
        transactions: 3,
        combined: true,
        split: { size: 3, fitting: 4 },
      },
      manifest: { transactions: ['S1', 'S2', 'S2b'] },
      cause: 'FILED_ROWS_5_7_SPLIT',
    });
    // Nothing fits, or the search stopped undecided: no cause.
    expect(saftCodeRowsOf({ ...move, moved: null, fitting: 0 })).toEqual({
      entry: { exact: false, transactions: 3, combined: true },
      manifest: { transactions: ['S1', 'S2', 'S2b'] },
    });
    expect(saftCodeRowsOf({ ...move, moved: null, fitting: 0, capped: true }).entry).toEqual({
      exact: false,
      transactions: 3,
      combined: true,
      capped: true,
    });
    expect(saftCodeRowsOf({ ...move, combined: false, moved: null, fitting: 0 }).entry).toEqual({
      exact: false,
      transactions: 3,
      combined: false,
    });
  });

  test('the invoices deferred at a period’s end on each side, matched by the document the replay recorded', () => {
    const deferred = (document: string, base: bigint, deductible: bigint, period: string) =>
      entry(
        'input',
        'S-21',
        { base, tax: deductible, deductible },
        { period, exigible: false, attributes: { invoice: document } },
      );
    const entries = [
      // d1 deferred in January and released in February; d2 and d3 still deferred.
      deferred('d1', 100000n, 21000n, '2026-01'),
      deferred('d1', -100000n, -21000n, '2026-02'),
      deferred('d2', 50000n, 10500n, '2026-01'),
      deferred('d3', 20000n, 4200n, '2026-01'),
      // Released, and exigible: no deferral.
      entry('input', 'S-21', { base: 100000n, tax: 21000n }, { period: '2026-02' }),
    ];
    const invoice = (
      id: string,
      documentId: string | null,
      bookingDate: string,
      vat: string,
      releases: { date: string | null; vat: string | null; storno?: string | null }[] = [],
      direction: 'purchase' | 'sale' = 'purchase',
    ) => ({ key: `${direction}:${id}`, direction, bookingDate, vat, releases, documentId });
    const invoices = [
      invoice('1', 'd1', '2026-01-10', '210.00', [{ date: '2026-02-15', vat: '210.00' }]),
      invoice('2', 'd2', '2026-01-12', '105.00'),
      // Paid in SAGA in January, still deferred in the engine.
      invoice('3', 'd3', '2026-01-05', '42.00', [{ date: '2026-01-20', vat: '42.00' }]),
      // Booked before the opening, without a document in the engine.
      invoice('4', null, '2025-12-01', '30.00'),
      // A settlement without a date.
      invoice('5', null, '2026-01-03', '20.00', [{ date: null, vat: '20.00' }]),
      invoice('6', null, '2026-01-03', '20.00', [], 'sale'),
      invoice('7', null, '2026-03-02', '20.00'),
      // Booked on the opening day: inside the books, not before them.
      invoice('8', null, '2026-01-01', '10.00'),
    ];
    expect(deferredOpen('purchase', '2026-02-28', entries, invoices, '2026-01-01')).toEqual({
      counts: {
        engine: 2,
        filed: 3,
        both: 1,
        engineOnly: 1,
        filedOnly: 2,
        filedOnlyBeforeOpening: 1,
        unknown: 1,
        stornoNetted: 0,
      },
      ids: { engineOnly: ['purchase:3'], filedOnly: ['purchase:4', 'purchase:8'] },
    });
    // At January's end d1 is open on both sides.
    expect(
      deferredOpen('purchase', '2026-01-31', entries, invoices, '2026-01-01').counts,
    ).toMatchObject({ engine: 3, filed: 4, both: 2, engineOnly: 1, filedOnly: 2 });
    // F-9 (VAT 63.00, 21.00 paid in January) settled by storno in February by F-10, which takes
    // back the 42.00 left: the two net to nothing, whatever TVAINC the storno settlement states.
    const storno = (tvainc: string | null) => [
      invoice('9', null, '2026-01-07', '63.00', [
        { date: '2026-01-25', vat: '21.00' },
        { date: '2026-02-10', vat: tvainc, storno: 'purchase:10' },
      ]),
      invoice('10', null, '2026-02-10', '-42.00'),
    ];
    for (const tvainc of ['0.00', '42.00', null])
      expect(deferredOpen('purchase', '2026-02-28', [], storno(tvainc), '2026-01-01')).toEqual({
        counts: {
          engine: 0,
          filed: 0,
          both: 0,
          engineOnly: 0,
          filedOnly: 0,
          filedOnlyBeforeOpening: 0,
          unknown: 0,
          stornoNetted: 2,
        },
        ids: { engineOnly: [], filedOnly: [] },
      });
    // Before the storno, F-9 is open alone; a storno invoice taking back 40.00 of the 42.00 left
    // nets nothing, both stay as they are; one booked after the end, or not found, neither.
    expect(
      deferredOpen('purchase', '2026-01-31', [], storno('0.00'), '2026-01-01').ids.filedOnly,
    ).toEqual(['purchase:9']);
    const partial = storno('0.00');
    partial[1] = { ...partial[1]!, vat: '-40.00' };
    expect(deferredOpen('purchase', '2026-02-28', [], partial, '2026-01-01')).toMatchObject({
      counts: { filed: 2, stornoNetted: 0 },
      ids: { filedOnly: ['purchase:10', 'purchase:9'] },
    });
    const later = storno('0.00');
    later[1] = { ...later[1]!, bookingDate: '2026-03-02' };
    expect(
      deferredOpen('purchase', '2026-02-28', [], later, '2026-01-01').counts.stornoNetted,
    ).toBe(0);
    const unresolved = storno('0.00');
    unresolved[0] = {
      ...unresolved[0]!,
      releases: [unresolved[0]!.releases[0]!, { date: '2026-02-10', vat: '0.00', storno: null }],
    };
    expect(
      deferredOpen('purchase', '2026-02-28', [], unresolved, '2026-01-01').counts,
    ).toMatchObject({ filed: 2, stornoNetted: 0 });
    // A storno settlement whose key names its own invoice, paid in full before: nothing to net
    // it against, and nothing left open.
    const itself = [
      invoice('11', null, '2026-01-07', '42.00', [
        { date: '2026-01-20', vat: '42.00' },
        { date: '2026-02-10', vat: '0.00', storno: 'purchase:11' },
      ]),
    ];
    expect(deferredOpen('purchase', '2026-02-28', [], itself, '2026-01-01').counts).toMatchObject({
      filed: 0,
      unknown: 0,
      stornoNetted: 0,
    });
  });

  test('rows A to B1 in bani as the engine adds them: per invoice, B1 by its own entry’s tax point', () => {
    const own = (document: string, base: bigint, tax: bigint, taxPoint: string, period: string) =>
      ({
        ...entry(
          'input',
          'S-21',
          { base, tax, deductible: tax },
          { period, exigible: false, attributes: { invoice: document } },
        ),
        documentId: document,
        taxPoint,
      }) as EngineTaxRow;
    const entries = [
      own('d1', 100050n, 21010n, '2025-09-10', '2025-09'),
      own('d2', 50000n, 10500n, '2026-01-12', '2026-01'),
      // d2's release in February and d3's in March, after the period.
      {
        ...own('d2', -20000n, -4200n, '2026-02-03', '2026-02'),
        attributes: { invoice: 'd2', release: 'payment' },
      } as unknown as EngineTaxRow,
      own('d3', 10000n, 2100n, '2026-03-02', '2026-03'),
      // Deferred without an invoice: no row holds it.
      entry('input', 'S-21', { base: 1000n, tax: 210n }, { period: '2026-01', exigible: false }),
      entry(
        'output',
        'S-21',
        { base: 30000n, tax: 6300n },
        {
          period: '2025-Q4',
          exigible: false,
          attributes: { invoice: 's1' },
        },
      ),
    ];
    expect(deferredTotals(entries, '2026-02', '2025-09-01')).toEqual({
      valoare_a: 30000n,
      tva_a: 6300n,
      valoare_b: 130050n,
      tva_b: 27310n,
      valoare_b1: 130050n,
      tva_b1: 27310n,
    });
    // From October, d1's tax point is out of B1; s1 names no tax point of its own.
    expect(deferredTotals(entries, '2026-02', '2025-10-01')).toMatchObject({
      valoare_b1: 30000n,
      tva_b1: 6300n,
    });
    expect(deferredTotals(entries, '2026-02', '2025-10-01').valoare_a1).toBeUndefined();
  });
});

describe('the rules of rows A to B1, rows 5 and 7, and a stopped D300, on their amounts', () => {
  const values = (engine: bigint, filed: bigint) => ({ engine, filed });
  const none = { total: 0n, causes: new Set<never>() };
  const left = (
    total: bigint | null,
    ...causes: ('DEFERRED_INVOICE_MISMATCH' | 'DEFERRED_INVOICE_SHARED')[]
  ) => ({
    total,
    causes: new Set(causes),
  });

  test('the carried opening and an unlinked release each explain a row A to B1 only for exactly what they defer', () => {
    // The engine holds 210.40 (210), the carried invoices 40.00 more: filed 250.
    expect(deferredRowCause(21040n, 4000n, none, values(210n, 250n))).toEqual({
      class: 'unsupported',
      reason: 'OPENING_DEFERRED_CARRIED',
    });
    for (const filed of [251n, 260n, 200n])
      expect(deferredRowCause(21040n, 4000n, none, values(210n, filed))).toBeUndefined();
    // Not the engine's own amount, unknown, nothing carried, or an unlinked release besides.
    expect(deferredRowCause(21040n, 4000n, none, values(211n, 250n))).toBeUndefined();
    expect(
      deferredRowCause(21040n, 0n, left(2100n, 'DEFERRED_INVOICE_MISMATCH'), values(209n, 189n)),
    ).toBeUndefined();
    expect(deferredRowCause(21040n, null, none, values(210n, 250n))).toBeUndefined();
    expect(deferredRowCause(21040n, 0n, none, values(210n, 210n))).toBeUndefined();
    expect(deferredRowCause(21040n, 4000n, left(0n), values(210n, 250n))?.reason).toBe(
      'OPENING_DEFERRED_CARRIED',
    );
    expect(
      deferredRowCause(21040n, 4000n, left(2100n, 'DEFERRED_INVOICE_MISMATCH'), values(210n, 250n)),
    ).toBeUndefined();
    // The unlinked release takes 21.00: filed 189.
    expect(
      deferredRowCause(21040n, 0n, left(2100n, 'DEFERRED_INVOICE_MISMATCH'), values(210n, 189n)),
    ).toEqual({
      class: 'source-inconsistency',
      reason: 'RELEASE_UNLINKED:DEFERRED_INVOICE_MISMATCH',
    });
    expect(
      deferredRowCause(21040n, 0n, left(2100n, 'DEFERRED_INVOICE_MISMATCH'), values(210n, 147n)),
    ).toBeUndefined();
    // Two causes, an amount not stated, or a carried invoice besides: none.
    expect(
      deferredRowCause(
        21040n,
        0n,
        left(2100n, 'DEFERRED_INVOICE_MISMATCH', 'DEFERRED_INVOICE_SHARED'),
        values(210n, 189n),
      ),
    ).toBeUndefined();
    expect(
      deferredRowCause(21040n, 0n, left(null, 'DEFERRED_INVOICE_MISMATCH'), values(210n, 189n)),
    ).toBeUndefined();
    expect(
      deferredRowCause(21040n, 1n, left(2100n, 'DEFERRED_INVOICE_MISMATCH'), values(210n, 189n)),
    ).toBeUndefined();
  });

  test('what a carried invoice still defers at a day’s end, by SAGA’s lines and settlements', () => {
    const invoice = (
      releases: { date: string | null; vat: string | null }[],
      paidOn: string | null = null,
    ) => ({
      direction: 'purchase' as const,
      taxPoint: '2025-12-10',
      paidOn,
      base: '1000.00',
      vat: '210.00',
      oneRate: true,
      releases,
    });
    // 100.00 of 210.00 released by the end: 110.00 left, and the base less 100 / 210 of it.
    expect(stillDeferred(invoice([{ date: '2026-01-15', vat: '100.00' }]), '2026-01-31')).toEqual({
      vat: 11000n,
      base: 52381n,
    });
    // A settlement after the end releases nothing yet.
    expect(stillDeferred(invoice([{ date: '2026-02-15', vat: '100.00' }]), '2026-01-31')).toEqual({
      vat: 21000n,
      base: 100000n,
    });
    // Paid by then with VAT left, a settlement without a date, or more released than its VAT:
    // the dump does not state it.
    expect(
      stillDeferred(invoice([{ date: '2026-01-15', vat: '100.00' }], '2026-01-20'), '2026-01-31'),
    ).toBeNull();
    expect(stillDeferred(invoice([{ date: null, vat: '100.00' }]), '2026-01-31')).toBeNull();
    expect(
      stillDeferred(invoice([{ date: '2026-01-15', vat: '300.00' }]), '2026-01-31'),
    ).toBeNull();
    // Paid in full by then: nothing left.
    expect(
      stillDeferred(invoice([{ date: '2026-01-15', vat: '210.00' }], '2026-01-15'), '2026-01-31'),
    ).toEqual({ vat: 0n, base: 0n });
    // The reviewer's probe: 1,000.00 at 21% and 1,000.00 at 11%, 210.00 of its 320.00 released.
    // The VAT left is stated; which rate's base the TVAINC releases is not, so the base is not.
    const mixed = (releases: { date: string | null; vat: string | null }[], paidOn?: string) => ({
      ...invoice(releases, paidOn ?? null),
      base: '2000.00',
      vat: '320.00',
      oneRate: false,
    });
    expect(stillDeferred(mixed([{ date: '2026-01-20', vat: '210.00' }]), '2026-01-31')).toEqual({
      vat: 11000n,
      base: null,
    });
    // Nothing released yet, or all of it: the base is the whole, or none.
    expect(stillDeferred(mixed([{ date: '2026-02-20', vat: '210.00' }]), '2026-01-31')).toEqual({
      vat: 32000n,
      base: 200000n,
    });
    expect(
      stillDeferred(mixed([{ date: '2026-01-20', vat: '320.00' }], '2026-01-20'), '2026-01-31'),
    ).toEqual({ vat: 0n, base: 0n });
    // Added up by direction, column and window: the base of the invoice of two rates, partly
    // released, is not stated, so neither is the column's total; its VAT is.
    const invoices = [
      invoice([{ date: '2026-01-15', vat: '100.00' }]),
      mixed([{ date: '2026-01-20', vat: '210.00' }]),
      { ...invoice([]), direction: 'sale' as const },
      { ...invoice([]), taxPoint: '2025-06-10' },
    ];
    const recent = (taxPoint: string | null) => taxPoint !== null && taxPoint >= '2025-08-01';
    const left = (column: 'vat' | 'base', within = recent) =>
      carriedLeft(invoices, 'purchase', '2026-01-31', column, within);
    expect(left('vat')).toBe(11000n + 11000n);
    expect(left('base')).toBeNull();
    expect(left('vat', () => true)).toBe(11000n + 11000n + 21000n);
    expect(carriedLeft(invoices.slice(0, 1), 'purchase', '2026-01-31', 'base', recent)).toBe(
      52381n,
    );
    expect(carriedLeft(invoices, 'sale', '2026-01-31', 'base', recent)).toBe(100000n);
  });

  test('a carried invoice’s base and VAT by SAGA’s lines with VAT, and whether they state one rate', () => {
    const sagaInvoice = (lines: { net: string; vat: string; rate: string | null }[]) =>
      ({
        direction: 'purchase',
        bookingDate: '2025-12-12',
        documentDate: '2025-12-10',
        lines,
        settlements: [{ date: '2026-01-20', tvainc: '105.00' }],
        settlementsAfterAsOf: [],
      }) as unknown as SagaInvoice;
    expect(
      carriedInvoice(
        sagaInvoice([
          { net: '1000.00', vat: '210.00', rate: '21' },
          { net: '50.00', vat: '0.00', rate: '0' },
        ]),
        '2026-02-28',
      ),
    ).toEqual({
      direction: 'purchase',
      taxPoint: '2025-12-10',
      paidOn: '2026-02-28',
      base: '1000.00',
      vat: '210.00',
      oneRate: true,
      releases: [{ date: '2026-01-20', vat: '105.00' }],
    });
    // Two rates, or a line with VAT whose rate SAGA does not state: not one rate.
    const rated = (rates: (string | null)[]) =>
      carriedInvoice(
        sagaInvoice(rates.map((rate) => ({ net: '100.00', vat: '11.00', rate }))),
        null,
      ).oneRate;
    expect(rated(['21', '21.00'])).toBe(true);
    expect(rated(['21', '11'])).toBe(false);
    expect(rated(['21', null])).toBe(false);
    expect(rated([null])).toBe(false);
  });

  test('row 30 as the filing’s software adds it: 308302 markers off 26x, and the class 2, 3 and 6 debits of purchases without a VAT code but 000000', () => {
    const item = (
      id: string,
      lines: Parameters<typeof transaction>[2],
      outcome: ReplayedTransaction['outcome'] = 'posted',
      chart: Record<string, string> = {},
    ): ReplayedTransaction => ({
      month: '2026-01',
      id,
      entryId: outcome === 'refused' ? null : id,
      outcome,
      subject: `migration:synthetic:${id}`,
      ...mapped(transaction(id, '2026-01-15', lines), chart),
    });
    const none = { type: '300', code: '000000', amount: '0' };
    const january = { from: '2026-01', to: '2026-01' };
    const books = [
      // An exempt purchase's marker (100.00), and a credit note's (-20.00).
      item('M1', [
        line('628', 'debit', '100.00', { tax: [marker('308302')] }),
        line('401', 'credit', '100.00'),
      ]),
      item('M2', [
        line('401', 'debit', '20.00'),
        line('628', 'credit', '20.00', { tax: [marker('308302')] }),
      ]),
      // A marker on 2678: not counted.
      item('M3', [
        line('2678', 'debit', '50.00', { tax: [marker('308302')] }),
        line('5121', 'credit', '50.00'),
      ]),
      // A purchase without a code, its lines on 6022, 3021 and 2131 (150.00 + 40.00 + 60.00) and
      // one marked 000000 (10.00); its 4426 line is no class 2, 3 or 6.
      item('U1', [
        line('6022', 'debit', '150.00'),
        line('3021', 'debit', '40.00'),
        line('2131', 'debit', '60.00'),
        line('6588', 'debit', '10.00', { tax: [none] }),
        line('4426', 'debit', '5.00'),
        line('404', 'credit', '265.00'),
      ]),
      // A 000000 line in a purchase coded 301104, and an uncoded expense paid by bank: neither.
      item('C1', [
        line('628', 'debit', '200.00', { tax: [vat('301104', '200.00', '42.00')] }),
        line('4426', 'debit', '42.00'),
        line('6022', 'debit', '30.00', { tax: [none] }),
        line('401', 'credit', '272.00'),
      ]),
      item('B1', [line('6022', 'debit', '70.00'), line('5121', 'credit', '70.00')]),
      // A refused note of 4426 against 462 without a code: no line counted.
      item('R1', [line('4426', 'debit', '10.00'), line('462', 'credit', '10.00')], 'refused'),
    ];
    expect(uncodedPurchaseRow(books, january)).toEqual({ bani: 34000n, refused: [] });
    // Another month's transactions do not count.
    expect(uncodedPurchaseRow(books, { from: '2026-02', to: '2026-02' })).toEqual({
      bani: 0n,
      refused: [],
    });
    // A refused purchase without a code: counted, its subject named.
    const refused = item(
      'R2',
      [line('6022', 'debit', '25.00'), line('408', 'credit', '25.00')],
      'refused',
    );
    expect(uncodedPurchaseRow([...books, refused], january)).toEqual({
      bani: 36500n,
      refused: ['migration:synthetic:R2'],
    });
    // Accounts by the mapping, not their spelling: 401 written 40101 is 401; a line whose account
    // the mapping does not give leaves the row unknown.
    const spelled = item(
      'S1',
      [line('6022', 'debit', '5.00'), line('40101', 'credit', '5.00')],
      'posted',
      { '40101': '401' },
    );
    expect(uncodedPurchaseRow([...books, spelled], january)?.bani).toBe(34500n);
    expect(
      uncodedPurchaseRow([...books, { ...spelled, accounts: { '6022': '6022' } }], january),
    ).toBeNull();
  });

  test('a rate row holding releases rounded in two parts: the other shares, imports included, and the releases, each rounded, only when one rounding misses and every share is known', () => {
    // Purchases' VAT 315.29 and a release's 105.47: rounded once 421, in two parts 315 + 105.
    const parts: RowParts = {
      other: 31529n,
      released: 10547n,
      releases: 1,
      alike: true,
      known: true,
      refused: { subjects: [], bani: 0n },
      knownButRefused: true,
      importRates: [],
    };
    expect(splitRounding(parts)).toBe(420n);
    expect(roundingSplitExplains(parts, 420n)).toBe(true);
    // The single rounding gives the filed value: nothing to explain by a split.
    expect(roundingSplitExplains(parts, 421n)).toBe(false);
    // 315.20 and 105.20: rounded once or in two parts, 420; the split explains nothing.
    const alike = { ...parts, other: 31520n, released: 10520n };
    expect(splitRounding(alike)).toBe(420n);
    expect(roundingSplitExplains(alike, 420n)).toBe(false);
    expect(roundingSplitExplains(parts, 419n)).toBe(false);
    // A share not known alike, or no release in the row: no split.
    expect(roundingSplitExplains({ ...parts, known: false }, 420n)).toBe(false);
    expect(splitRounding({ ...parts, known: false })).toBeNull();
    const native = { ...parts, other: 42076n, released: 0n, releases: 0 };
    expect(roundingSplitExplains(native, 420n)).toBe(false);
    expect(splitRounding(native)).toBe(421n);
    // What a refused tax line adds goes with the other shares: 315.29 - 20.00 rounds to 295.
    expect(splitRounding(parts, -2000n)).toBe(400n);
  });

  test('refused notes of 4426 against 462 with no VAT code: their 4426 VAT, a credit negative, by the account mapping', () => {
    const item = (
      id: string,
      lines: Parameters<typeof transaction>[2],
      outcome: ReplayedTransaction['outcome'] = 'refused',
      chart: Record<string, string> = {},
    ): ReplayedTransaction => ({
      month: '2026-02',
      id,
      entryId: outcome === 'refused' ? null : id,
      outcome,
      subject: `migration:synthetic:${id}`,
      ...mapped(transaction(id, '2026-02-15', lines), chart),
    });
    const february = { from: '2026-02', to: '2026-02' };
    const notes = [
      // A reversal (20.00) and a note (5.00), both refused.
      item('N1', [line('462', 'debit', '20.00'), line('4426', 'credit', '20.00')]),
      item('N2', [line('4426', 'debit', '5.00'), line('462', 'credit', '5.00')]),
      // One posted, one with a VAT code, one on another account: none counts.
      item('N3', [line('4426', 'debit', '7.00'), line('462', 'credit', '7.00')], 'posted'),
      item('N4', [
        line('4426', 'debit', '8.00', { tax: [marker('301204')] }),
        line('462', 'credit', '8.00'),
      ]),
      item('N5', [line('4426', 'debit', '9.00'), line('5121', 'credit', '9.00')]),
    ];
    expect(taxLineNotes(notes, february)).toBe(-1500n);
    expect(taxLineNotes(notes, { from: '2026-03', to: '2026-03' })).toBeNull();
    expect(taxLineNotes(notes.slice(2), february)).toBeNull();
    // 4426 written as an analytic, by the mapping; an account the mapping does not give leaves
    // the VAT unknown.
    const spelled = item(
      'N6',
      [line('442601', 'debit', '1.00'), line('462', 'credit', '1.00')],
      'refused',
      { '442601': '4426' },
    );
    expect(taxLineNotes([...notes, spelled], february)).toBe(-1400n);
    expect(
      taxLineNotes([...notes, { ...spelled, accounts: { '462': '462' } }], february),
    ).toBeNull();
    // The refusal as the replay records it: engine accounts and filed blocks.
    const refusal = (accounts: string[], taxes: { type: string; code: string }[] = []) => ({
      month: '2026-02',
      subject: 'N',
      reason: 'proposal:TAX_LINE_UNEXPLAINED',
      accounts,
      taxes,
    });
    expect(taxLineNote(refusal(['4426', '462']))).toBe(true);
    expect(taxLineNote(refusal(['4426.01', '462']))).toBe(true);
    expect(taxLineNote(refusal(['4426', '462'], [{ type: '300', code: '000000' }]))).toBe(true);
    expect(taxLineNote(refusal(['4426', '462'], [{ type: '300', code: '301204' }]))).toBe(false);
    expect(taxLineNote(refusal(['4426', '5121']))).toBe(false);
    expect(taxLineNote(refusal(['462']))).toBe(false);
  });

  test('markers without a base explain a base column only for exactly their known bases, over a row whose stated transactions agree', () => {
    const row = (engine: bigint, exact: boolean, differing: number) =>
      ({
        attribution: { exact: { engine: exact, filed: false } },
        totals: { engine, filed: 0n, differing },
      }) as unknown as Parameters<typeof markerBasesExplain>[0];
    // 1,000.00 the engine's, 400.00 and 1,050.00 the imports': filed 2,450.
    expect(markerBasesExplain(row(100000n, true, 0), ['400.00', '1050.00'], 2450n)).toBe(true);
    expect(markerBasesExplain(row(100000n, true, 0), ['400.00', '1050.00'], 2750n)).toBe(false);
    expect(markerBasesExplain(row(100000n, true, 0), ['400.00', null], 2450n)).toBe(false);
    expect(markerBasesExplain(row(100000n, true, 0), [], 1000n)).toBe(false);
    expect(markerBasesExplain(row(100000n, false, 0), ['400.00', '1050.00'], 2450n)).toBe(false);
    // A stated transaction differing besides: the bases do not explain the row alone.
    expect(markerBasesExplain(row(100000n, true, 1), ['400.00', '1050.00'], 2450n)).toBe(false);
    expect(markerBasesExplain(undefined, ['400.00'], 400n)).toBe(false);
  });

  test('a stopped D300’s deferred transactions: those still deferring by its last month, those releasing in its months', () => {
    const effects = [
      { effect: 'deferred', month: '2026-01' },
      { effect: 'deferred', month: '2026-03' },
      { effect: 'deducted', month: '2026-01' },
      { effect: 'deducted', month: '2026-02' },
    ] as const;
    expect(deferredEffects(effects, { from: '2026-02', to: '2026-02' })).toEqual({
      D300_DEFERRED: [effects[0]],
      D300_DEDUCTED: [effects[3]],
    });
  });
});

describe('a computed element following from the attributed rows', () => {
  // The engine's rows; the filed return holds a refused purchase more on row 24.
  const engine = { R9_1: 2000, R9_2: 420, R22_1: 1000, R22_2: 210 };
  const filedRows = { ...engine, R22_1: 1100, R22_2: 231, R26_1: 50 };
  const filedReturn = (rows: Record<string, number>) => {
    const calculation = calculated('2026-02', 'L', rows)!;
    const all: Record<string, string> = Object.fromEntries(
      Object.entries({ ...rows, ...calculation.amounts }).map(([key, value]) => [
        key,
        String(value),
      ]),
    );
    all.totalPlata_A = String(calculation.controlSum);
    return (element: string) => all[element];
  };
  const targets = ['R27_1', 'R27_2', 'R32_2', 'R33_2', 'totalPlata_A'];

  test('a total takes the class of the rows it needs', () => {
    const filed = filedReturn(filedRows);
    const causes = computedCauses(
      '2026-02',
      'L',
      engine,
      filed,
      [
        { element: 'R22_1', class: 'unsupported', reason: 'ROW:refused' },
        { element: 'R22_2', class: 'unsupported', reason: 'ROW:refused' },
        { element: 'R26_1', class: 'missing-evidence', reason: 'MARKER_WITHOUT_BASE' },
      ],
      targets,
    );
    // R27 follows from row 24; R32 and after from R28 too, which the rows here leave as the
    // engine has it; the control sum from rows of two classes, as the comparator's, each row's
    // cause listed.
    expect(Object.fromEntries(causes)).toEqual({
      R27_1: { class: 'unsupported', reason: 'ROW_TOTAL' },
      R27_2: { class: 'unsupported', reason: 'ROW_TOTAL' },
      totalPlata_A: {
        class: 'comparator',
        reason: 'CONTROL_SUM',
        inputs: [
          { element: 'R22_1', class: 'unsupported', reason: 'ROW:refused' },
          { element: 'R22_2', class: 'unsupported', reason: 'ROW:refused' },
          { element: 'R26_1', class: 'missing-evidence', reason: 'MARKER_WITHOUT_BASE' },
        ],
      },
    });
  });

  test('the control sum of rows of two classes follows them as the comparator’s, their causes listed; one over a row without a cause stays unattributed', () => {
    const filed = filedReturn({ ...filedRows, R23_2: 5 });
    const attributed = [
      { element: 'R22_1', class: 'unsupported', reason: 'ROW:refused' },
      { element: 'R22_2', class: 'unsupported', reason: 'ROW:refused' },
      { element: 'R26_1', class: 'missing-evidence', reason: 'MARKER_WITHOUT_BASE' },
    ] as const;
    // R23_2 differs without a cause: nothing follows that it enters.
    expect([...computedCauses('2026-02', 'L', engine, filed, attributed, targets).keys()]).toEqual([
      'R27_1',
    ]);
    // With R23_2 attributed too, R27_2 follows the rows of one class, and the control sum the
    // rows of two, as the comparator's.
    const causes = computedCauses(
      '2026-02',
      'L',
      engine,
      filed,
      [...attributed, { element: 'R23_2', class: 'unsupported', reason: 'ROW:refused' }],
      targets,
    );
    expect(causes.get('R27_2')).toEqual({ class: 'unsupported', reason: 'ROW_TOTAL' });
    expect(causes.get('totalPlata_A')).toEqual({
      class: 'comparator',
      reason: 'CONTROL_SUM',
      inputs: [
        { element: 'R22_1', class: 'unsupported', reason: 'ROW:refused' },
        { element: 'R22_2', class: 'unsupported', reason: 'ROW:refused' },
        { element: 'R23_2', class: 'unsupported', reason: 'ROW:refused' },
        { element: 'R26_1', class: 'missing-evidence', reason: 'MARKER_WITHOUT_BASE' },
      ],
    });
    // Row 24 alone attributed, of one class: R27's VAT still needs R23_2, which has no cause.
    expect([
      ...computedCauses(
        '2026-02',
        'L',
        engine,
        filed,
        [
          { element: 'R22_1', class: 'unsupported', reason: 'ROW:refused' },
          { element: 'R22_2', class: 'unsupported', reason: 'ROW:refused' },
        ],
        targets,
      ).keys(),
    ]).toEqual(['R27_1']);
    // R26_1 alone, as SAGA files it: the control sum follows from it.
    const exempt = filedReturn({ ...engine, R26_1: 50 });
    expect(
      Object.fromEntries(
        computedCauses(
          '2026-02',
          'L',
          engine,
          exempt,
          [{ element: 'R26_1', class: 'missing-evidence', reason: 'MARKER_WITHOUT_BASE' }],
          ['totalPlata_A'],
        ),
      ),
    ).toEqual({ totalPlata_A: { class: 'missing-evidence', reason: 'CONTROL_SUM' } });
    // One source inconsistency and one accountant's choice: the control sum follows both, as the
    // comparator's.
    const two = filedReturn({ ...engine, R26_1: 50, R22_2: (engine.R22_2 ?? 0) - 1 });
    expect(
      Object.fromEntries(
        computedCauses(
          '2026-02',
          'L',
          engine,
          two,
          [
            { element: 'R22_2', class: 'accountant-choice', reason: 'ROUNDING_SPLIT:CASH_VAT' },
            { element: 'R26_1', class: 'source-inconsistency', reason: 'UNCODED_PURCHASE_ROW_30' },
          ],
          ['totalPlata_A'],
        ),
      ),
    ).toEqual({
      totalPlata_A: {
        class: 'comparator',
        reason: 'CONTROL_SUM',
        inputs: [
          { element: 'R22_2', class: 'accountant-choice', reason: 'ROUNDING_SPLIT:CASH_VAT' },
          { element: 'R26_1', class: 'source-inconsistency', reason: 'UNCODED_PURCHASE_ROW_30' },
        ],
      },
    });
  });

  test('inputs that differ without a cause stop every element they enter, even when they cancel inside it', () => {
    const base = { R9_1: 2000, R9_2: 420, R22_1: 1000, R22_2: 210, R23_1: 100, R23_2: 11 };
    // R22_1 five above and R23_1 five below, neither with a cause; R26_1 and R22_2 attributed.
    const filed = filedReturn({ ...base, R26_1: 50, R22_1: 1005, R23_1: 95, R22_2: 209 });
    const attributed = [
      { element: 'R22_2', class: 'accountant-choice', reason: 'ROUNDING_SPLIT:CASH_VAT' },
      { element: 'R26_1', class: 'source-inconsistency', reason: 'UNCODED_PURCHASE_ROW_30' },
    ] as const;
    const causes = computedCauses('2026-02', 'L', base, filed, attributed, [
      'R27_1',
      'R27_2',
      'R32_2',
      'R33_2',
      'totalPlata_A',
    ]);
    // The bases enter R27_1 and the control sum, not the VAT total: R27_2 alone follows.
    expect(Object.fromEntries(causes)).toEqual({
      R27_2: { class: 'accountant-choice', reason: 'ROW_TOTAL' },
    });
    // Rows 5 and 7 split by the filing, which no cause explains, beside an attributed row 29.
    const own = { R7_1: 100, R7_2: 21, R7_1_1: 100, R7_1_2: 21, R22_1: 1000, R22_2: 210 };
    const split = filedReturn({
      ...own,
      R5_1: 7,
      R5_2: 1,
      R5_1_1: 7,
      R5_1_2: 1,
      R7_1: 93,
      R7_2: 20,
      R7_1_1: 93,
      R7_1_2: 20,
      R26_1: 50,
    });
    expect(
      Object.fromEntries(
        computedCauses(
          '2026-02',
          'L',
          own,
          split,
          [{ element: 'R26_1', class: 'source-inconsistency', reason: 'UNCODED_PURCHASE_ROW_30' }],
          ['R17_1', 'R18_1', 'R20_1', 'R27_1', 'R27_2', 'totalPlata_A'],
        ),
      ),
    ).toEqual({});
  });

  test('a total over causes of several classes lists only the rows it needs', () => {
    // R22_1, attributed, enters the bases' total, not R27_2.
    const filed = filedReturn({ ...engine, R22_1: 1100, R22_2: 209, R23_2: 12 });
    expect(
      computedCauses(
        '2026-02',
        'L',
        engine,
        filed,
        [
          { element: 'R22_1', class: 'missing-evidence', reason: 'MARKER_WITHOUT_BASE' },
          { element: 'R22_2', class: 'accountant-choice', reason: 'ROUNDING_SPLIT:CASH_VAT' },
          { element: 'R23_2', class: 'source-inconsistency', reason: 'ROW:fx' },
        ],
        ['R27_2'],
      ).get('R27_2'),
    ).toEqual({
      class: 'comparator',
      reason: 'ROW_TOTAL',
      inputs: [
        { element: 'R22_2', class: 'accountant-choice', reason: 'ROUNDING_SPLIT:CASH_VAT' },
        { element: 'R23_2', class: 'source-inconsistency', reason: 'ROW:fx' },
      ],
    });
  });
});

describe('a rate row rebuilt with the refused transactions the filing counts', () => {
  const parts = (other: bigint, released = 0n, extra: Partial<RowParts> = {}): RowParts => ({
    other,
    released,
    releases: released ? 1 : 0,
    alike: true,
    known: true,
    refused: { subjects: [], bani: 0n },
    knownButRefused: true,
    importRates: [],
    ...extra,
  });
  const rebuild = (input: Partial<Parameters<typeof rebuiltRow>[0]>) =>
    rebuiltRow({
      parts: parts(30450n),
      column: 2,
      rate: 21n,
      notes: null,
      markerBases: [],
      filed: 0n,
      split: true,
      ...input,
    });

  test('the rate of a deduction row is the rate of the input codes the engine adds to it', () => {
    expect(rowRate('R22_1')).toBe(21n);
    expect(rowRate('R22_2')).toBe(21n);
    expect(rowRate('R23_2')).toBe(11n);
    expect(rowRate('R27_2')).toBeNull();
    expect(rowRate('R5_2')).toBeNull();
  });

  test('a row rounded once and in two parts', () => {
    expect(roundings(parts(31529n, 10547n))).toEqual({ single: 421n, split: 420n });
    expect(roundings(parts(31529n))).toEqual({ single: 315n, split: null });
    expect(roundings(parts(31529n, 10547n), -2000n)).toEqual({ single: 401n, split: 400n });
  });

  test('notes and refused shares explain the row only when they are needed for its filed value', () => {
    // A reversal of 20.00: 304.50 - 20.00 = 284.50, filed 285.
    expect(rebuild({ notes: -2000n, filed: 285n })).toBe('single');
    // Notes netting to nothing beside a value the row gives without them: not needed.
    expect(rebuild({ notes: 0n, filed: 305n })).toBeNull();
    // With releases, rounded in two parts: 368.09 - 20.00 and 315.47, 348 + 315 = 663, rounded
    // once 664; without the notes 684 or 683.
    const released = parts(36809n, 31547n);
    expect(rebuild({ parts: released, notes: -2000n, filed: 663n })).toBe('split');
    expect(rebuild({ parts: released, notes: -2000n, filed: 663n, split: false })).toBeNull();
    expect(rebuild({ parts: released, notes: -2000n, filed: 664n })).toBe('single');
    // Notes of 0.40 move the row only in its two-part rounding, which gives the filed value
    // without them as well: not needed.
    expect(rebuild({ parts: released, notes: 40n, filed: 683n })).toBeNull();
    // The base column: the notes' VAT at the row's rate, -95.24, with the markers' bases.
    expect(
      rebuild({ column: 1, parts: parts(100000n), notes: -2000n, filed: 905n, rate: 21n }),
    ).toBe('single');
    expect(
      rebuild({
        column: 1,
        parts: parts(100000n),
        notes: -2000n,
        markerBases: ['1450.00'],
        filed: 2355n,
      }),
    ).toBe('single');
    // The markers alone give it: the notes are not needed.
    expect(
      rebuild({
        column: 1,
        parts: parts(100000n),
        notes: 0n,
        markerBases: ['1450.00'],
        filed: 2450n,
      }),
    ).toBeNull();
    // A marker whose base is unknown is not a base of 0.
    expect(
      rebuild({
        column: 1,
        parts: parts(100000n),
        notes: -2000n,
        markerBases: [null],
        filed: 905n,
      }),
    ).toBeNull();
    // No rate for the base column: no rebuild.
    expect(
      rebuild({ column: 1, parts: parts(100000n), notes: -2000n, filed: 905n, rate: null }),
    ).toBeNull();
    // A refused transaction's stated share of 42.00 in the row's other shares: without it the
    // row is 304.50 - 42.00 = 262.50, 263; with it 305.
    const refused = parts(30450n, 0n, {
      refused: { subjects: ['migration:synthetic:F-126'], bani: 4200n },
    });
    expect(rebuild({ parts: refused, filed: 305n })).toBe('single');
    expect(rebuild({ parts: refused, filed: 306n })).toBeNull();
    expect(rebuild({ parts: refused, filed: 263n })).toBeNull();
    // Another transaction's share not known alike: no rebuild.
    expect(rebuild({ parts: { ...refused, knownButRefused: false }, filed: 305n })).toBeNull();
    // Nothing refused on the row: nothing to rebuild with.
    expect(rebuild({ filed: 305n })).toBeNull();
  });
});

describe('how two texts differ, without their values', () => {
  test('in spaces inside, letter case, diacritics, punctuation or otherwise', () => {
    expect(textShape('RO49 AAAA 1B31', 'RO49  AAAA 1B31')).toBe('INNER_SPACE');
    expect(textShape('Banca Sintetică', 'BANCA SINTETICĂ')).toBe('CASE');
    expect(textShape('Galați', 'Galati')).toBe('DIACRITICS');
    expect(textShape('RO49-AAAA', 'RO49AAAA')).toBe('PUNCTUATION');
    expect(textShape('RO49AAAA', 'RO50AAAA')).toBe('OTHER');
  });
});

describe('a header field the engine takes from the filed return', () => {
  test('D300 and D394 name their own fields, on the root element only', () => {
    expect(headerSourceOf('D300', 'declaratie300/@functie_declar')).toBe('FILED_RETURN');
    expect(headerSourceOf('D300', 'declaratie300/@adresa')).toBe('D406_HEADER');
    expect(headerSourceOf('D300', 'declaratie300/rand/@banca')).toBeUndefined();
    expect(headerSourceOf('D394', 'declaratie394/@functie_reprez')).toBe('FILED_RETURN');
    expect(headerSourceOf('D394', 'declaratie394/@den_intocmit')).toBe('FILED_RETURN');
    // A partner's field in a repeated element is no header field.
    expect(headerSourceOf('D394', 'declaratie394/op1[cuiP=1]/@denP')).toBeUndefined();
    expect(headerSourceOf('D394', 'declaratie394/@totalPlata_A')).toBeUndefined();
    expect(headerSourceOf('S1005', 'S1005/@caen')).toBeUndefined();
  });
});
