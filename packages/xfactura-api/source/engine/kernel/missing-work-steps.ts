import type { Finding } from './periods';
import type { WorkStep } from './work';

/*
 * The steps that move on what a month's close found missing (`modules/missing-work.ts`), by the
 * finding's code. What only a person knows (the tax authority as a partner, the evidence, the
 * amounts not taxed) stays out of the hint: the operation asks for it.
 */

const agent = (operation: string, inputHint: WorkStep['inputHint'] = {}): WorkStep => ({
  operation,
  by: 'agent',
  inputHint,
});
const propose = (treatment: string, input: WorkStep['inputHint'] = {}) =>
  agent('proposals.propose', { treatment, input });

/** The steps of an invoice's booking: what an open proposal waits for, and the invoices' own
 * items, each with the treatment that books it, while one has none. */
const bookInvoices = (_month: string, { steps }: Finding): WorkStep[] => {
  const open = (steps?.proposals ?? []).slice(0, 5);
  return [
    ...open.map(({ id, version, effectHash, state }): WorkStep => {
      if (state === 'blocked' || !effectHash) return agent('proposals.get', { id, recheck: true });
      const named = { proposalId: id, version, effectHash };
      return state === 'approved'
        ? agent('ledger.post', named)
        : { operation: 'proposals.approve', by: 'human', inputHint: named };
    }),
    ...(open.length && !steps?.unproposed
      ? []
      : [agent('work.list', { kinds: ['document.unproposed'] })]),
  ];
};
const connect: WorkStep = { operation: 'spv.connect.start', by: 'human', inputHint: {} };

export const missingWorkSteps: Record<string, (month: string, finding: Finding) => WorkStep[]> = {
  EFACTURA_UNBOOKED: bookInvoices,
  INVOICE_UNBOOKED: bookInvoices,
  SPV_NEVER_SYNCED: () => [agent('spv.sync'), connect],
  // Days ANAF no longer lists cannot be read any more: a person answers for them.
  SPV_COVERAGE_GAP: (_month, { acknowledge }) => (acknowledge ? [] : [agent('spv.sync')]),
  STATEMENT_MISSING: () => [
    agent('bank.import'),
    agent('bank.importCsv'),
    agent('bank.recordStatement'),
  ],
  BANK_ACCOUNT_UNREGISTERED: (_month, { items }) => [
    {
      operation: 'treasury.createAccount',
      by: 'human',
      inputHint: { kind: 'bank', ...(items?.[0] ? { ledgerAccount: items[0] } : {}) },
    },
  ],
  PAYROLL_MISSING: (month, { period = month }) => [
    agent('payroll.runs.prepare', { month: period }),
    propose('payroll.recognize', { month: period }),
  ],
  // `vat.settle` refuses a period that is not the company's own.
  VAT_UNSETTLED: (month, { period = month, acknowledge, steps }) =>
    acknowledge
      ? []
      : [propose('vat.settle', { period, ...(steps?.round ? { round: steps.round } : {}) })],
  INCOME_TAX_UNKNOWN: () => [
    { operation: 'profile.record', by: 'human', inputHint: { axis: 'income_tax' } },
  ],
  MICRO_TAX_MISSING: (month, { period = month }) => [propose('tax.micro', { quarter: period })],
  PROFIT_TAX_MISSING: (month, { period = month }) => [propose('tax.profit', { period })],
  // No operation computes these quarters.
  PROFIT_TAX_OTHER_YEAR: () => [],
  DEPRECIATION_MISSING: (month, { period = month, steps }) => [
    ...(steps?.reverse ?? []).slice(0, 5).map((entryId) => propose('ledger.reverse', { entryId })),
    propose('assets.depreciate', { month: steps?.again ?? period }),
  ],
};
