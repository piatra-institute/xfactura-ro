import { describe, expect, test } from 'bun:test';
import { roRegister } from '../src/ro/register';
import { efacturaDeadline, type EfacturaDeadlineRule } from '../src/ro/retail';
import { RuleContext } from '../src/rules';
import type { LocalDate } from '../src/time';

const deadline = (
  issueDate: string,
  dates: { deliveryDate?: string; taxPointDate?: string } = {},
  documentType: 'invoice' | 'credit_note' = 'invoice',
): { due: string; latestIssue: string | null } =>
  efacturaDeadline(
    new RuleContext(roRegister(), 'preview').param<EfacturaDeadlineRule>(
      'ro.deadline.efactura',
      'invoice_issue_date',
      issueDate as LocalDate,
    ),
    { documentType, issueDate, taxPointDate: null, ...dates },
  );

describe('the RO e-Factura deadline (OUG nr. 120/2021 art. 10 alin. (7))', () => {
  test('five working days from an issue in time', () => {
    // Monday 12 October 2026 to Monday 19 October.
    expect(deadline('2026-10-12')).toEqual({ due: '2026-10-19', latestIssue: null });
    // Issued on the last day, Thursday 15 October, for a delivery of September.
    expect(deadline('2026-10-15', { deliveryDate: '2026-09-03' })).toEqual({
      due: '2026-10-22',
      latestIssue: null,
    });
  });

  test('issued late: five working days from the 15th of the month after the supply', () => {
    // A delivery of September could be invoiced until 15 October; the invoice is of 20 October.
    expect(deadline('2026-10-20', { deliveryDate: '2026-09-03' })).toEqual({
      due: '2026-10-22',
      latestIssue: '2026-10-15',
    });
    // Issued after that term as well: overdue from the first day.
    expect(deadline('2026-11-10', { deliveryDate: '2026-09-03' }).due).toBe('2026-10-22');
    // An advance collected in December, dated by BT-7: the 15th of January, over the year's end.
    expect(deadline('2027-01-25', { taxPointDate: '2026-12-20' })).toEqual({
      due: '2027-01-22',
      latestIssue: '2027-01-15',
    });
  });

  test('a credit note counts from its issue: alin. (16) gives it no last day', () => {
    expect(deadline('2026-10-20', { deliveryDate: '2026-08-03' }, 'credit_note')).toEqual({
      due: '2026-10-27',
      latestIssue: null,
    });
  });
});
