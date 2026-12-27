import { and, asc, eq, lt } from 'drizzle-orm';
import { hashOf } from 'xfactura-core/hash';
import type { JsonValue } from 'xfactura-core/kernel';
import type { Transaction } from '../db/database';
import { dispositions } from '../db/schema';
import type { Finding } from './periods';

/*
 * Findings a close waits on a person for (`Finding.acknowledge`): something a company may
 * legitimately not have (a statement of a dormant account, the SPV read by the engine). The
 * worklist shows each as a warning a person disposes of with a reason (`work.dispose`), and the
 * close is blocked until such a disposition holds for the finding exactly as it stands: its
 * fingerprint is the worklist item's and hashes the facts it was about (`Finding.facts`), so a
 * finding that changes, or whose facts do, is asked again.
 */

/** A close finding as the worklist identifies and fingerprints it. */
export function findingItem(month: string, check: string, finding: Finding, repeat = 0) {
  // One a person acknowledges is told apart by its period, not by its place among the others: two
  // quarters under one close are confirmed one by one, and neither moves the other's.
  const about = finding.acknowledge ? `/${finding.period ?? month}` : '';
  const base = `${month}/${check}/${finding.code}${about}`;
  const details: { [key: string]: JsonValue } = {
    month,
    check,
    code: finding.code,
    ...(finding.period === undefined ? {} : { period: finding.period }),
    ...(finding.count === undefined ? {} : { count: finding.count }),
    ...(finding.items ? { items: finding.items.slice(0, 20) } : {}),
  };
  return {
    base,
    subject: { kind: 'finding', id: repeat ? `${base}/${repeat}` : base },
    details,
    ...(finding.facts === undefined ? {} : { facts: finding.facts }),
  };
}

/** The hash of a finding's facts, as a disposition of its worklist item keeps it (`Work.dispose`). */
const fingerprintOf = (month: string, check: string, finding: Finding) => {
  const { subject, details, facts } = findingItem(month, check, finding);
  return hashOf({
    kind: 'close.finding',
    subject,
    details,
    ...(facts === undefined ? {} : { facts }),
  });
};

/** Whether a finding is about an earlier open month, whose own check already lists it: a close
 * covers the empty months before it, so each later month's check meets their gaps again. One a
 * person confirms is asked by the close it belongs to, never by an empty month's. */
export function askedEarlier(finding: Finding, month: string, months: readonly string[]) {
  if (finding.acknowledge || !finding.period) return false;
  const [year, part] = finding.period.split('-') as [string, string];
  const last = part.startsWith('Q')
    ? `${year}-${String(Number(part.slice(1)) * 3).padStart(2, '0')}`
    : finding.period;
  return last < month && months.includes(last);
}

/** The latest disposition of a finding as it stands, or null. */
async function acknowledgementOf(
  tx: Transaction,
  companyId: string,
  month: string,
  check: string,
  finding: Finding,
) {
  const { subject } = findingItem(month, check, finding);
  const rows = await tx
    .select()
    .from(dispositions)
    .where(
      and(
        eq(dispositions.companyId, companyId),
        eq(dispositions.subjectKind, subject.kind),
        eq(dispositions.subjectId, subject.id),
        eq(dispositions.fingerprint, fingerprintOf(month, check, finding)),
      ),
    )
    .orderBy(asc(dispositions.createdAt));
  return rows.at(-1) ?? null;
}

/** Whether a person confirmed the finding as it stands under the close of a month before `month`. */
export async function confirmedBefore(
  tx: Transaction,
  companyId: string,
  month: string,
  check: string,
  finding: Finding,
) {
  const suffix = findingItem(month, check, finding).base.slice(month.length);
  const rows = await tx
    .select({ id: dispositions.subjectId, fingerprint: dispositions.fingerprint })
    .from(dispositions)
    .where(
      and(
        eq(dispositions.companyId, companyId),
        eq(dispositions.subjectKind, 'finding'),
        lt(dispositions.subjectId, month),
      ),
    );
  return rows.some(
    (row) =>
      row.id.endsWith(suffix) &&
      row.fingerprint === fingerprintOf(row.id.slice(0, month.length), check, finding),
  );
}

/** Whether a finding keeps its month from closing: it blocks, or nobody acknowledged it yet. */
export async function holdsClose(
  tx: Transaction,
  companyId: string,
  month: string,
  check: string,
  finding: Finding,
) {
  if (finding.severity === 'block') return true;
  return !!finding.acknowledge && !(await acknowledgementOf(tx, companyId, month, check, finding));
}

/**
 * A finding as the close's preview shows it: one that waits for an acknowledgement blocks and
 * says what to do; an acknowledged one is a warning with who confirmed it, when and why, which
 * the approver signs with the rest of the preview.
 */
export async function previewFinding(
  tx: Transaction,
  companyId: string,
  month: string,
  check: string,
  found: Finding,
): Promise<Finding> {
  const { facts: _facts, steps: _steps, ...finding } = found;
  if (!finding.acknowledge) return finding;
  const confirmed = await acknowledgementOf(tx, companyId, month, check, found);
  if (!confirmed)
    return {
      ...finding,
      severity: 'block',
      message: `${finding.message} Luna se închide după ce o persoană confirmă situația în lista de lucru, cu motivul; constatarea apare acolo după încheierea lunii.`,
    };
  return {
    ...finding,
    message: `${finding.message} Situație confirmată: „${confirmed.reason}”.`,
    acknowledgement: { by: confirmed.createdBy, reason: confirmed.reason, at: confirmed.createdAt },
  };
}
