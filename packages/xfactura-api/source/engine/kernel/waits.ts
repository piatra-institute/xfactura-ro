import { and, desc, eq } from 'drizzle-orm';
import { reasonLabels } from 'xfactura-core/bank/reasons';
import type { Transaction } from '../db/database';
import { audit } from '../db/schema';

/*
 * What the engine's last preparation (`books.prepare`) left waiting, and why, as its audit event
 * records it (`books.prepared`), so that the worklist says it beside the document or movement.
 */

export interface Waiting {
  /** `document:<id>`, `movement:<id>`, or a month-end subject. */
  subject: string;
  reasons: string[];
}

/** The subjects that waited at the last recorded preparation; undefined before any. */
export async function lastWaits(
  tx: Pick<Transaction, 'select'>,
  companyId: string,
): Promise<Waiting[] | undefined> {
  const [row] = await tx
    .select({ body: audit.body })
    .from(audit)
    .where(and(eq(audit.companyId, companyId), eq(audit.action, 'books.prepared')))
    .orderBy(desc(audit.seq))
    .limit(1);
  return row && ((JSON.parse(row.body) as { waiting?: Waiting[] }).waiting ?? []);
}

/** The reasons that say what a subject waits for; the others say what it was matched by. */
const awaited = [
  'pending_document',
  'partner_question',
  'spv',
  'payroll',
  'earlier_tax_payment',
  'authority',
];

/** What each waiting subject waits for, in Romanian, by subject. */
export async function waitMessages(tx: Pick<Transaction, 'select'>, companyId: string) {
  return new Map(
    ((await lastWaits(tx, companyId)) ?? []).flatMap(({ subject, reasons }) => {
      const reason = awaited.find((code) => reasons.includes(code));
      return reason ? [[subject, reasonLabels[reason]!] as const] : [];
    }),
  );
}
