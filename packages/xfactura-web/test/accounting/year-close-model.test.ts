import { describe, expect, test } from 'bun:test';
import type { ActionView } from 'xfactura-api/contracts';
import { inventoryListInput, inventoryDifferences } from 'xfactura-core/ro/yearend';
import { deferralRelease } from 'xfactura-core/ro/treatments/deferrals';
import { revaluation } from 'xfactura-core/ro/treatments/revaluation';
import { legalReserve, resultClosing, resultTransfer } from 'xfactura-core/ro/treatments/year-end';
import type { WorkItem } from '../../components/accounting/work-model';
import {
  beyondReview,
  cashShortage,
  citesDocument,
  followingYear,
  inventoryChoices,
  inventoryBody,
  inventoryRows,
  isOutdated,
  isProposalOf,
  isRefused,
  offersReserve,
  waitingAction,
  yearAction,
  yearSteps,
  type InventoryBody,
  type ReviewItem,
  type YearStep,
} from '../../components/accounting/year-close-model';

const id = '11111111-1111-4111-8111-111111111111';
type Next = YearStep['next'][number];
const next = (operation: string, inputHint: Record<string, unknown> = {}, allowed = true) =>
  ({ operation, inputHint, allowed }) as unknown as Next;
const item = (key: string, severity: ReviewItem['severity'] = 'block'): ReviewItem => ({
  id: key,
  check: key.split('|')[0]!,
  severity,
  message: key,
  details: {},
});
const step = (key: string, steps: Next[], severity?: ReviewItem['severity']): YearStep => ({
  ...item(key, severity),
  next: steps,
});

describe('the steps of a year', () => {
  test('are the review’s items in its order, with the worklist’s steps for the same year', () => {
    const work = [
      { subject: { kind: 'yearend', id: '2024|inventory.lists|1' }, next: [next('wrong.year')] },
      { subject: { kind: 'yearend', id: '2025|result|close' }, next: [next('a.close')] },
      { subject: { kind: 'yearend', id: '2025|inventory.lists|1' }, next: [next('a.list')] },
    ] as unknown as WorkItem[];
    const steps = yearSteps(
      [item('inventory.lists|1'), item('pit.facts|x', 'warn'), item('result|close')],
      work,
      '2025-12-31',
    );
    expect(steps.map((one) => [one.id, one.next.map(({ operation }) => operation)])).toEqual([
      ['inventory.lists|1', ['a.list']],
      ['pit.facts|x', []],
      ['result|close', ['a.close']],
    ]);
  });

  test('a step is done here, on its own screen, or said to have no form', () => {
    const action = (steps: Next[]) => {
      const one = step('x', steps);
      return yearAction(one, [one]);
    };
    expect(
      action([
        next('inventory.compare', { date: '2025-12-31' }),
        next('documents.record', { kind: 'inventory.list' }),
      ]),
    ).toEqual({ kind: 'inventory' });
    const input = { date: '2025-12-31', documentIds: [id] };
    expect(
      action([next('proposals.propose', { treatment: 'inventory.differences', input })]),
    ).toEqual({ kind: 'proposal', treatment: 'inventory.differences', input });
    // Provisions need answers of their own: the label says which step it is.
    expect(
      action([next('proposals.propose', { treatment: 'provisions.record', input: {} })]),
    ).toMatchObject({ kind: 'missing' });
    // A step this person may not take is not offered.
    expect(action([next('documents.record', { kind: 'inventory.list' }, false)])).toBeNull();
    expect(action([])).toBeNull();
  });

  test('the result is closed after everything else that blocks', () => {
    const close = step('result|close', [
      next('proposals.propose', {
        treatment: 'year.closeResult',
        input: { yearEnd: '2025-12-31' },
      }),
    ]);
    expect(yearAction(close, [step('inventory.lists|1', []), close])).toEqual({ kind: 'waits' });
    expect(yearAction(close, [step('cutoff|accruals', [], 'warn'), close])).toMatchObject({
      kind: 'proposal',
    });
  });
});

describe('a finding about what is already booked', () => {
  const entries = [
    { entryId: 'reserve', number: 9, date: '2025-12-31' },
    { entryId: 'result', number: 8, date: '2025-12-31' },
  ];
  const reversed = (allowed: boolean): YearStep => ({
    ...step('result|close', [
      next(
        'proposals.propose',
        { treatment: 'ledger.reverse', input: { entryId: 'reserve' } },
        allowed,
      ),
      next(
        'proposals.propose',
        { treatment: 'year.closeResult', input: { yearEnd: '2025-12-31' } },
        allowed,
      ),
    ]),
    details: { reverse: entries },
  });

  test('names every entry to reverse, in order, before anything is made again', () => {
    expect(yearAction(reversed(true), [reversed(true)])).toEqual({ kind: 'reversal', entries });
    expect(yearAction(reversed(false), [reversed(false)])).toBeNull();
  });

  test('sends the round the engine gives', () => {
    const input = { date: '2025-12-31', round: 2 };
    const again = step('cutoff|fx', [
      next('proposals.propose', { treatment: 'fx.revalue', input }),
    ]);
    expect(yearAction(again, [again])).toEqual({
      kind: 'proposal',
      treatment: 'fx.revalue',
      input,
    });
    expect(isProposalOf('fx.revalue:2025-12-31:2', 'fx.revalue', input)).toBe(true);
  });

  test('a missing asset out of the books has no booking here, only who answers for it', () => {
    const input = { date: '2025-12-31', documentIds: [id] };
    const steps = [next('proposals.propose', { treatment: 'inventory.differences', input })];
    const gone = step('inventory.differences|imputation', steps, 'warn');
    expect(yearAction(gone, [gone])).toEqual({ kind: 'missing', label: 'Imputarea lipsei' });
  });

  test('who bears missing cash is asked, not who receives a surplus', () => {
    const cash = (book: string, found: string): YearStep => ({
      ...step('inventory.differences|unbooked', []),
      details: { differences: [{ kind: 'cash', book, found }] },
    });
    expect(cashShortage(cash('900.00', '850.00'))).toBe(true);
    expect(cashShortage(cash('1000.00', '99.00'))).toBe(true);
    expect(cashShortage(cash('99.00', '1000.00'))).toBe(false);
    expect(cashShortage(step('result|close', []))).toBe(false);
  });
});

test('one entry books every difference: the same is asked from whichever finding it starts', () => {
  const cash: YearStep = {
    ...step('inventory.differences|unbooked', []),
    details: { differences: [{ kind: 'cash', book: '900.00', found: '850.00' }] },
  };
  const asset = { assetId: id, number: 'MF-9', account: '214', value: '500.00' };
  const surplus: YearStep = {
    ...step('inventory.differences|surplus', [], 'warn'),
    details: { assets: [asset] },
  };
  expect(inventoryChoices([cash, surplus])).toEqual({
    shortage: true,
    surplus: [asset],
    only: false,
  });
  expect(inventoryChoices([surplus])).toEqual({ shortage: false, surplus: [asset], only: true });
  expect(inventoryChoices([cash])).toEqual({ shortage: true, surplus: [], only: false });
});

test('the legal reserve is offered between the closing of the result and its transfer', () => {
  const entry = { entryId: id, number: 1, date: '2025-12-31' };
  const none = { result: null, legalReserve: null, transfer: null };
  const closed = { ...none, result: entry };
  expect(offersReserve({ closing: none, items: [] })).toBe(false);
  expect(offersReserve({ closing: closed, items: [] })).toBe(true);
  expect(offersReserve({ closing: closed, items: [item('result|close')] })).toBe(false);
  expect(offersReserve({ closing: { ...closed, legalReserve: entry }, items: [] })).toBe(false);
  expect(offersReserve({ closing: { ...closed, transfer: entry }, items: [] })).toBe(false);
});

test('a proposal is recognized by the subject its treatment gives it', () => {
  const evidenceId = id;
  const yearEnd = '2025-12-31';
  const cases = [
    [resultClosing, { yearEnd }],
    [legalReserve, { yearEnd }, { amount: '10.00' }],
    [resultTransfer, { yearEnd }],
    [inventoryDifferences, { date: yearEnd, documentIds: [id] }],
    [revaluation, { date: yearEnd }],
    [deferralRelease, { month: '2025-12' }],
  ] as const;
  for (const [treatment, hint, added] of cases) {
    // What the form sends is the treatment's whole input.
    const input = treatment.input.parse({
      ...hint,
      ...added,
      ...(citesDocument(treatment.id) ? { evidenceId } : {}),
    });
    const subject = treatment.subject(input as never);
    expect(isProposalOf(subject, treatment.id, hint)).toBe(true);
    expect(isProposalOf(subject.replace('2025', '2024'), treatment.id, hint)).toBe(false);
  }
  expect(isProposalOf('provision:x', 'provisions.record', {})).toBe(false);
});

describe('the reviewed close', () => {
  const request = (
    key: string,
    status: string,
    findings: { code: string; severity: string }[] = [],
    year = 'y1',
  ) =>
    ({
      id: key,
      status,
      input: { financialYearId: year },
      preview: { findings },
    }) as unknown as ActionView;
  const about = { financialYearId: 'y1' };

  test('waits as the last one asked for this year, unless it is over or refused', () => {
    const block = [{ code: 'MONTHS_OPEN', severity: 'block' }];
    expect(waitingAction([request('a', 'requested'), request('b', 'approved')], about)?.id).toBe(
      'b',
    );
    expect(waitingAction([request('a', 'requested', [], 'y2')], about)).toBeNull();
    expect(waitingAction([request('a', 'requested', block)], about)).toBeNull();
    expect(waitingAction([request('a', 'requested'), request('b', 'executed')], about)).toBeNull();
  });

  test('is not approved once it was refused as outdated, or the year has what blocks it', () => {
    const asked = request('a', 'requested');
    const now = { stale: '', monthsOpen: false, steps: [item('inventory.partners|x', 'warn')] };
    expect(isOutdated(asked, now)).toBe(false);
    expect(isOutdated(asked, { ...now, stale: 'a' })).toBe(true);
    expect(isOutdated(asked, { ...now, stale: 'b' })).toBe(false);
    expect(isOutdated(asked, { ...now, monthsOpen: true })).toBe(true);
    expect(isOutdated(asked, { ...now, steps: [item('result|close')] })).toBe(true);
  });

  test('says beyond the review only what the review does not', () => {
    const refused = request('a', 'requested', [
      { code: 'YEAR_END_INVENTORY', severity: 'block' },
      { code: 'MONTHS_OPEN', severity: 'block' },
    ]);
    expect(isRefused(refused)).toBe(true);
    expect(beyondReview(refused).map(({ code }) => code)).toEqual(['MONTHS_OPEN']);
    expect(isRefused(request('a', 'requested', [{ code: 'X', severity: 'warn' }]))).toBe(false);
  });
});

test('the next year starts the day after and lasts twelve months', () => {
  expect<object>(followingYear({ to: '2025-12-31' })).toEqual({
    kind: 'financial',
    label: '2026',
    from: '2026-01-01',
    to: '2026-12-31',
  });
  expect(followingYear({ to: '2026-06-30' })).toMatchObject({
    label: '2026-2027',
    from: '2026-07-01',
    to: '2027-06-30',
  });
  expect(followingYear({ to: '2027-02-28' })).toMatchObject({ to: '2028-02-29' });
});

describe('the inventory list', () => {
  const gaps = [
    { code: 'INVENTORY_UNLISTED', message: '', asset: { number: 'MF-1', name: 'Laptop' } },
    {
      code: 'INVENTORY_CASH_UNCOUNTED',
      message: '',
      account: { account: '5311', currency: 'RON' },
    },
    {
      code: 'INVENTORY_BANK_UNCONFIRMED',
      message: '',
      account: { account: '5121', currency: 'RON' },
    },
    { code: 'INVENTORY_STOCK_UNLISTED', message: '' },
  ];
  const commission = { decision: '1', decisionDate: '2025-12-20', members: ['Popescu Ion'] };
  const company = { name: 'Popescu Ion PFA', cui: '12345674' };

  test('opens a row for each thing the books hold, with nothing decided in advance', () => {
    expect(inventoryRows(gaps, null)).toEqual({
      assets: [{ number: 'MF-1', name: 'Laptop', found: null, value: null }],
      cash: [{ account: '5311', currency: 'RON', amount: null }],
      bank: [{ account: '5121', currency: 'RON', amount: null }],
    });
  });

  test('is written in the engine’s form', () => {
    const rows = inventoryRows(gaps, null);
    rows.assets[0] = { ...rows.assets[0]!, found: false, value: '10.00' };
    rows.cash[0]!.amount = '0.00';
    rows.bank[0]!.amount = '60000.00';
    const list = inventoryListInput.parse(
      inventoryBody(rows, commission, company, '2025-12-31', null),
    );
    expect(list.assets).toEqual([
      // A thing not found has no value.
      { number: 'MF-1', name: 'Laptop', found: false, value: null, note: null },
    ]);
    expect(list.cash).toEqual([{ account: '5311', currency: 'RON', counted: '0.00' }]);
    expect(list.bank).toEqual([
      { account: '5121', currency: 'RON', iban: null, balance: '60000.00' },
    ]);
    // What the form does not cover is not said to be covered.
    expect(list.partners).toBeNull();
    expect(list.stock).toBeNull();
  });

  test('a year with nothing to count still has a list', () => {
    const list = inventoryListInput.parse(
      inventoryBody(inventoryRows([], null), commission, company, '2025-12-31', null),
    );
    expect(list.assets).toEqual([]);
    expect(list.cash).toBeNull();
  });

  test('a correction keeps what the form does not show', () => {
    const kept = inventoryListInput.parse({
      title: 'Lista 7',
      company: { name: company.name, taxId: company.cui },
      date: '2025-12-31',
      commission,
      bank: [{ account: '5121', currency: 'RON', iban: 'RO49AAAA1B31007593840000', balance: '1' }],
      partners: [],
    }) as unknown as InventoryBody;
    const rows = inventoryRows([], kept);
    rows.bank[0]!.amount = '2.00';
    const list = inventoryListInput.parse(
      inventoryBody(rows, commission, company, '2025-12-31', kept),
    );
    expect(list.title).toBe('Lista 7');
    expect(list.bank).toEqual([
      { account: '5121', currency: 'RON', iban: 'RO49AAAA1B31007593840000', balance: '2.00' },
    ]);
    expect(list.partners).toEqual([]);
    expect(list.assets).toBeNull();
  });
});
