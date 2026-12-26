import { and, asc, eq } from 'drizzle-orm';
import { requireCondition } from 'xfactura-core/errors';
import { familyEmployerMessage, type EntityForm } from 'xfactura-core/ro/entity';
import type { EmployeeCaps } from 'xfactura-core/ro/pit';
import { RuleGapError, type RuleContext } from 'xfactura-core/rules';
import type { LocalDate } from 'xfactura-core/time';
import type { Transaction } from '../db/database';
import { employmentTerms } from '../db/schema';

export type Rules = (tx: Transaction, companyId: string) => Promise<RuleContext>;

/** The days an employment contract runs, its last day null while it is open. */
export interface ContractDays {
  contractId: string | null;
  employeeId: string;
  startDate: string;
  endDate: string | null;
}

export const runsOn = (row: Pick<ContractDays, 'startDate' | 'endDate'>, day: string) =>
  row.startDate <= day && (!row.endDate || row.endDate >= day);

/** The employment contracts as last recorded. */
export async function employmentContracts(tx: Transaction, companyId: string) {
  const latest = new Map<string, ContractDays>();
  for (const row of await tx
    .select()
    .from(employmentTerms)
    .where(and(eq(employmentTerms.companyId, companyId), eq(employmentTerms.kind, 'employment')))
    .orderBy(asc(employmentTerms.seq)))
    latest.set(row.contractId, row);
  return [...latest.values()];
}

/**
 * A PFA employs at most 3 people at once, an II at most 8, an IF nobody (OUG nr. 44/2008 art. 17
 * alin. (1), art. 24 alin. (2), art. 28 alin. (4)): refused when any of the days given would have
 * more. People are counted, not contracts. `at` is the day whose rule applies.
 */
export async function requireHeadcount(
  tx: Transaction,
  companyId: string,
  rules: Rules,
  at: string,
  contracts: readonly ContractDays[],
  days: readonly string[],
  formOn: (day: string) => EntityForm,
) {
  const counted = days
    .map((day) => ({
      day,
      form: formOn(day),
      people: new Set(contracts.filter((row) => runsOn(row, day)).map((row) => row.employeeId))
        .size,
    }))
    .filter((item) => item.form !== 'srl' && item.people > 0);
  if (!counted.length) return;
  requireCondition(
    counted.every((item) => item.form !== 'if'),
    'EMPLOYEES_FORM',
    familyEmployerMessage,
    422,
  );
  let caps: EmployeeCaps;
  try {
    caps = (await rules(tx, companyId)).param<EmployeeCaps>(
      'ro.entity.employees',
      'payroll_month_start',
      at as LocalDate,
    );
  } catch (error) {
    if (!(error instanceof RuleGapError)) throw error;
    return requireCondition(false, 'RULE_GAP', error.message, 422, { ...error.gap });
  }
  for (const { day, form, people } of counted)
    requireCondition(
      form === 'srl' || people <= caps[form],
      'EMPLOYEES_CAP',
      form === 'pfa'
        ? `O PFA poate avea cel mult ${caps.pfa} salariați (OUG nr. 44/2008 art. 17 alin. (1)); la ${day} ar avea ${people}.`
        : `O întreprindere individuală poate avea cel mult ${caps.ii} salariați (OUG nr. 44/2008 art. 24 alin. (2)); la ${day} ar avea ${people}.`,
      422,
    );
}
