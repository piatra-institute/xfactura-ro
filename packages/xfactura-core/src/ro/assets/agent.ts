import type { AgentDocumentType } from '../determinations/agent';

export const documentTypes: readonly AgentDocumentType[] = [
  {
    id: 'asset.takeover.register',
    title: 'Registrul mijloacelor fixe predat la deschiderea contabilității',
    summary:
      'The outgoing register, reconciled to the opening trial balance: each fixed asset card, its accumulated book depreciation through the day before cutover and its remaining useful life. Cite it in assets.takeover after posting ledger.general with purpose opening. The reviewer reconciles fiscal depreciation to the outgoing fiscal register separately.',
    evidenceFor: ['assets.takeover'],
  },
  {
    id: 'asset.sale.invoice',
    title: 'Factura de vânzare a unui mijloc fix',
    summary:
      "The invoice of a fixed asset sold: booked by `invoices.recognize` with an allocation on 7583 naming the asset's card (`allocations[].asset`), the buyer on 461. The asset leaves the register on its own, with `assets.dispose` and then `assets.derecognize`.",
    evidenceFor: ['invoices.recognize'],
  },
];
