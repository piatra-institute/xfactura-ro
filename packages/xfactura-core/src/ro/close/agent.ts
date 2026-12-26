/*
 * What an agent needs to bring a month to its close (docs/ROADMAP.md, "agent-ready by
 * construction"): the worklist items the checks of missing work raise (`close.finding`, by its
 * code), what decides each and the steps that move it on. The checks need no document type,
 * question or template of their own: each names work another module does.
 */

/** A close finding about missing work, and how it holds the close. */
export interface AgentDetector {
  kind: 'close.finding';
  /** The finding's code (`details.code`). */
  code: string;
  /**
   * `block`: only the work itself resolves it. `acknowledge`: a person may confirm the company
   * does not have it, with a reason. `either`: it blocks, except in the cases the summary names,
   * which a person confirms. `none`: a warning that holds nothing.
   */
  holds: 'block' | 'acknowledge' | 'either' | 'none';
  summary: string;
  rules: readonly string[];
  next: readonly { operation: string; by: 'agent' | 'human' }[];
}

const propose = { operation: 'proposals.propose', by: 'agent' } as const;
const confirm = { operation: 'work.dispose', by: 'human' } as const;
/** An invoice's way into the books: what its open proposal waits for, else its own item. */
const book = [
  { operation: 'work.list', by: 'agent' },
  { operation: 'proposals.get', by: 'agent' },
  { operation: 'proposals.approve', by: 'human' },
  { operation: 'ledger.post', by: 'agent' },
] as const;

export const detectors: readonly AgentDetector[] = [
  {
    kind: 'close.finding',
    code: 'EFACTURA_UNBOOKED',
    holds: 'block',
    summary:
      'Electronic invoices dated in the months the close settles, received or issued, that no posted entry books. The message says what the open proposal of each waits for, and the steps name it. Book each; one that needs no booking is set aside by a person on its own `document.unproposed` item.',
    rules: ['OUG120/2021-A'],
    next: book,
  },
  {
    kind: 'close.finding',
    code: 'INVOICE_UNBOOKED',
    holds: 'none',
    summary:
      'Invoices known only from a PDF, a photo or another program, dated in the months the close settles, that no posted entry books. Check the SPV for the electronic original, then book each or have a person set it aside.',
    rules: ['OUG120/2021-A'],
    next: book,
  },
  {
    kind: 'close.finding',
    code: 'SPV_NEVER_SYNCED',
    holds: 'either',
    summary:
      "The SPV inbox was never read by the engine, so received invoices may be missing. It blocks while the company is connected and ANAF still lists some of the month's messages; otherwise a person confirms how the invoices were checked.",
    rules: ['OUG120/2021-A'],
    next: [
      { operation: 'spv.sync', by: 'agent' },
      { operation: 'spv.connect.start', by: 'human' },
      confirm,
    ],
  },
  {
    kind: 'close.finding',
    code: 'SPV_COVERAGE_GAP',
    holds: 'either',
    summary:
      'Days of the months the close settles that no reading of the SPV covers. Those ANAF still lists (the last 60 days) block until `spv.sync` reads them; for older ones a person confirms how the invoices were checked.',
    rules: ['OUG120/2021-A'],
    next: [{ operation: 'spv.sync', by: 'agent' }, confirm],
  },
  {
    kind: 'close.finding',
    code: 'STATEMENT_MISSING',
    holds: 'either',
    summary:
      'Days of a bank account no imported statement covers. It blocks, one finding per account, when the books move the account on those days; a person confirms, once for all the quiet accounts, that they had no movements.',
    rules: [],
    next: [
      { operation: 'bank.import', by: 'agent' },
      { operation: 'bank.importCsv', by: 'agent' },
      { operation: 'bank.recordStatement', by: 'agent' },
      confirm,
    ],
  },
  {
    kind: 'close.finding',
    code: 'BANK_ACCOUNT_UNREGISTERED',
    holds: 'none',
    summary:
      'Entries on 5121 or 5124 with no bank account registered for the ledger account: no statement can be asked for.',
    rules: [],
    next: [{ operation: 'treasury.createAccount', by: 'human' }],
  },
  {
    kind: 'close.finding',
    code: 'PAYROLL_MISSING',
    holds: 'block',
    summary:
      'Contracts in force in a month that its posted payroll leaves out, or a month with contracts and no posted payroll. A contract the latest prepared run computes to nothing, without issues (unpaid leave, a suspension), is answered by that run. When the register lacks a rule the pay needs, the message names it.',
    rules: [],
    next: [{ operation: 'payroll.runs.prepare', by: 'agent' }, propose],
  },
  {
    kind: 'close.finding',
    code: 'VAT_UNSETTLED',
    holds: 'either',
    summary:
      "A VAT period that ended with 4426 and 4427 not closed into 4423 or 4424 (`vat.settle`, with the next `round` when entries reached a period already settled). A period that is not the company's own (cut short by a change of the tax period, or booked before the period was recorded), which `vat.settle` refuses and no return declares, is confirmed by a person.",
    rules: [],
    next: [propose, confirm],
  },
  {
    kind: 'close.finding',
    code: 'INCOME_TAX_UNKNOWN',
    holds: 'none',
    summary:
      'A quarter with revenue and no `income_tax` fact in force: nothing says which quarterly tax to ask for.',
    rules: [],
    next: [{ operation: 'profile.record', by: 'human' }],
  },
  {
    kind: 'close.finding',
    code: 'MICRO_TAX_MISSING',
    holds: 'either',
    summary:
      "A micro-enterprise's quarter with a tax by its base and no `tax.micro` posted. A person's own notes that already hold that tax settle it. When all the revenue could leave the base under art. 53 alin. (1), a person may confirm that the tax is zero, or that a note holding less than the whole base's tax is right.",
    rules: ['ro.micro.rate', 'ANAF/Cod-fiscal-consolidat:art.53'],
    next: [propose, confirm],
  },
  {
    kind: 'close.finding',
    code: 'PROFIT_TAX_MISSING',
    holds: 'either',
    summary:
      "A profit payer's first, second or third quarter without `tax.profit` posted for it, for a later quarter or for the year. Under the annual system with advance payments, which the engine does not compute, a person confirms.",
    rules: [],
    next: [propose, confirm],
  },
  {
    kind: 'close.finding',
    code: 'PROFIT_TAX_OTHER_YEAR',
    holds: 'none',
    summary:
      "The end of one of the first three quarters of a profit payer's year that is not the calendar's, which `tax.profit` does not compute.",
    rules: [],
    next: [],
  },
  {
    kind: 'close.finding',
    code: 'DEPRECIATION_MISSING',
    holds: 'block',
    summary:
      "A month's depreciation due by the fixed-asset register and not posted, or posted before an asset was entered: its entries are reversed (`ledger.reverse`), the latest first, and booked again. Land (2111) is not depreciated.",
    rules: ['OMFP1802/2014:pct.238'],
    next: [propose],
  },
];
