import { afterAll, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { returnLayouts } from '../../packages/xfactura-core/src/ro/declarations/formats';
import { endMarker, renderFormats, startMarker } from './formats';

/** U+2014, which no generated text may hold. */
const emDash = String.fromCharCode(0x2014);

const root = fileURLToPath(new URL('../../', import.meta.url));
const scratch = mkdtempSync(join(tmpdir(), 'xfactura-formats-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const run = (...args: string[]) =>
  Bun.spawnSync({
    cmd: [process.execPath, 'scripts/rules/formats.ts', ...args],
    cwd: root,
    stdout: 'pipe',
    stderr: 'pipe',
  });

test('the committed table of return layouts matches the registry', () => {
  const result = run('--check', 'docs/ROLLOVER.md');
  expect(result.stderr.toString()).toContain('Formats table matches');
  expect(result.exitCode).toBe(0);
});

test('check detects a changed table without writing; regeneration restores it and is idempotent', () => {
  const original = readFileSync(join(root, 'docs/ROLLOVER.md'), 'utf8');
  // A layout claimed verified a year further than the registry says.
  const stale = original.replace(
    '| D300 | mfp:anaf:dgti:d300:declaratie:v12 | structure 12.0.0, form D300_A12.0.2 | 2026-01 | 2026-12 |',
    '| D300 | mfp:anaf:dgti:d300:declaratie:v12 | structure 12.0.0, form D300_A12.0.2 | 2026-01 | 2027-12 |',
  );
  expect(stale).not.toBe(original);
  const file = join(scratch, 'rollover.md');
  writeFileSync(file, stale);
  const check = run('--check', file);
  expect(check.exitCode).toBe(1);
  expect(check.stderr.toString()).toContain('Formats table differs');
  expect(readFileSync(file, 'utf8')).toBe(stale);
  for (let i = 0; i < 2; i++) {
    const write = run('--write', file);
    expect(write.exitCode).toBe(0);
    expect(readFileSync(file, 'utf8')).toBe(original);
    expect(original).toContain(write.stdout.toString().trimEnd());
  }
  // The rollover table's markers are not the formats table's: neither erases the other.
  expect(original.indexOf(startMarker)).toBeGreaterThan(original.indexOf('<!-- rollover:end -->'));
  expect(run('--check', file, '--write', file).exitCode).toBe(2);
  const bare = join(scratch, 'no-markers.md');
  writeFileSync(bare, 'No markers');
  expect(run('--write', bare).exitCode).toBe(2);
  expect(readFileSync(bare, 'utf8')).toBe('No markers');
});

test('the table has a row per layout, no em dash, and a dot for an empty cell', () => {
  const table = renderFormats();
  expect(table.trimEnd().split('\n')).toHaveLength(returnLayouts.length + 2);
  expect(table).not.toContain(emDash);
  const [layout] = returnLayouts;
  expect(
    renderFormats([{ ...layout!, basis: '' }])
      .trimEnd()
      .split('\n')[2],
  ).toEndWith('| · |');
  expect(startMarker).not.toBe(endMarker);
});

test('every kit a layout rests on is the one pinned in sources.json, with the same hash', () => {
  const sources = (
    JSON.parse(readFileSync(join(root, 'scripts/validators/sources.json'), 'utf8')) as {
      sources: { name: string; url: string; sha256: string }[];
    }
  ).sources;
  for (const layout of returnLayouts) {
    const evidence = layout.evidence;
    if (!('kit' in evidence)) continue;
    const pinned = sources.find((source) => source.url.endsWith(`/${evidence.kit}`));
    expect([layout.kind, layout.from, pinned?.name, pinned?.sha256]).toEqual([
      layout.kind,
      layout.from,
      evidence.source,
      evidence.sha256,
    ]);
    // A structure cited beside the kit is ANAF's for the same return, under .sources/.
    if (evidence.structure)
      expect([layout.kind, evidence.structure]).toEqual([
        layout.kind,
        expect.stringMatching(
          new RegExp(`^\\.sources/ANAF_${layout.kind}/structura_${layout.kind}_\\w+\\.pdf$`),
        ),
      ]);
  }
});
