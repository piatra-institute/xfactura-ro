import { lstat, readFile } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { z } from 'zod';

/** A refusal of the month driver or its command, by code only. */
export class MonthError extends Error {
  constructor(public readonly code: string) {
    super(code);
  }
}

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

/** The VAT category of SAGA's 0% lines: outside the scope of VAT (`O`) or exempt (`E`). */
const zeroCategory = z.enum(['O', 'E']);
/** A direction's category of SAGA's 0% lines: one for all of them, or one by the line's account
 * (an account, or a prefix of accounts: the longest that begins the line's account), with
 * `default` for the accounts none names. */
const zeroRateChoice = z.union([
  zeroCategory,
  z.strictObject({
    default: zeroCategory.optional(),
    byAccount: z.record(z.string().regex(/^\d{1,6}(\.[A-Za-z0-9_-]{1,24})*$/), zeroCategory),
  }),
]);
export type ZeroRateChoice = z.infer<typeof zeroRateChoice>;

/**
 * What a person states for one month's run, in a file under `.private/`: what the SAGA dump does
 * not hold (the company's VAT registration, which IBAN each bank account is) and what the driver
 * cannot read in it (whether SAGA's 0% lines are outside the scope of VAT or exempt, and what a
 * purchase of `TIP` `C` is). The driver records which of them it used.
 */
export const monthAssumptionsSchema = z.strictObject({
  schemaVersion: z.literal(1),
  /** Who states them: the owner, or the orchestrator acting for the owner in this lab. */
  statedBy: z.string().trim().min(1).max(100),
  /** The company whose dump it is, when its SOCIET table does not say it; stated as well, it
   * must agree with SOCIET. */
  company: z
    .strictObject({
      name: z.string().trim().min(2).max(200),
      cui: z.string().regex(/^\d{2,10}$/),
    })
    .optional(),
  /** The company's VAT registration, recorded as profile facts from `from`; an axis left out is
   * left for the engine to ask. */
  vat: z
    .strictObject({
      status: z.enum(['non_vat', 'normal_vat']).optional(),
      period: z.enum(['monthly', 'quarterly']).optional(),
      cash: z.enum(['no', 'yes']).optional(),
      /** The first day the facts hold; the first day of the month's year when left out. */
      from: date.optional(),
    })
    .default({}),
  /** The VAT category of SAGA's 0% lines, per direction: outside the scope of VAT (`O`) or
   * exempt (`E`), for every line or by its account. A 0% line it gives no category is a
   * question. */
  zeroRate: z
    .strictObject({
      purchase: zeroRateChoice.optional(),
      sale: zeroRateChoice.optional(),
    })
    .default({}),
  /** What a purchase of SAGA `TIP` `C` is: an invoice, or a fiscal receipt (bon fiscal). */
  tipC: z.enum(['invoice', 'receipt']).default('invoice'),
  /** How a partner whose unpaid invoices exceed its filed balance opens. Unstated, at the balance
   * alone, its invoices without items (`OPENING_PARTNER_CONFLICT`); `oldest-first`, with items
   * for its newest invoices the balance covers, the payments read as having paid the oldest. */
  openingImputation: z.enum(['oldest-first']).optional(),
  /** Which of SOCIET's IBANs (`C1`, `C2`) each bank account of the chart (5121 or an analytic
   * of it) is; an account left out has no statement. */
  banks: z
    .record(z.string().regex(/^5121(\.[A-Z0-9_-]{1,24})?$/), z.enum(['C1', 'C2']))
    .default({}),
});
export type MonthAssumptions = z.infer<typeof monthAssumptionsSchema>;

/** The assumptions of a run given none: every unknown stays unknown, and `TIP` `C` is an
 * invoice. */
export const noAssumptions = (): MonthAssumptions =>
  monthAssumptionsSchema.parse({
    schemaVersion: 1,
    statedBy: 'default',
  });

const inside = (root: string, path: string) => {
  const part = relative(root, path);
  return part !== '' && part !== '..' && !part.startsWith(`..${sep}`) && !isAbsolute(part);
};

/** A month assumptions file, which must lie under `.private`. */
export async function readMonthAssumptions(
  path: string,
  privateRoot: string,
): Promise<MonthAssumptions> {
  const target = resolve(path);
  if (!inside(resolve(privateRoot), target))
    throw new MonthError('ASSUMPTION_FILE_OUTSIDE_PRIVATE');
  let content: string;
  try {
    const info = await lstat(target);
    if (!info.isFile() || info.isSymbolicLink()) throw new MonthError('ASSUMPTION_FILE_UNSAFE');
    content = await readFile(target, 'utf8');
  } catch (error) {
    if (error instanceof MonthError) throw error;
    throw new MonthError('ASSUMPTION_FILE_UNREADABLE');
  }
  let value: unknown;
  try {
    value = JSON.parse(content);
  } catch {
    throw new MonthError('ASSUMPTION_JSON');
  }
  const parsed = monthAssumptionsSchema.safeParse(value);
  if (!parsed.success) throw new MonthError('ASSUMPTION_SCHEMA');
  return parsed.data;
}
