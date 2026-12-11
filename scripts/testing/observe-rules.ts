// Test-only adapter: inject the register observer into existing synthetic scenarios without
// changing production modules or their fixtures. Each command keeps its own async read set.
import { afterAll } from 'bun:test';
import { AsyncLocalStorage } from 'node:async_hooks';
import { writeFileSync } from 'node:fs';
import { ParameterRegister } from '../../packages/xfactura-core/src/rules';
import { roRegister } from '../../packages/xfactura-core/src/ro/register';

export interface Observation {
  calls: number;
  succeeded: number;
  /** Every key read during the invocations. */
  keys: string[];
  /** The keys a completed invocation read that no proposal it returned records, as a version it
   * used or as a rule gap among its issues: what only the operation table can report. */
  unrecorded: string[];
  /** The keys read by invocations that were refused: rolled back, so recorded nowhere. */
  refused: string[];
}
const context = new AsyncLocalStorage<Set<string>>();
const observations: Record<string, Observation> = {};
const versionKeys = new Map<string, string>();
const merge = (list: readonly string[], more: Iterable<string>) =>
  [...new Set([...list, ...more])].sort();
const observation = (name: string) =>
  (observations[name] ??= { calls: 0, succeeded: 0, keys: [], unrecorded: [], refused: [] });
/** Reads no observed invocation encloses: a module called directly, a job or a consumer. */
export const outsideInvocations = '(outside an invocation)';
export function observedRegister(register = roRegister()) {
  for (const version of register.versions) versionKeys.set(version.id, version.key);
  return new ParameterRegister(
    register.keys().map((key) => register.definition(key)),
    register.versions,
    {
      onRead: (key) => {
        const reads = context.getStore();
        if (reads) reads.add(key);
        else {
          const row = observation(outsideInvocations);
          row.keys = merge(row.keys, [key]);
          row.unrecorded = merge(row.unrecorded, [key]);
        }
      },
    },
  );
}
/** The keys the proposals in a result record (`rules.used` and RULE_GAP issues); null if the
 * result holds no proposal. */
function recordedKeys(value: unknown): Set<string> | null {
  const keys = new Set<string>();
  let proposals = 0;
  const visit = (item: unknown): void => {
    if (!item || typeof item !== 'object') return;
    if (Array.isArray(item)) return item.forEach(visit);
    const row = item as Record<string, unknown>;
    const rules = row.rules as { used?: unknown } | undefined;
    if (rules && Array.isArray(rules.used) && Array.isArray(row.issues)) {
      proposals++;
      for (const use of rules.used as { id?: unknown }[])
        if (typeof use?.id === 'string') keys.add(versionKeys.get(use.id) ?? use.id.split('/')[0]!);
      for (const issue of row.issues as { code?: unknown; details?: { key?: unknown } }[])
        if (issue?.code === 'RULE_GAP' && typeof issue.details?.key === 'string')
          keys.add(issue.details.key);
    }
    Object.values(row).forEach(visit);
  };
  visit(value);
  return proposals ? keys : null;
}
export async function observeInvoke<T>(
  run: () => Promise<T>,
  operation: string,
  input: unknown,
): Promise<T> {
  const form =
    operation === 'declarations.prepare' && input && typeof input === 'object' && 'kind' in input
      ? String(input.kind)
      : undefined;
  const reads = new Set<string>();
  const row = observation(form ? `form:${form}` : operation);
  row.calls++;
  let result: T;
  try {
    result = await context.run(reads, run);
  } catch (error) {
    row.keys = merge(row.keys, reads);
    row.refused = merge(row.refused, reads);
    throw error;
  }
  row.succeeded++;
  const recorded = recordedKeys(result);
  row.keys = merge(row.keys, reads);
  row.unrecorded = merge(
    row.unrecorded,
    [...reads].filter((key) => !recorded?.has(key)),
  );
  return result;
}
/** A run of the worker (a projector, a job), under its name. It stores no rule it read, so every
 * read is unrecorded: only its table row (always included) reports them. */
export async function observeRun<T>(name: string, run: () => Promise<T>): Promise<T> {
  const reads = new Set<string>();
  const row = observation(name);
  row.calls++;
  try {
    const result = await context.run(reads, run);
    row.succeeded++;
    return result;
  } finally {
    row.keys = merge(row.keys, reads);
    row.unrecorded = merge(row.unrecorded, reads);
  }
}
afterAll(() => {
  if (process.env.XFACTURA_RULE_READS)
    writeFileSync(process.env.XFACTURA_RULE_READS, JSON.stringify(observations));
});
