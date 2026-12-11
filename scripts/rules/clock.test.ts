import { afterAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const scratch = mkdtempSync(join(tmpdir(), 'xfactura-clock-preload-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

test('clock preload sets Date.now() from XFACTURA_TEST_NOW', () => {
  const probe = join(scratch, 'probe.test.ts');
  writeFileSync(
    probe,
    `import { expect, test } from 'bun:test';
test('reads pinned clock', () => {
  expect(new Date(Date.now()).toISOString().slice(0, 10)).toBe('2027-01-04');
});
`,
  );
  const run = Bun.spawnSync({
    cmd: ['bun', 'test', '--preload', join(root, 'scripts/testing/clock.ts'), probe],
    cwd: root,
    env: { ...process.env, XFACTURA_TEST_NOW: '2027-01-04' },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  expect(run.exitCode).toBe(0);
});
