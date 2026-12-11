// The static checks of operation-keys.json. The observed proof that it holds every key the engine
// reads runs in the integration lane: scripts/testing/operation-keys.integration.test.ts.
import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import tableJson from './operation-keys.json';
import {
  deriveOperationKeys,
  formatOperationKeys,
  type OperationKeys,
} from './derive-operation-keys';

const table = tableJson as OperationKeys;
const derived = deriveOperationKeys();

test('checked-in operation keys cover the code-derived closure', () => {
  for (const [kind, keys] of Object.entries(derived.forms)) {
    expect(table.forms[kind], kind).toBeDefined();
    for (const key of keys) expect(table.forms[kind], `${kind}: ${key}`).toContain(key);
  }
  for (const [operation, row] of Object.entries(derived.operations)) {
    expect(table.operations[operation]?.evidence, operation).toBe(row.evidence);
    for (const key of row.keys)
      expect(table.operations[operation]?.keys, `${operation}: ${key}`).toContain(key);
  }
});

test('the checked-in table is byte for byte what derive-operation-keys.ts writes', async () => {
  expect(readFileSync(path.join(import.meta.dir, 'operation-keys.json'), 'utf8')).toBe(
    await formatOperationKeys(derived),
  );
});
