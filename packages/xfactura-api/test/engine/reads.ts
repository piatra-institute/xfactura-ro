import type { Actor } from '../../source/engine/kernel/commands';
import type { Scenario } from './scenario';

/** Everything a read operation gives this actor, refusals too: each with the inputs a year, a
 * period or nothing at all can fill. */
export async function everything(s: Scenario, actor: Actor) {
  const years = (await s.list<{ id: string; from: string }>(s.owner, 'years.list')).sort((a, b) =>
    a.from.localeCompare(b.from),
  );
  const inputs = [
    {},
    { year: 2025 },
    { year: 2026 },
    { period: '2025' },
    { limit: 200 },
    ...years.map(({ id }) => ({ financialYearId: id })),
    { from: '2025-01', to: '2026-12', today: '2026-06-20' },
    // What the reader gives does not bring back what was stated.
    { year: 2025, otherIncome: { amount: '0', evidenceId: null } },
    { year: 2025, casIncome: '0' },
    { year: 2025, casIncome: '1.00' },
    { year: 2025, otherStatus: { salaries: true, pension: true } },
  ];
  const certificate = (
    await s.list<{ id: string; filename: string }>(s.owner, 'evidence.list', {})
  ).find(({ filename }) => filename.startsWith('certificat'))!.id;
  const given = JSON.parse(
    JSON.stringify(inputs).replaceAll('"evidenceId":null', `"evidenceId":"${certificate}"`),
  ) as unknown[];
  const read: Record<string, unknown[]> = {};
  for (const operation of s.engine.operations.all()) {
    if (operation.effect !== 'read') continue;
    for (const input of given) {
      if (!operation.input.safeParse(input).success) continue;
      let result: unknown;
      try {
        // The whole worklist: how much of it a page holds depends on the time it took.
        result =
          operation.id === 'work.list'
            ? await s.work(actor, input as Record<string, unknown>)
            : await s.invoke(actor, operation.id, input);
        // Its counts of the worklist are cut short by the same clock.
        if (operation.id === 'company.summary') result = { ...(result as object), work: null };
      } catch (error) {
        result = await s.refused(Promise.reject(error));
      }
      (read[operation.id] ??= []).push({ input, result });
    }
  }
  return read;
}

/** The same without what differs between two companies: ids, hashes and the clock. */
export const plain = (read: unknown) => {
  const ids = new Map<string, string>();
  return JSON.stringify(read, null, 1)
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, (id) => {
      if (!ids.has(id)) ids.set(id, `id-${ids.size}`);
      return ids.get(id)!;
    })
    .replace(/\b[0-9a-f]{64}\b/g, 'hash')
    .replace(/-[0-9a-f]{8}@example/g, '@example')
    .replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, 'now');
};

/** A read as text, without its random identifiers (ids, hashes, fingerprints), whose digits may spell
 * an amount by chance: for a check that it shows none. Everything else stays. */
export const withoutRandomIds = (read: unknown) =>
  JSON.stringify(read).replace(
    /(?<!\w)(?:[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}|[0-9a-f]{64})(?!\w)/g,
    'id',
  );
