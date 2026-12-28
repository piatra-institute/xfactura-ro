/// <reference types="bun" />
import { describe, expect, test } from 'bun:test';
import type { ProposalRead } from '../../components/accounting/effect-view';
import {
  blockingIssues,
  hasVatLeft,
  isBooked,
  laterRound,
  madeNotice,
  refusalQuestions,
  settlementDay,
  settlementState,
  taxAuthorityOf,
  type BookedEntry,
} from '../../components/accounting/posting-model';
import {
  hasCollector,
  startingScreen,
  stepFilters,
  stepSection,
} from '../../components/accounting/work-model';

const settlement = (
  round: number,
  status: ProposalRead['status'],
  entryId: string | null = null,
  input: Record<string, unknown> | undefined = { period: '2026-10', round, offsetCarried: true },
) =>
  ({
    id: `p${round}${status}${entryId ?? ''}`,
    subject: `vat.settle:2026-10:${round}`,
    status,
    entry: entryId ? { id: entryId } : null,
    input,
  }) as unknown as ProposalRead;
const entry = (id: string, reversed = false): BookedEntry => ({
  id,
  number: 1,
  date: '2026-10-31',
  reverses: null,
  reversedBy: reversed ? [{ entryId: `${id}-storno`, number: 2, date: '2026-11-02' }] : [],
});

describe('where a VAT period stands', () => {
  test('nothing proposed: the first round', () => {
    expect(settlementState([], [])).toEqual({ open: [], standing: [], round: 1 });
  });

  test('a withdrawn proposal waits for nobody; any other unposted one does', () => {
    const state = settlementState(
      [settlement(1, 'withdrawn'), settlement(1, 'blocked'), settlement(1, 'stale')],
      [],
    );
    expect(state.open.map(({ status }) => status)).toEqual(['blocked', 'stale']);
    expect(state.round).toBe(1);
  });

  test('a posted settlement stands until it is reversed, and the next round follows the last', () => {
    const posted = [settlement(2, 'posted', 'b'), settlement(1, 'posted', 'a')];
    const both = settlementState(posted, [entry('a'), entry('b')]);
    expect(both.standing.map((item) => item.entry.id)).toEqual(['a', 'b']);
    expect(both.round).toBe(3);
    expect(settlementState(posted, [entry('a'), entry('b', true)]).round).toBe(2);
    expect(settlementState(posted, [entry('a', true), entry('b', true)])).toEqual({
      open: [],
      standing: [],
      round: 1,
    });
  });

  test('the next round repeats the last settlement’s input, without its offset', () => {
    const state = settlementState([settlement(1, 'posted', 'a')], [entry('a')]);
    expect(laterRound(state)).toEqual({ period: '2026-10', round: 2, offsetCarried: false });
    expect(laterRound(settlementState([], []))).toBeNull();
    const hidden = { ...settlement(1, 'posted', 'a'), input: undefined } as ProposalRead;
    expect(laterRound(settlementState([hidden], [entry('a')]))).toBeNull();
  });

  test('NOTHING_TO_SETTLE among other issues says that no VAT is left', () => {
    const issue = (code: string) => ({ code, severity: 'block' as const, message: code });
    expect(hasVatLeft({ issues: [], blocking: false })).toBe(true);
    expect(hasVatLeft({ issues: [issue('SETTLEMENT_DATE')], blocking: true })).toBe(true);
    expect(
      hasVatLeft({ issues: [issue('EVIDENCE'), issue('NOTHING_TO_SETTLE')], blocking: true }),
    ).toBe(false);
  });

  test('the day offered is the period’s last, or today while it runs', () => {
    expect(settlementDay('2026-10-31', '2026-11-17')).toBe('2026-10-31');
    expect(settlementDay('2026-11-30', '2026-11-17')).toBe('2026-11-17');
  });
});

describe('the tax authority offered', () => {
  const of = (...names: string[]) => taxAuthorityOf(names.map((name) => ({ id: name, name })));
  test('ANAF by its name, however it is written', () => {
    for (const name of [
      'ANAF',
      'A.N.A.F.',
      'Agenția Națională de Administrare Fiscală',
      'Administrația Fiscală Galați',
    ])
      expect(of('Primăria Exemplu', name)).toBe(name);
  });
  test('a public institution that is not ANAF, or two that are, leave the choice to a person', () => {
    expect(of('Primăria Exemplu')).toBeNull();
    expect(of('ANAF', 'Administrația Fiscală Galați')).toBeNull();
    expect(of()).toBeNull();
  });
});

describe('a refused request', () => {
  const block = (code: string, message: string, details?: unknown) => ({
    code,
    severity: 'block' as const,
    message,
    details,
  });
  test('says its blocking issues, each message once', () => {
    const issues = [
      block('A', 'Luna este închisă.'),
      block('B', 'Luna este închisă.'),
      { code: 'C', severity: 'ack' as const, message: 'De confirmat.' },
    ];
    expect(blockingIssues({ issues, blocking: true }).map(({ code }) => code)).toEqual(['A']);
    expect(blockingIssues({ issues: issues.slice(2), blocking: false })).toEqual([]);
  });
  test('asks each question it names once, and none for an issue without one', () => {
    const question = {
      kind: 'obligation.filed',
      subject: { kind: 'obligation', id: 'D300|2025-12' },
      params: { kind: 'D300', period: '2025-12' },
    };
    const asked = refusalQuestions([
      block('VAT_RETURN_UNSTATED', 'x', { question }),
      block('VAT_RETURN_UNSTATED', 'y', { question }),
      block('PERIOD_CLOSED', 'z'),
    ]);
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({ kind: 'obligation.filed', subject: question.subject });
  });
});

describe('a proposal the books already hold', () => {
  const preview = (held: { id: string; status: string } | null) => ({
    held,
    issues: [],
    blocking: false,
  });
  test('only one posted before the request says the entry is booked', () => {
    expect(isBooked(preview({ id: 'p1', status: 'posted' }))).toBe(true);
    expect(isBooked(preview({ id: 'p1', status: 'proposed' }))).toBe(false);
    expect(isBooked(preview(null))).toBe(false);
  });
  test('one a policy posts as it is made is told as booked, not as refused', () => {
    expect(madeNotice('posted')).toContain('contabilizată automat');
    expect(madeNotice('proposed')).toContain('pregătită pentru verificare');
  });
});

describe('where a person starts a treatment', () => {
  const step = (treatment: string, input: Record<string, unknown>) => ({
    operation: 'proposals.propose',
    by: 'agent' as const,
    allowed: true,
    complete: false,
    inputHint: { treatment, input },
  });
  test('a period’s VAT on its D300’s card, a reversal on the entry’s sheet', () => {
    const settle = step('vat.settle', { period: '2026-Q3', round: 1 });
    expect([hasCollector(settle), stepSection(settle), stepFilters(settle)]).toEqual([
      true,
      'deadlines',
      { return: 'D300|2026-Q3' },
    ]);
    const reverse = step('ledger.reverse', { entryId: 'e1' });
    expect([hasCollector(reverse), stepSection(reverse), stepFilters(reverse)]).toEqual([
      true,
      'registers',
      { registerEntry: 'e1' },
    ]);
    // On the day the engine asks for.
    expect(stepFilters(step('ledger.reverse', { entryId: 'e1', date: '2026-12-31' }))).toEqual({
      registerEntry: 'e1',
      registerEntryDate: '2026-12-31',
      reversalOf: 'e1',
    });
  });
  test('a month’s payroll, computed or booked, in Salarii', () => {
    const month = { register: 'salarii', registerMonth: '2026-10' };
    const book = step('payroll.recognize', { month: '2026-10' });
    expect([hasCollector(book), stepSection(book), stepFilters(book)]).toEqual([
      true,
      'registers',
      month,
    ]);
    const compute = { ...book, operation: 'payroll.runs.prepare', inputHint: { month: '2026-10' } };
    expect([hasCollector(compute), stepSection(compute), stepFilters(compute)]).toEqual([
      true,
      'registers',
      month,
    ]);
    expect(stepFilters({ ...compute, inputHint: {} })).toEqual({ register: 'salarii' });
    expect(startingScreen('payroll.recognize', {})).toBeNull();
  });
  test('without the period or the entry, or for another treatment, there is no such screen', () => {
    expect(startingScreen('vat.settle', {})).toBeNull();
    expect(startingScreen('ledger.reverse', undefined)).toBeNull();
    expect(startingScreen('ledger.general', { period: '2026-10' })).toBeNull();
  });
});
