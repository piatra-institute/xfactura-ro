import { expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { copyFileSync, existsSync, mkdtempSync, rmSync, symlinkSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  assertReportDestination,
  collectKeysUsed,
  localDateOf,
  recordedGaps,
  registerOnly,
} from './keys-used';
import tableJson from './operation-keys.json';
import type { OperationKeys } from './derive-operation-keys';
import { roRegister } from '../../packages/xfactura-core/src/ro/register';
import { ParameterRegister } from '../../packages/xfactura-core/src/rules';
import { parseLocalDate } from '../../packages/xfactura-core/src/time';

// Only the columns read by the CLI, in a disposable synthetic database. This complements the
// real migrated-engine scenarios with failure records that successful preparation cannot make.
const table = tableJson as OperationKeys;
const schema = `
  CREATE TABLE acc_proposals (company_id, id, treatment_id);
  CREATE TABLE acc_proposal_versions (company_id, proposal_id, version, rules_json, issues_json, entry_date, engine_at, created_at);
  CREATE TABLE acc_entries (company_id, proposal_id, version, id, date, period);
  CREATE TABLE acc_artifacts (company_id, id, kind, period, created_at);
  CREATE TABLE acc_artifact_events (company_id, artifact_id, state, detail);
  CREATE TABLE acc_payroll_runs (company_id, id, month, created_at);
  CREATE TABLE acc_payroll_lines (company_id, run_id, result_json);
  CREATE TABLE acc_commands (operation, created_at, result);
  CREATE TABLE acc_action_requests (company_id, id, operation, preview_json, created_at);
  CREATE TABLE acc_action_executions (company_id, request_id, result_json, created_at);
  CREATE TABLE acc_audit (action, body_json, created_at);
  CREATE TABLE acc_documents (checks_json, doc_date, created_at);
  CREATE TABLE acc_jobs (result, error, kind, created_at);
  CREATE TABLE acc_outbox (result, kind, created_at);
  CREATE TABLE acc_companies (id);
  CREATE TABLE acc_profile_facts (company_id, id, axis, value, effective_from, created_at);
`;

// Each company's `books.assurance` as the engine reads it (`ProposalService.mode`): the latest fact
// by effective date, then by when it was recorded; `live` is `posting`; none, or a value the
// engine does not know, is `preview`.
test("the report records the use mode each company's assurance gives", () => {
  const dir = mkdtempSync(join(tmpdir(), 'xfactura-gap-records-'));
  const file = join(dir, 'books.db');
  const db = new Database(file);
  try {
    db.exec(schema);
    for (const company of ['a', 'b', 'c', 'd', 'e'])
      db.query('INSERT INTO acc_companies VALUES (?)').run(company);
    const fact = db.query('INSERT INTO acc_profile_facts VALUES (?, ?, ?, ?, ?, ?)');
    // b: shadow, then live from a later date, recorded before it.
    fact.run('b', 'b1', 'books.assurance', 'live', '2026-06-01', '2026-01-01T00:00:00Z');
    fact.run('b', 'b2', 'books.assurance', 'shadow', '2026-01-01', '2026-02-01T00:00:00Z');
    // c: live, then shadow from the same date, recorded later.
    fact.run('c', 'c1', 'books.assurance', 'live', '2026-01-01', '2026-01-01T00:00:00Z');
    fact.run('c', 'c2', 'books.assurance', 'shadow', '2026-01-01', '2026-03-01T00:00:00Z');
    // d: a value the engine does not know; e: another axis only.
    fact.run('d', 'd1', 'books.assurance', 'strict', '2026-01-01', '2026-01-01T00:00:00Z');
    fact.run('e', 'e1', 'vat.status', 'normal_vat', '2026-01-01', '2026-01-01T00:00:00Z');
    db.close();
    const report = collectKeysUsed({ dbPath: file });
    expect(report.assurance).toEqual({ posting: 1, preview: 3, shadow: 1 });
    expect(report.modes).toEqual({});
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('failed reads in payroll, command results, action previews/results and artifact events remain visible', () => {
  const dir = mkdtempSync(join(tmpdir(), 'xfactura-gap-records-'));
  const file = join(dir, 'books.db');
  const db = new Database(file);
  try {
    db.exec(schema);
    const gap = JSON.stringify({
      issues: [
        {
          code: 'RULE_GAP',
          message:
            'Parametru legal indisponibil: ro.payroll.cas.rate la 2027-01-01 (BEYOND_HORIZON).',
        },
      ],
    });
    const structured = JSON.stringify({
      error: {
        code: 'RULE_GAP',
        details: { key: 'ro.vat.rate', date: '2027-01-05', reason: 'BEYOND_HORIZON' },
      },
    });
    // One evaluation can resolve one scope then fail another; count its key once per row.
    db.query('INSERT INTO acc_proposals VALUES (1, 1, ?)').run('synthetic.evaluate');
    db.query('INSERT INTO acc_proposal_versions VALUES (1, 1, 1, ?, ?, NULL, NULL, ?)').run(
      JSON.stringify({ used: [{ id: 'ro.vat.rate/S/2025-08-01' }] }),
      structured,
      '2026-12-09',
    );
    db.query('INSERT INTO acc_payroll_runs VALUES (1, 1, ?, ?)').run('2027-01', '2026-12-09');
    db.query('INSERT INTO acc_payroll_lines VALUES (1, 1, ?)').run(gap);
    db.query('INSERT INTO acc_commands VALUES (?, ?, ?)').run(
      'sales.issue',
      '2026-12-09',
      structured,
    );
    db.query('INSERT INTO acc_action_requests VALUES (1, 1, ?, ?, ?)').run(
      'periods.close',
      structured,
      '2026-12-09',
    );
    db.query('INSERT INTO acc_action_executions VALUES (1, 1, ?, ?)').run(structured, '2026-12-09');
    db.query('INSERT INTO acc_artifacts VALUES (1, 1, ?, ?, ?)').run(
      'D300',
      '2027-01',
      '2026-12-09',
    );
    db.query('INSERT INTO acc_artifact_events VALUES (1, 1, ?, ?)').run('prepared', structured);
    db.query('INSERT INTO acc_audit VALUES (?, ?, ?)').run(
      'synthetic.check',
      structured,
      '2026-12-09',
    );
    db.query('INSERT INTO acc_documents VALUES (?, ?, ?)').run(
      JSON.stringify([
        {
          code: 'VAT_RATES',
          message:
            'Cotele nu pot fi verificate: Parametru legal indisponibil: ro.vat.rate la 2027-01-05 (BEYOND_HORIZON).',
        },
      ]),
      '2027-01-05',
      '2026-12-09',
    );
    db.query('INSERT INTO acc_jobs VALUES (?, ?, ?, ?)').run(
      null,
      'Parametru legal indisponibil: ro.vat.rate la 2027-01-05 (BEYOND_HORIZON).',
      'synthetic.job',
      '2026-12-09',
    );
    db.query('INSERT INTO acc_outbox VALUES (?, ?, ?)').run(
      structured,
      'synthetic.outbox',
      '2026-12-09',
    );
    const bytes = readFileSync(file);
    const report = collectKeysUsed({
      dbPath: file,
      from: parseLocalDate('2027-01-01'),
      to: parseLocalDate('2027-01-31'),
    });
    expect(readFileSync(file)).toEqual(bytes);
    // Applied in full, the always tier completes the report to the register: every key once.
    const register = roRegister().keys();
    expect(report.keys.map((row) => row.key).sort()).toEqual([...register].sort());
    expect(report.tiers.exact + report.tiers.table + report.tiers.always).toBe(register.length);
    const tierOf = new Map(report.keys.map((row) => [row.key, row]));
    const inRows = new Set([
      ...Object.values(table.forms).flat(),
      ...Object.values(table.operations).flatMap((row) => row.keys),
    ]);
    for (const key of register.filter((item) => !inRows.has(item)))
      expect(tierOf.get(key), key).toMatchObject({
        tier: 'always',
        alwaysIncluded: [registerOnly],
      });
    // Books without a record still list the whole register, all of it in the always tier.
    const empty = join(dir, 'empty.db');
    const books = new Database(empty);
    books.exec(schema);
    books.close();
    const none = collectKeysUsed({ dbPath: empty });
    expect(none.tiers).toEqual({ exact: 0, table: 0, always: register.length });
    expect(none.modes).toEqual({});
    expect(none.assurance).toEqual({});
    // A register key that no row of the table reaches is listed all the same, from the register.
    const ro = roRegister();
    const unread = { ...ro.definition('ro.vat.rate'), key: 'ro.test.unread', scope: [] };
    const extended = new ParameterRegister(
      [...register.map((key) => ro.definition(key)), unread],
      ro.versions,
    );
    const completed = collectKeysUsed({ dbPath: empty, register: extended });
    expect(completed.tiers).toEqual({ exact: 0, table: 0, always: register.length + 1 });
    expect(completed.keys.filter((row) => row.alwaysIncluded.includes(registerOnly))).toMatchObject(
      [{ key: 'ro.test.unread', tier: 'always', alwaysIncluded: [registerOnly] }],
    );
    expect(report.gaps.find((row) => row.key === 'ro.payroll.cas.rate')).toMatchObject({
      count: 1,
      byOperation: { 'payroll.runs.prepare': 1 },
      byPeriod: { '2027-01': 1 },
    });
    expect(report.gaps.find((row) => row.key === 'ro.vat.rate')).toMatchObject({
      count: 9,
      byForm: { D300: 1 },
      byOperation: {
        'sales.issue': 1,
        'periods.close': 2,
        'declarations.prepare': 1,
        'synthetic.check': 1,
        'documents.record': 1,
        'synthetic.job': 1,
        'synthetic.outbox': 1,
      },
    });
    expect(report.keys.find((row) => row.key === 'ro.vat.rate')?.exact.proposals).toBe(1);
    expect(report.keys.find((row) => row.key === 'ro.vat.rate')?.versions).toEqual([
      'ro.vat.rate/S/2025-08-01',
    ]);
    expect(report.keys.find((row) => row.key === 'ro.payroll.cass.rate')?.table.payroll).toBe(1);
    expect(
      collectKeysUsed({
        dbPath: file,
        from: parseLocalDate('2026-12-01'),
        to: parseLocalDate('2026-12-31'),
      }).gaps,
    ).toEqual([]);
    const december = collectKeysUsed({
      dbPath: file,
      from: parseLocalDate('2026-12-01'),
      to: parseLocalDate('2026-12-31'),
    });
    expect(
      december.keys.find((row) => row.key === 'ro.vat.rate.reduced')?.table.byOperation[
        'sales.issue'
      ],
    ).toBe(1);
    expect(
      report.keys.find((row) => row.key === 'ro.vat.rate.reduced')?.table.byOperation[
        'sales.issue'
      ],
    ).toBeUndefined();
    expect(report.keys.find((row) => row.key === 'ro.vat.rate.reduced')?.alwaysIncluded).toContain(
      'sales.preview',
    );
    const alias = join(dir, 'output.json');
    symlinkSync(file, alias);
    expect(() => assertReportDestination(alias, file)).toThrow('Protected output path');
    expect(() => assertReportDestination(file + '-wal', file)).toThrow('Protected output path');
    expect(() =>
      assertReportDestination(join(import.meta.dir, '../../.sources/forbidden.json'), file),
    ).toThrow('Protected output path');
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// A connection that may write checkpoints a WAL database into its main file when it closes; a
// read-only one leaves both files as they were. The engine keeps its books in WAL mode.
test('the collector opens the books read-only: a WAL database keeps its bytes and its log', () => {
  const dir = mkdtempSync(join(tmpdir(), 'xfactura-keys-wal-'));
  try {
    const writer = new Database(join(dir, 'live.db'));
    writer.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;');
    writer.exec(schema);
    writer.query('INSERT INTO acc_proposals VALUES (1, 1, ?)').run('synthetic.evaluate');
    writer
      .query('INSERT INTO acc_proposal_versions VALUES (1, 1, 1, ?, ?, ?, NULL, ?)')
      .run(
        JSON.stringify({ used: [{ id: 'ro.vat.rate/S/2025-08-01' }] }),
        '[]',
        '2026-10-15',
        '2026-10-15',
      );
    // The copy is the books as a stopped engine leaves them: the records only in the log.
    for (const suffix of ['', '-wal', '-shm'])
      copyFileSync(join(dir, `live.db${suffix}`), join(dir, `books.db${suffix}`));
    writer.close();
    const file = join(dir, 'books.db');
    const [main, log] = [readFileSync(file), readFileSync(`${file}-wal`)];
    expect(log.length).toBeGreaterThan(0);
    const report = collectKeysUsed({ dbPath: file });
    expect(report.keys.find((row) => row.key === 'ro.vat.rate')).toMatchObject({
      exact: { proposals: 1 },
      versions: ['ro.vat.rate/S/2025-08-01'],
    });
    expect(readFileSync(file).equals(main)).toBe(true);
    expect(existsSync(`${file}-wal`) && readFileSync(`${file}-wal`).equals(log)).toBe(true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// The engine stamps records in UTC; the books' days are Bucharest's. 2026-12-31T22:30:00Z is
// 00:30 on 1 January 2027 there, and 21:30Z is still 23:30 on 31 December.
test('record times are dated in Europe/Bucharest: 22:30Z on 31 December belongs to 1 January', () => {
  const dir = mkdtempSync(join(tmpdir(), 'xfactura-keys-bucharest-'));
  const file = join(dir, 'books.db');
  const db = new Database(file);
  try {
    db.exec(schema);
    const undated = (key: string) => JSON.stringify({ code: 'RULE_GAP', details: { key } });
    const newYear = '2026-12-31T22:30:00.000Z';
    // A command the table names (sales.issue), a failed read in the audit chain without a date
    // of its own, a proposal version without an engine time, and an action stamped by SQLite.
    db.query('INSERT INTO acc_commands VALUES (?, ?, ?)').run('sales.issue', newYear, '{}');
    db.query('INSERT INTO acc_audit VALUES (?, ?, ?)').run(
      'synthetic.check',
      undated('ro.vat.rate'),
      newYear,
    );
    db.query('INSERT INTO acc_proposals VALUES (1, 1, ?)').run('synthetic.evaluate');
    db.query('INSERT INTO acc_proposal_versions VALUES (1, 1, 1, ?, ?, NULL, NULL, ?)').run(
      JSON.stringify({ used: [{ id: 'ro.cash.limits/2026-01-01' }] }),
      '[]',
      newYear,
    );
    db.query('INSERT INTO acc_action_requests VALUES (1, 1, ?, ?, ?)').run(
      'periods.close',
      undated('ro.vat.cash.ceiling'),
      '2026-12-31 22:30:00',
    );
    // A proposal version the engine timed at 22:30Z although SQLite stamped it that morning: the
    // engine's time decides, and it is a Bucharest day too.
    db.query('INSERT INTO acc_proposals VALUES (1, 2, ?)').run('synthetic.evaluate');
    db.query('INSERT INTO acc_proposal_versions VALUES (1, 2, 1, ?, ?, NULL, ?, ?)').run(
      JSON.stringify({ mode: 'shadow', used: [{ id: 'ro.declaration.rounding/2016-01-01' }] }),
      '[]',
      Date.parse(newYear),
      '2026-12-31T10:00:00.000Z',
    );
    // The control: the last hour of the old year in Bucharest.
    db.query('INSERT INTO acc_audit VALUES (?, ?, ?)').run(
      'synthetic.check',
      undated('ro.payroll.cas.rate'),
      '2026-12-31T21:30:00.000Z',
    );
    const at = (from: string, to: string) =>
      collectKeysUsed({ dbPath: file, from: parseLocalDate(from), to: parseLocalDate(to) });
    const january = at('2027-01-01', '2027-01-31');
    const december = at('2026-12-01', '2026-12-31');
    const row = (report: ReturnType<typeof at>, key: string) =>
      report.keys.find((item) => item.key === key);
    expect(row(january, 'ro.vat.rate.reduced')?.table).toMatchObject({
      byOperation: { 'sales.issue': 1 },
      byPeriod: { '2027-01': 1 },
    });
    expect(row(december, 'ro.vat.rate.reduced')?.table.count).toBe(0);
    expect(january.gaps.map((gap) => [gap.key, gap.byPeriod])).toEqual([
      ['ro.vat.cash.ceiling', { '2027-01': 1 }],
      ['ro.vat.rate', { '2027-01': 1 }],
    ]);
    expect(row(january, 'ro.cash.limits')).toMatchObject({
      tier: 'exact',
      exact: { proposals: 1, byPeriod: { '2027-01': 1 } },
    });
    expect(row(december, 'ro.cash.limits')?.exact.count ?? 0).toBe(0);
    expect(row(january, 'ro.declaration.rounding')?.exact).toMatchObject({
      proposals: 1,
      byPeriod: { '2027-01': 1 },
    });
    expect(row(december, 'ro.declaration.rounding')?.exact.count).toBe(0);
    expect(january.modes).toEqual({ '(none)': 1, shadow: 1 });
    expect(december.modes).toEqual({});
    // A read that failed outside any proposal is exact all the same, ahead of the table's guess.
    expect(row(january, 'ro.vat.rate')).toMatchObject({
      tier: 'exact',
      exact: { count: 1, proposals: 0, gaps: 1 },
    });
    expect(row(january, 'ro.vat.rate')?.table.count).toBeGreaterThan(0);
    expect(row(january, 'ro.vat.cash.ceiling')).toMatchObject({
      tier: 'exact',
      exact: { proposals: 0, gaps: 1 },
    });
    expect(december.gaps.map((gap) => [gap.key, gap.byPeriod])).toEqual([
      ['ro.payroll.cas.rate', { '2026-12': 1 }],
    ]);
    expect(localDateOf(newYear)).toBe(parseLocalDate('2027-01-01'));
    expect(localDateOf('2026-12-31 22:30:00')).toBe(parseLocalDate('2027-01-01'));
    expect(localDateOf('2027-01-05')).toBe(parseLocalDate('2027-01-05'));
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a typed gap is recognized without its enclosing error but arbitrary personal text is not emitted', () => {
  expect(
    recordedGaps({
      gap: {
        key: 'ro.vat.rate',
        axis: 'vat_chargeability_date',
        date: '2027-01-05',
        reason: 'NO_VERSION',
      },
    }),
  ).toEqual([{ key: 'ro.vat.rate', date: parseLocalDate('2027-01-05') }]);
  // Each of the resolver's four reasons, as a bare gap object; any other reason is not a gap.
  for (const reason of ['NO_VERSION', 'BEYOND_HORIZON', 'INSUFFICIENT_REVIEW', 'AMBIGUOUS'])
    expect(recordedGaps([{ key: 'ro.cash.limits', date: '2027-01-05', reason }]), reason).toEqual([
      { key: 'ro.cash.limits', date: parseLocalDate('2027-01-05') },
    ]);
  expect(recordedGaps([{ key: 'ro.cash.limits', date: '2027-01-05', reason: 'LATE' }])).toEqual([]);
  expect(
    recordedGaps({
      code: 'RULE_GAP',
      details: { key: 'Persoana Sintetica 1234567890123', date: '2027-01-05' },
    }),
  ).toEqual([]);
});
