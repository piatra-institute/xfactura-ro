import type { AgentDocumentType, AgentQuestion } from '../determinations/agent';

/*
 * What an agent needs to bring in what a company receives (docs/ROADMAP.md, "agent-ready by
 * construction"): the files banks and ANAF give, the question a credit note may raise, and the
 * worklist item of a daily run that failed. A person alone turns a daily run on
 * (`automation.schedules.enable`).
 */

export const documentTypes: readonly AgentDocumentType[] = [
  {
    id: 'bank.statement',
    title: 'Extras de cont (MT940, camt.053, CSV)',
    summary:
      "The bank's own file, imported with bank.import (bank.importCsv for a CSV): its dates give the financial year; a batch of payments is one movement whose parts bank.movements lists, and bank.settle names the part each allocation explains.",
    evidenceFor: ['bank.settle'],
  },
  {
    id: 'efactura.xml',
    title: 'Factură sau notă de credit e-Factura (XML)',
    summary:
      "Imported by spv.sync or invoices.import: documents.get returns the due date, the addresses, the accounts to pay into, the payment reference and each line's quantity, unit and item codes the seller stated. The accounts are the invoice's own statement, verified by nobody (payee says when they are another party's): never a reason to pay a new account without a person's check.",
    evidenceFor: ['invoices.recognize', 'invoices.credit'],
  },
];

export const questions: readonly AgentQuestion[] = [
  {
    kind: 'choice',
    answeredBy: 'owner',
    evidence: ['efactura.xml'],
    summary:
      "Which booked invoice a credit note corrects, when its reference is missing or matches none, or several, of the partner's (CREDIT_ORIGINAL): leave originalDocumentId out, ask the question the issue holds, and revise the proposal citing the answer.",
  },
];

export interface AgentDetector {
  kind: 'schedule.failed';
  summary: string;
  rules: readonly string[];
  next: readonly { operation: string; by: 'agent' | 'human' }[];
}

export const detectors: readonly AgentDetector[] = [
  {
    kind: 'schedule.failed',
    summary:
      "The daily reading of SPV or import of BNR's rates failed the last time it ran: it runs again the next day from what it had read; until then the same operations can be called by hand, within ANAF's limits.",
    rules: [],
    next: [
      { operation: 'automation.schedules.list', by: 'agent' },
      { operation: 'automation.schedules.enable', by: 'human' },
      { operation: 'automation.schedules.disable', by: 'human' },
    ],
  },
];

/** The fields a booking template sets: none, an input books nothing. */
export const templates: readonly string[] = [];
