import { afterAll, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { roRegister } from '../../packages/xfactura-core/src/ro/register';
import { ParameterRegister, type ParameterVersion } from '../../packages/xfactura-core/src/rules';
import { parseLocalDate as date } from '../../packages/xfactura-core/src/time';
import { ruleFamilies } from './families';
import {
  endMarker,
  nextJanuary,
  replaceTable,
  rolloverRows,
  startMarker,
  stateCounts,
} from './rollover';

const root = fileURLToPath(new URL('../../', import.meta.url));
const scratch = mkdtempSync(join(tmpdir(), 'xfactura-rollover-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const run = (...args: string[]) =>
  Bun.spawnSync({
    cmd: [process.execPath, 'scripts/rules/rollover.ts', ...args],
    cwd: root,
    stdout: 'pipe',
    stderr: 'pipe',
  });

test('the committed 2027 rollover table matches the register', () => {
  const result = run('--date', '2027-01-01', '--check', 'docs/ROLLOVER.md');
  expect(result.stderr.toString()).toContain('Rollover table matches');
  expect(result.exitCode).toBe(0);
});

test('check detects drift without writing; regeneration preserves prose and is idempotent', () => {
  const original = readFileSync(join(root, 'docs/ROLLOVER.md'), 'utf8');
  const stale = original.replace('reviewedThrough=2026-12-31', 'reviewedThrough=2027-12-31');
  expect(stale).not.toBe(original);
  const file = join(scratch, 'rollover.md');
  writeFileSync(file, stale);
  const check = run('--date', '2027-01-01', '--check', file);
  expect(check.exitCode).toBe(1);
  expect(check.stderr.toString()).toContain('Rollover table differs');
  expect(readFileSync(file, 'utf8')).toBe(stale);
  for (let i = 0; i < 2; i++) {
    const write = run('--date', '2027-01-01', '--markdown', '--write', file);
    expect(write.exitCode).toBe(0);
    expect(readFileSync(file, 'utf8')).toBe(original);
    expect(original).toContain(write.stdout.toString().trimEnd());
  }
});

test('every register key has its defining family and every recorded scope reaches the resolver', () => {
  const register = roRegister();
  expect([...ruleFamilies.keys()].sort()).toEqual(register.keys().sort());
  for (const when of ['2025-01-01', '2026-12-31', '2027-01-01', '2028-01-01']) {
    const rows = rolloverRows(date(when));
    expect([...new Set(rows.map((row) => row.key))].sort()).toEqual(register.keys().sort());
    for (const version of register.versions) {
      expect(rows).toContainEqual(
        expect.objectContaining({ key: version.key, scope: version.scope }),
      );
    }
    for (const row of rows) {
      const resolution = register.resolve(row.key, {
        axis: register.definition(row.key).axis,
        date: date(when),
        mode: 'preview',
        scope: row.scope ?? {},
      });
      expect(row.state).toBe(resolution.ok ? 'COVERED' : resolution.gap.reason);
      if (resolution.ok)
        expect(row.versions.map((version) => version.id)).toEqual([resolution.versionId]);
    }
  }
  const rows = rolloverRows(date('2027-01-01'));
  expect(rows.find((row) => row.key === 'ro.deadline.efactura')?.family).toBe('retail');
  expect(rows.filter((row) => row.key === 'ro.vat.rate').map((row) => row.scope)).toEqual([
    { category: 'O' },
    { category: 'S' },
  ]);
});

// Synthetic scopes exercise a mixed-state key without changing the legal register or review tiers.
const definition = roRegister().definition('ro.vat.rate');
const version = (scope: string, overrides: Partial<ParameterVersion> = {}): ParameterVersion => ({
  key: definition.key,
  id: `synthetic/${scope}`,
  scope: { category: scope },
  value: '1',
  from: date('2026-01-01'),
  to: null,
  reviewedThrough: date('2026-12-31'),
  knowledgeDate: null,
  status: 'extracted',
  clauses: ['synthetic:clause'],
  ...overrides,
});

test('interval ends and horizons are inclusive; future and expired versions never become fallbacks', () => {
  const register = new ParameterRegister(
    [definition],
    [
      version('horizon'),
      version('ended', { to: date('2026-12-31'), reviewedThrough: null }),
      version('continues', { to: date('2027-12-31') }),
      version('future', { from: date('2027-07-01'), reviewedThrough: date('2027-12-31') }),
      version('withdrawn', { withdrawn: true }),
    ],
  );
  const before = rolloverRows(date('2026-12-31'), register);
  expect(before.filter((row) => row.state === 'COVERED').map((row) => row.scope?.category)).toEqual(
    ['continues', 'ended', 'horizon'],
  );
  const after = rolloverRows(date('2027-01-01'), register);
  expect(after.map((row) => [row.scope?.category, row.state, row.context])).toEqual([
    ['continues', 'COVERED', 'covering'],
    ['ended', 'NO_VERSION', 'expired'],
    ['future', 'NO_VERSION', 'future'],
    ['horizon', 'BEYOND_HORIZON', 'covering'],
    ['withdrawn', 'NO_VERSION', 'none'],
  ]);
  expect(stateCounts(after)).toEqual({
    COVERED: 1,
    NO_VERSION: 1,
    BEYOND_HORIZON: 1,
    INSUFFICIENT_REVIEW: 0,
    AMBIGUOUS: 0,
  });
  expect(after.find((row) => row.scope?.category === 'withdrawn')?.versions).toEqual([]);
});

test('a defined key with no versions remains a gap, with no invented scope or version', () => {
  const rows = rolloverRows(date('2027-01-01'), new ParameterRegister([definition], []));
  expect(rows).toEqual([
    {
      key: definition.key,
      family: 'vat',
      scope: null,
      state: 'NO_VERSION',
      versions: [],
      context: 'none',
    },
  ]);
  expect(() => rolloverRows(date('2027-01-01'), roRegister(), new Map())).toThrow('No rule family');
});

test('invalid dates and missing, reversed or duplicated markers fail without writing', () => {
  expect(run('--date', '2027-02-29').exitCode).toBe(2);
  const invalid = [
    'No markers',
    `${endMarker}\n${startMarker}`,
    `${startMarker}\n${startMarker}\n${endMarker}`,
    `${startMarker}\n${endMarker}\n${endMarker}`,
  ];
  for (const document of invalid)
    expect(() => replaceTable(document, 'table')).toThrow('ordered pair');
  const file = join(scratch, 'no-markers.md');
  writeFileSync(file, invalid[0]!);
  expect(run('--date', '2027-01-01', '--write', file).exitCode).toBe(2);
  expect(readFileSync(file, 'utf8')).toBe(invalid[0]!);
  expect(run('--check', file, '--write', file).exitCode).toBe(2);
});

test('the default date advances to the next January, including on New Year’s Day', () => {
  expect(nextJanuary(date('2026-11-16'))).toBe(date('2027-01-01'));
  expect(nextJanuary(date('2026-12-31'))).toBe(date('2027-01-01'));
  expect(nextJanuary(date('2027-01-01'))).toBe(date('2028-01-01'));
});

test('--keys filters to listed keys (JSON or plain text), --require-covered checks coverage, and unknown keys error', () => {
  const coveredList = join(scratch, 'covered-keys.txt');
  writeFileSync(coveredList, '# Covered in 2027\nro.vat.cash.ceiling\n');
  const ok = run('--date', '2027-01-01', '--keys', coveredList, '--require-covered');
  expect(ok.exitCode).toBe(0);
  expect(ok.stdout.toString()).toContain('ro.vat.cash.ceiling\t');
  expect(ok.stdout.toString()).not.toContain('ro.vat.rate\t');

  // The Member States' rates wait for TEDB's responses for 2027.
  const mixedJson = join(scratch, 'mixed-keys.json');
  writeFileSync(
    mixedJson,
    JSON.stringify({
      keys: [{ key: 'ro.vat.cash.ceiling' }, { key: 'ro.vat.oss.rates' }],
    }),
  );
  const gap = run('--date', '2027-01-01', '--keys', mixedJson, '--require-covered');
  expect(gap.exitCode).toBe(1);
  expect(gap.stderr.toString()).toContain('ro.vat.oss.rates');
  expect(gap.stderr.toString()).toContain(
    'Uncovered keys at 2027-01-01 (preview): ro.vat.oss.rates',
  );
  expect(gap.stderr.toString()).not.toContain('ro.vat.cash.ceiling (');

  const unknownList = join(scratch, 'unknown-keys.txt');
  writeFileSync(unknownList, 'ro.vat.rate\nro.does.not.exist\n');
  const unknown = run('--date', '2027-01-01', '--keys', unknownList, '--require-covered');
  expect(unknown.exitCode).toBe(2);
  expect(unknown.stderr.toString()).toContain('ro.does.not.exist');
});

// A company in shadow use resolves in shadow mode and needs `interpreted` versions; in live use,
// posting mode needs `signed`. A version renewed as `extracted` covers preview use only.
test('--mode checks the review status the use needs: an extracted version covers preview only', () => {
  const list = join(scratch, 'extracted-keys.txt');
  writeFileSync(list, 'ro.vat.cash.ceiling\n');
  const preview = run('--date', '2027-01-01', '--keys', list, '--require-covered');
  expect(preview.exitCode).toBe(0);
  expect(preview.stdout.toString()).toContain('State at 2027-01-01 (preview)');
  for (const mode of ['shadow', 'posting']) {
    const result = run('--date', '2027-01-01', '--mode', mode, '--keys', list, '--require-covered');
    expect(result.exitCode, mode).toBe(1);
    expect(result.stdout.toString()).toContain(`State at 2027-01-01 (${mode})`);
    expect(result.stderr.toString()).toContain(
      `Uncovered keys at 2027-01-01 (${mode}): ro.vat.cash.ceiling (INSUFFICIENT_REVIEW)`,
    );
  }
  const at = (mode: 'preview' | 'shadow' | 'posting') =>
    rolloverRows(date('2027-01-01'), roRegister(), ruleFamilies, ['ro.vat.cash.ceiling'], mode);
  expect(at('preview').map((row) => [row.state, row.versions[0]?.status])).toEqual([
    ['COVERED', 'extracted'],
  ]);
  expect(at('shadow').map((row) => row.state)).toEqual(['INSUFFICIENT_REVIEW']);
  expect(at('posting').map((row) => row.state)).toEqual(['INSUFFICIENT_REVIEW']);
  expect(run('--date', '2027-01-01', '--mode', 'filing', '--keys', list).exitCode).toBe(2);
  const doc = join(scratch, 'mode-doc.md');
  writeFileSync(doc, '<!-- rollover:start -->\n<!-- rollover:end -->\n');
  expect(run('--date', '2027-01-01', '--mode', 'shadow', '--check', doc).exitCode).toBe(2);
  // Without --keys the mode applies to the whole register as well.
  const register = run('--date', '2027-01-01', '--mode', 'shadow', '--require-covered');
  expect(register.exitCode).toBe(1);
  expect(register.stderr.toString()).toMatch(
    /Uncovered keys at 2027-01-01 \(shadow\): [^\n]*ro\.vat\.cash\.ceiling \(INSUFFICIENT_REVIEW\)/,
  );
});

// The reviewer's input: a report of proposals made in shadow mode, whose exact keys are covered
// in preview only. Without --mode the check is in shadow, as the engine resolves them.
test('a keys-used report sets the mode to its strictest proposals, and a lower --mode exits 1', () => {
  const report = join(scratch, 'shadow-report.json');
  const write = (modes: unknown, assurance?: Record<string, number>) =>
    writeFileSync(
      report,
      JSON.stringify({
        from: null,
        to: null,
        tiers: { exact: 2, table: 0, always: 0 },
        ...(modes === undefined ? {} : { modes }),
        ...(assurance === undefined ? {} : { assurance }),
        keys: [
          { key: 'ro.cas.rate', tier: 'exact' },
          { key: 'ro.micro.rate', tier: 'exact' },
        ],
        gaps: [],
      }),
    );
  const check = (...mode: string[]) =>
    run('--date', '2026-06-01', '--keys', report, '--tier', 'exact', '--require-covered', ...mode);
  const checkedIn = (...mode: string[]) =>
    /State at 2026-06-01 \((\w+)\)/.exec(check(...mode).stdout.toString())?.[1];

  write({ shadow: 4 });
  const defaulted = check();
  expect(defaulted.exitCode).toBe(1);
  expect(defaulted.stdout.toString()).toContain('State at 2026-06-01 (shadow)');
  expect(defaulted.stderr.toString()).toContain('Uncovered keys at 2026-06-01 (shadow): ro.');
  expect(defaulted.stderr.toString()).toContain('(INSUFFICIENT_REVIEW)');
  const lower = check('--mode', 'preview');
  expect(lower.exitCode).toBe(1);
  expect(lower.stdout.toString()).toBe('');
  expect(lower.stderr.toString()).toContain(
    "The key list's proposals or company assurance need shadow mode, which --mode preview does not check: use --mode shadow.",
  );
  expect(check('--mode', 'shadow').stderr.toString()).toContain(
    'Uncovered keys at 2026-06-01 (shadow)',
  );
  expect(checkedIn('--mode', 'posting')).toBe('posting');

  // The strictest mode wins; filing needs what posting needs; a version without a mode says nothing.
  write({ '(none)': 3, preview: 2, shadow: 1, posting: 1 });
  expect(checkedIn()).toBe('posting');
  expect(check('--mode', 'shadow').stderr.toString()).toContain('need posting mode');
  write({ filing: 1 });
  expect(check('--mode', 'shadow').stderr.toString()).toContain('need posting mode');
  // A hand-written assurance in the engine's own word: live use is posting.
  write({}, { live: 1 });
  expect(checkedIn()).toBe('posting');
  expect(check('--mode', 'shadow').stderr.toString()).toContain('need posting mode');
  write({ '(none)': 3, preview: 2 });
  const preview = check();
  expect(preview.exitCode).toBe(0);
  expect(preview.stdout.toString()).toContain('State at 2026-06-01 (preview)');
  write({ audit: 1 });
  const unknown = check();
  expect(unknown.exitCode).toBe(2);
  expect(unknown.stderr.toString()).toContain('Unknown mode in key list: audit');

  // The company's assurance as the engine reads it: the stricter of it and the proposals wins.
  write({}, { shadow: 1 });
  expect(checkedIn()).toBe('shadow');
  write({ preview: 3 }, { posting: 1 });
  expect(checkedIn()).toBe('posting');
  expect(check('--mode', 'shadow').stderr.toString()).toContain('need posting mode');
  write({ shadow: 2 }, { preview: 1 });
  expect(checkedIn()).toBe('shadow');
  write(undefined, { preview: 1, shadow: 1 });
  expect(checkedIn()).toBe('shadow');
  write({}, { preview: 1 });
  expect(check().exitCode).toBe(0);
  expect(checkedIn()).toBe('preview');

  // A report that records neither, or counts that are not a record of modes, needs --mode.
  for (const [name, modes, assurance] of [
    ['a report from before modes', undefined, undefined],
    ['no proposal and no assurance', {}, undefined],
    ['proposals without a mode only', { '(none)': 5 }, undefined],
    ['modes null', null, undefined],
    ['modes a string', 'shadow', undefined],
    ['modes an array', ['shadow'], undefined],
    ['a count that is not a number', { shadow: '4' }, undefined],
    ['assurance malformed', { shadow: 4 }, ['posting']],
    ['empty assurance', {}, {}],
  ] as const) {
    write(modes, assurance as Record<string, number> | undefined);
    const missing = check();
    expect(missing.exitCode, name).toBe(2);
    expect(missing.stdout.toString(), name).toBe('');
    expect(missing.stderr.toString(), name).toContain(
      'The key list records no use mode (no proposal mode and no company assurance; a report from before them?): give --mode preview, shadow, posting.',
    );
    expect(checkedIn('--mode', 'shadow'), name).toBe('shadow');
  }
});

test('--tier takes a keys-used report up to a tier: the exact keys first, then the table', () => {
  const report = join(scratch, 'tiered-keys.json');
  writeFileSync(
    report,
    JSON.stringify({
      tiers: { exact: 1, table: 1, always: 1 },
      assurance: { preview: 1 },
      keys: [
        { key: 'ro.vat.cash.ceiling', tier: 'exact' },
        { key: 'ro.vat.rate', tier: 'table' },
        { key: 'ro.cash.limits', tier: 'always' },
      ],
    }),
  );
  const listed = (tier: string) => {
    const result = run('--date', '2027-01-01', '--keys', report, '--tier', tier);
    expect(result.exitCode).toBe(0);
    return ['ro.vat.cash.ceiling', 'ro.vat.rate', 'ro.cash.limits'].filter((key) =>
      result.stdout.toString().includes(`${key}\t`),
    );
  };
  expect(listed('exact')).toEqual(['ro.vat.cash.ceiling']);
  expect(listed('table')).toEqual(['ro.vat.cash.ceiling', 'ro.vat.rate']);
  expect(listed('always')).toEqual(['ro.vat.cash.ceiling', 'ro.vat.rate', 'ro.cash.limits']);
  const exact = run(
    '--date',
    '2027-01-01',
    '--keys',
    report,
    '--tier',
    'exact',
    '--require-covered',
  );
  expect(exact.exitCode).toBe(0);

  const noExact = join(scratch, 'no-exact-keys.json');
  writeFileSync(noExact, JSON.stringify({ keys: [{ key: 'ro.vat.rate', tier: 'table' }] }));
  const empty = run(
    '--date',
    '2027-01-01',
    '--keys',
    noExact,
    '--tier',
    'exact',
    '--require-covered',
  );
  expect(empty.exitCode).toBe(1);
  expect(empty.stderr.toString()).toContain(`Empty key list: ${noExact} (tier exact)`);

  const plain = join(scratch, 'plain-for-tier.txt');
  writeFileSync(plain, 'ro.vat.rate\n');
  expect(run('--date', '2027-01-01', '--keys', plain, '--tier', 'exact').exitCode).toBe(2);
  expect(run('--date', '2027-01-01', '--keys', report, '--tier', 'recorded').exitCode).toBe(2);
  expect(run('--date', '2027-01-01', '--tier', 'exact').exitCode).toBe(2);
});

test('--require-covered refuses all empty key-list formats and names the file', () => {
  for (const [index, content] of ['', '# no keys\n', '[]', '{"keys":[]}'].entries()) {
    const file = join(scratch, `empty-${index}.txt`);
    writeFileSync(file, content);
    const result = run('--date', '2027-01-01', '--keys', file, '--require-covered');
    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toContain(file);
    expect(result.stderr.toString()).toContain('Empty key list');
    expect(run('--date', '2027-01-01', '--keys', file).exitCode).toBe(0);
  }
});
