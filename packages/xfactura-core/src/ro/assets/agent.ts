import type { AgentDocumentType } from '../determinations/agent';

export const documentTypes: readonly AgentDocumentType[] = [
  {
    id: 'asset.takeover.register',
    title: 'Registrul mijloacelor fixe predat la deschiderea contabilității',
    summary:
      'The outgoing register, reconciled to the opening trial balance: each fixed asset card, its accumulated book depreciation through the day before cutover and its remaining useful life. Cite it in assets.takeover after posting ledger.general with purpose opening. The reviewer reconciles fiscal depreciation to the outgoing fiscal register separately.',
    evidenceFor: ['assets.takeover'],
  },
];
