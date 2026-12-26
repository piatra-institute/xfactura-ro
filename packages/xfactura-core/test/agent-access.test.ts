import { describe, expect, test } from 'bun:test';
import {
  agentAccess,
  endOfDay,
  latestExpiryDay,
  presetScopes,
  type GrantableOperation,
} from '../src/kernel';
import { addDays, bucharestDate, parseLocalDate } from '../src/time';

const operation = (
  id: string,
  toolset: string,
  changes: Partial<GrantableOperation> = {},
): GrantableOperation => ({
  id,
  toolset,
  effect: 'read',
  dataClasses: ['books'],
  reversible: true,
  agent: true,
  ...changes,
});
const catalogue = [
  operation('capabilities.search', 'reference'),
  operation('years.list', 'reference'),
  operation('questions.list', 'reference', { dataClasses: ['books', 'payroll', 'personal'] }),
  operation('spv.connection', 'tax', { dataClasses: ['credentials'] }),
  operation('tax.pay.propose', 'tax', { effect: 'prepare' }),
  operation('declarations.recordOutcome', 'tax', { effect: 'prepare', reversible: false }),
  operation('ledger.post', 'review', { effect: 'execute', reversible: false }),
  operation('work.list', 'review'),
  operation('proposals.approve', 'review', { effect: 'authorize', agent: false }),
  operation('payroll.absences.list', 'payroll', { dataClasses: ['payroll', 'health'] }),
  operation('automation.pause', 'admin', { effect: 'prepare' }),
  operation('spv.importArchive', 'admin', { effect: 'prepare' }),
];

describe('agent presets', () => {
  test('reading names only reads without personal data, pay, health or connections', () => {
    expect(presetScopes('read', catalogue)).toEqual(['years.list', 'work.list']);
  });

  test('proposing leaves out what is final; acting takes the toolsets whole', () => {
    expect(presetScopes('propose', catalogue)).toEqual([
      'work.list',
      'spv.connection',
      'tax.pay.propose',
      'automation.pause',
      'toolset:reference',
    ]);
    expect(presetScopes('act', catalogue)).toEqual([
      'toolset:review',
      'toolset:tax',
      'automation.pause',
      'toolset:reference',
    ]);
  });
});

describe('what a grant amounts to', () => {
  const level = (...scopes: string[]) => agentAccess(scopes, catalogue).level;
  test('the level follows the strongest operation, and an unknown one is never called reading', () => {
    expect(level('years.list')).toBe('read');
    expect(level('years.list', 'tax.pay.propose')).toBe('propose');
    expect(level('years.list', 'ledger.post')).toBe('act');
    expect(level('declarations.recordOutcome')).toBe('other');
    expect(level('years.list', 'gone.operation')).toBe('other');
  });

  test('pay is seen only with personal data, health only when an operation declares it', () => {
    expect(agentAccess(['questions.list'], catalogue).sees).toEqual({
      personal: true,
      payroll: true,
      health: false,
    });
    expect(agentAccess(['payroll.absences.list'], catalogue).sees).toEqual({
      personal: false,
      payroll: false,
      health: true,
    });
  });
});

test('original files and the books’ free text are told apart from classified data', () => {
  const files = [...catalogue, operation('evidence.read', 'inbox', { dataClasses: ['evidence'] })];
  expect(agentAccess(['evidence.read'], files)).toMatchObject({ files: true, texts: false });
  expect(agentAccess(['work.list'], files)).toMatchObject({ files: false, texts: true });
});

test('the latest day offered ends within 90 days of any instant, and the next one does not', () => {
  const limit = 90 * 86_400_000;
  // Half an hour past midnight in summer: 90 days on, winter time has begun, and midnight with it
  // comes an hour later.
  const summer = Date.parse('2026-09-01T21:30:00Z');
  expect(latestExpiryDay(summer)).toBe(parseLocalDate('2026-11-29'));
  expect(latestExpiryDay(Date.parse('2026-11-17T10:00:00Z'))).toBe(parseLocalDate('2027-02-14'));
  for (let hour = 0; hour < 366 * 24; hour += 5) {
    const now = Date.parse('2026-01-01T00:30:00Z') + hour * 3_600_000;
    const day = latestExpiryDay(now);
    expect(Date.parse(endOfDay(day)) <= now + limit).toBe(true);
    expect(Date.parse(endOfDay(addDays(day, 1))) <= now + limit).toBe(false);
  }
});

test('a day ends at midnight in Romania, in winter, in summer and on the days the clock changes', () => {
  expect(endOfDay(parseLocalDate('2026-12-17'))).toBe('2026-12-17T21:59:59.999Z');
  expect(endOfDay(parseLocalDate('2026-07-01'))).toBe('2026-07-01T20:59:59.999Z');
  for (const text of ['2026-03-28', '2026-03-29', '2026-10-24', '2026-10-25', '2026-12-31']) {
    const day = parseLocalDate(text);
    const last = Date.parse(endOfDay(day));
    expect(bucharestDate(last)).toBe(day);
    expect(bucharestDate(last + 1)).toBe(addDays(day, 1));
  }
});
