import { addDays, type LocalDate } from '../../time';
import type { InvoiceDocument } from '../../ubl/invoice-document';
import { addWorkingDays } from '../calendar';
import { taxPointOf } from '../treatments/invoices';

/** `ro.deadline.efactura`: the working days a transmission may take, and the day of the next month
 * an invoice must have been issued by (art. 319 alin. (16) of the Fiscal Code). */
export type EfacturaDeadlineRule = { workingDays: number; latestIssueDay: number };

export type EfacturaDeadline = {
  /** The last day to transmit the invoice. */
  due: LocalDate;
  /** The last day the invoice could be issued, when `due` counts from it because the invoice was
   * issued later; null when `due` counts from the issue. */
  latestIssue: LocalDate | null;
};

/**
 * The last day to transmit an issued invoice to RO e-Factura (OUG nr. 120/2021 art. 10 alin. (7),
 * art. 10^1 alin. (2^1)): the rule's working days from its issue, but no later than as many from
 * the last day it could be issued, the 15th of the month after the supply or the advance
 * (`taxPointOf`: BT-72, BT-7, else the issue). An invoice issued late is therefore late to
 * transmit as well. A credit note has no last day to be issued in alin. (16), so it counts from its
 * issue. An invoice without BT-72 and BT-7 says nothing about an earlier supply: it counts from its
 * issue too.
 */
export function efacturaDeadline(
  rule: EfacturaDeadlineRule,
  invoice: Pick<InvoiceDocument, 'documentType' | 'issueDate' | 'taxPointDate' | 'deliveryDate'>,
): EfacturaDeadline {
  const issued = invoice.issueDate as LocalDate;
  const fromIssue = addWorkingDays(issued, rule.workingDays);
  if (invoice.documentType === 'credit_note') return { due: fromIssue, latestIssue: null };
  const nextMonth = addDays(`${taxPointOf(invoice).slice(0, 7)}-28` as LocalDate, 4).slice(0, 7);
  const latestIssue = `${nextMonth}-${String(rule.latestIssueDay).padStart(2, '0')}` as LocalDate;
  if (issued <= latestIssue) return { due: fromIssue, latestIssue: null };
  return { due: addWorkingDays(latestIssue, rule.workingDays), latestIssue };
}
