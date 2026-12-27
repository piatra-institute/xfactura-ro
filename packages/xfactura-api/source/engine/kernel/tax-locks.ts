import { and, desc, eq } from 'drizzle-orm';
import type { Transaction } from '../db/database';
import { artifacts, taxPeriodEvents } from '../db/schema';

/**
 * Whether the returns of a kind left a tax period locked, and the number its next event takes. A
 * D300 and a D301 share the tax and the month, and each one locks and opens it for itself: an event
 * is of the kind of the return it names. `not` reads the returns of every other kind, as the
 * trigger `tax_period_locked` does.
 */
export async function taxPeriodLock(
  tx: Transaction,
  companyId: string,
  { tax, period, ...of }: { tax: string; period: string } & ({ kind: string } | { not: string }),
) {
  const events = await tx
    .select({ seq: taxPeriodEvents.seq, event: taxPeriodEvents.kind, of: artifacts.kind })
    .from(taxPeriodEvents)
    .innerJoin(
      artifacts,
      and(
        eq(artifacts.companyId, taxPeriodEvents.companyId),
        eq(artifacts.id, taxPeriodEvents.reference),
      ),
    )
    .where(
      and(
        eq(taxPeriodEvents.companyId, companyId),
        eq(taxPeriodEvents.tax, tax),
        eq(taxPeriodEvents.period, period),
      ),
    )
    .orderBy(desc(taxPeriodEvents.seq));
  return {
    locked:
      events.find(({ of: kind }) => ('kind' in of ? kind === of.kind : kind !== of.not))?.event ===
      'lock',
    next: (events[0]?.seq ?? 0) + 1,
  };
}
