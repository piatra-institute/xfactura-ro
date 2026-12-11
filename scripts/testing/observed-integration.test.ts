// Load the existing integration file after installing the test-only dependency injection.
// Bun links ordinary test-file imports before preload onLoad hooks can transform them.
import { test } from 'bun:test';
import path from 'node:path';

const file = process.env.XFACTURA_RULE_CASE;
if (file === undefined)
  test.skip('run by scripts/testing/operation-keys.integration.test.ts, which names the case', () => {});
else {
  if (!/^[a-z0-9-]+$/.test(file)) throw new Error(`Invalid XFACTURA_RULE_CASE: ${file}`);
  // The observer first, so its reads are written even for a file that builds no scenario.
  await import('./observe-rules');
  await import('./observe-rules-preload');
  await import(
    path.resolve(
      import.meta.dir,
      `../../packages/xfactura-api/test/engine/${file}.integration.test.ts`,
    )
  );
}
