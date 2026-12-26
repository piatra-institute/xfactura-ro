/**
 * The engine itself: the worker's sweeps, pauses and demotions are recorded in its name, so the
 * audit log never shows them as a person's. It is a user row without credentials (added by the
 * `earned_autonomy` migration) that no company may admit as a member (`inv:system_member`), so it
 * never approves, decides or creates a policy.
 */
export const SYSTEM_PRINCIPAL = 'system';

/** The treatments the engine prepares proposals of in its own name (`modules/preparation.ts`). */
export const preparedTreatments: readonly string[] = [
  'invoices.recognize',
  'receipts.recognize',
  'deferrals.defer',
  'bank.settle',
  'tax.pay',
  'payroll.recognize',
  'vat.settle',
  'tax.micro',
  'assets.depreciate',
  'deferrals.release',
];
/**
 * What the engine may do in its own name through the operations people and agents use: read the
 * worklist, propose or revise those treatments, ask people, take back its own questions and
 * proposals, and keep the note a month-end proposal cites. Nothing that approves, posts, answers or configures.
 */
export const systemOperations: ReadonlySet<string> = new Set([
  'work.list',
  'questions.ask',
  'questions.withdraw',
  'books.prepare.note',
  'proposals.withdraw',
  ...preparedTreatments.flatMap((id) => [`${id}.propose`, `${id}.revise`]),
]);
