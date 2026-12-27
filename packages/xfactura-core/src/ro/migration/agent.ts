import type { AgentDocumentType, AgentQuestion } from '../determinations/agent';

const proof = ['migration.reconcile', 'migration.activate.request'];

/** What the outgoing program, the bank and the state give for the proof. */
export const documentTypes: readonly AgentDocumentType[] = [
  {
    id: 'handover.trialBalance',
    title: 'Balanța de verificare la preluare',
    summary:
      "The outgoing program's trial balance at the cutover, every account with a balance, in its own chart.",
    evidenceFor: ['ledger.general.propose', ...proof],
  },
  {
    id: 'handover.openItems',
    title: 'Situația creanțelor și datoriilor pe documente',
    summary:
      'Receivables, payables, advances, accruals and loans at the cutover, by partner and document, in their currency and in lei.',
    evidenceFor: ['ledger.general.propose', ...proof],
  },
  {
    id: 'handover.bankStatement',
    title: 'Extrasul de cont și registrul de casă la preluare',
    summary:
      'Each bank account and cash desk at the cutover, with a document for every sum the books show on another day.',
    evidenceFor: ['bank.import', ...proof],
  },
  {
    id: 'handover.assetRegister',
    title: 'Registrul mijloacelor fixe la preluare',
    summary: 'Each card by inventory number, with its cost and accumulated depreciation.',
    evidenceFor: ['assets.takeover.propose', ...proof],
  },
  {
    id: 'handover.stockList',
    title: 'Lista stocurilor la preluare',
    summary:
      'Stock by warehouse and item, in quantity and value; a shop kept at retail price by its goods at sale price.',
    evidenceFor: ['stock.opening.propose', 'retail.opening.propose', ...proof],
  },
  {
    id: 'handover.notApplicable',
    title: 'Declarația administratorului că nu există solduri de un anumit fel',
    summary:
      'What shows that the company has no balance of a kind (no stock, no fixed assets); without it the section stays unproven.',
    evidenceFor: proof,
  },
];

/** The proof asks nothing of its own: a balance towards the state nobody itemized is asked by
 * `tax.opening`, and a difference is corrected in the opening entries, never explained away. */
export const questions: readonly AgentQuestion[] = [
  {
    kind: 'tax.opening',
    answeredBy: 'owner',
    evidence: ['tax.opening.reconciliation'],
    summary:
      'Which obligations and periods an opening balance towards the state is made of, before the taxes agree.',
  },
];

export const detectors = [
  {
    kind: 'taxaccount.unitemized',
    summary: 'An opening balance towards the state still to itemize: the taxes cannot agree yet.',
    next: [
      { operation: 'questions.ask', by: 'agent' },
      { operation: 'questions.answer', by: 'human' },
      { operation: 'tax.opening.propose', by: 'agent' },
    ],
  },
  {
    kind: 'action.awaitingDecision',
    summary:
      'An activation waits for a person to read its manifest and approve exactly its hash; the requester may not where duties are segregated.',
    next: [{ operation: 'actions.approve', by: 'human' }],
  },
] as const;

/** Every figure comes from the handover's evidence. */
export const templates: readonly string[] = [];
