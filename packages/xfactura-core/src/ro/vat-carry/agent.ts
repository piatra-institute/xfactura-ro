import type { AgentDocumentType, AgentQuestion } from '../determinations/agent';

export const documentTypes: readonly AgentDocumentType[] = [
  {
    id: 'vat.opening.reconciliation',
    title: 'Situația de preluare a TVA neexigibile',
    summary:
      'Reconciles the opening trial balance to the unpaid invoice register, prior settlements, historical VAT status and original deductible VAT by rate. Separately identifies and explains any unsupported 4428 balance.',
    evidenceFor: ['vat.status', 'vat.cash', 'vat.period', 'vat.carryDeferred.propose'],
  },
  {
    id: 'invoice.issued',
    title: 'Factură emisă cu TVA la încasare',
    summary: 'Recorded original customer invoice supporting the receivable carried in.',
    evidenceFor: ['invoices.import', 'vat.carryDeferred.propose'],
  },
  {
    id: 'invoice.received',
    title: 'Factură primită cu TVA la încasare',
    summary: 'Recorded original supplier invoice supporting the payable carried in.',
    evidenceFor: ['invoices.import', 'vat.carryDeferred.propose'],
  },
  {
    id: 'creditNote.issued',
    title: 'Notă de credit emisă înainte de deschidere',
    summary: 'Recorded credit note reducing the original customer invoice before opening.',
    evidenceFor: ['invoices.import', 'vat.carryDeferred.propose'],
  },
  {
    id: 'creditNote.received',
    title: 'Notă de credit primită înainte de deschidere',
    summary: 'Recorded credit note reducing the original supplier invoice before opening.',
    evidenceFor: ['invoices.import', 'vat.carryDeferred.propose'],
  },
];

export const questions: readonly AgentQuestion[] = [
  {
    kind: 'profile.fact',
    answeredBy: 'owner',
    evidence: ['vat.opening.reconciliation'],
    summary:
      'Supply the historical vat.status, vat.cash and vat.period facts and the VAT period in force at opening.',
  },
];

export const detectors = [
  {
    kind: 'question.needed',
    summary: 'VAT_CARRY_PROFILE identifies a profile fact missing from a carry proposal.',
    next: [
      { operation: 'questions.ask', by: 'agent' },
      { operation: 'questions.answer', by: 'human' },
      { operation: 'vat.carryDeferred.revise', by: 'agent' },
    ],
  },
  {
    kind: 'close.finding',
    summary:
      'VAT_CARRIED_UNITEMIZED identifies a standing unitemized 4428 balance and its evidence.',
    next: [{ operation: 'work.dispose', by: 'human' }],
  },
] as const;

/** The invoice allocations and clearing balance come from the handover's evidence. */
export const templates: readonly string[] = [];
