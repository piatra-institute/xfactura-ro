import type {
  AgentDetector as DeterminationDetector,
  AgentDocumentType,
  AgentQuestion,
} from '../determinations/agent';

/*
 * What an agent needs to drive the tax account (docs/ROADMAP.md, "agent-ready by construction"):
 * the documents it may bring in (the statement of the taxpayer's account, ANAF's decisions, the
 * payment orders), the questions people answer, the worklist items its detectors raise with the
 * rules they enforce, and the fields a booking template sets (the destination of a payment).
 */

export const documentTypes: readonly AgentDocumentType[] = [
  {
    id: 'tax.statement',
    title: 'Fișa pe plătitor / Situația sintetică (SPV)',
    summary:
      "ANAF's statement of the taxpayer's account, requested in the SPV (Situație Sintetică, Fișă Rol, Rezumat Fișă Rol): per obligation, what was owed, paid and is left. Transcribed with documents.record (kind tax.statement), every row's balance cited; the engine compares it with the books.",
    evidenceFor: ['taxaccount.reconcile', 'evidence.missing'],
  },
  {
    id: 'tax.decision.accessories',
    title:
      'Decizie referitoare la obligațiile fiscale accesorii (dobânzi și penalități de întârziere)',
    summary:
      'Interest (0.02%/day) and late-payment penalties (0.01%/day) on obligations paid late (OPANAF 967/2017 annex 3), due by the 5th or the 20th of the next month (CPF art. 156): documents.record kind tax.decision, decision accessories, then tax.decision.',
    evidenceFor: ['tax.decision'],
  },
  {
    id: 'tax.decision.assessment',
    title:
      'Decizie de impunere (diferențe stabilite de inspecția fiscală) / decizie de penalitate de nedeclarare',
    summary:
      'Differences of principal obligations established by an inspection, and the non-declaration penalty (CPF art. 181): decision assessment; each difference needs the expense account it is booked on.',
    evidenceFor: ['tax.decision'],
  },
  {
    id: 'tax.decision.refund',
    title: 'Decizie de rambursare a TVA / Decizia privind compensarea obligațiilor fiscale',
    summary:
      'The VAT refund approved on a negative D300 (OPANAF 352/2022 annex 2) and the offsets ANAF makes with it or with sums paid in excess (CPF art. 167): decision refund or offset; the rest arrives through the bank (tax.pay).',
    evidenceFor: ['tax.decision', 'tax.pay'],
  },
  {
    id: 'payment.order',
    title: 'Ordin de plată către Trezorerie',
    summary:
      'Where a payment to the state went (the single account 55.03 or a tax’s own budget account, VAT and the work insurance contribution being paid apart) and the payment record number (NEP) that designates an inspection obligation, a decision’s accessories or a fine.',
    evidenceFor: ['tax.pay'],
  },
  {
    id: 'tax.opening.reconciliation',
    title: 'Situația obligațiilor fiscale la preluare',
    summary:
      'The outgoing books reconciled with the returns, decisions, payment orders and the statement of the account at cutover: each balance on 431x, 436, 4411, 4418, 4423, 4424, 444, 446 and 448 by obligation and period, an obligation owed and a sum overpaid apart.',
    evidenceFor: [
      'tax.opening.propose',
      'tax.correctOpening.propose',
      'migration.reconcile',
      'migration.activate.request',
    ],
  },
  {
    id: 'd710.receipt',
    title: 'Declarația 710 (rectificativă) depusă și recipisa',
    summary:
      'A correction of obligations declared in D100, filed outside the engine: its registration number and receipt mark it filed.',
    evidenceFor: ['obligation.filed'],
  },
];

export const questions: readonly AgentQuestion[] = [
  {
    kind: 'profile.fact',
    answeredBy: 'owner',
    evidence: ['the rescheduling or deferral decision', 'the court decision opening insolvency'],
    summary:
      'Whether the company has payment facilities, is in insolvency or restructuring, or has state aid to repay (`tax.facilities`): the single account then follows another order, which the engine does not cover.',
  },
  {
    kind: 'vat.refund',
    answeredBy: 'owner',
    evidence: [],
    summary:
      "Whether a period's negative VAT balance of at least 5,000 lei is claimed back on the D300 (a refund, with ANAF's inspection) or carried forward.",
  },
  {
    kind: 'vat.carried',
    answeredBy: 'owner',
    evidence: [],
    summary:
      "What a D300 carries of the previous return's balances under a payment facility or insolvency (rd. 38 and rd. 41), in whole lei, with the reason and the day the tax authority was entered in the creditors' table.",
  },
  {
    kind: 'vat.filedCarried',
    answeredBy: 'owner',
    evidence: [],
    summary:
      'Whether a D300 filed outside the engine carried the balance a payment facility or insolvency bears on, or the one prepared here left out for it.',
  },
  {
    kind: 'vat.leftOutPaid',
    answeredBy: 'owner',
    evidence: [],
    summary:
      "How much of a payment went to the VAT a D300 left out of rd. 38, by ANAF's statement of the account, when that return carried the other part of the debt.",
  },
  {
    kind: 'vat.decision',
    answeredBy: 'owner',
    evidence: [
      "the court's ruling",
      'the letter of guarantee',
      'the decision approving a facility',
    ],
    summary:
      'Whether what a decision on VAT established is outstanding (suspended by a court, contested with a guarantee, under a facility): while it is not, rd. 39 of the D300 leaves it out.',
  },
  {
    kind: 'evidence.missing',
    answeredBy: 'owner',
    evidence: ['tax.statement', 'tax.decision.accessories'],
    summary:
      "ANAF's statement of the account downloaded from the SPV, or a decision communicated there, which the engine cannot fetch itself.",
  },
  {
    kind: 'obligation.filed',
    answeredBy: 'owner',
    evidence: ['d710.receipt'],
    summary: 'A D710 correcting a filed D100, filed outside the engine.',
  },
  {
    kind: 'tax.opening',
    answeredBy: 'owner',
    evidence: ['tax.opening.reconciliation', 'tax.statement', 'tax.decision.accessories'],
    summary:
      'Which obligations and periods an opening balance towards the state is made of; what nobody can say stays unanswered, and the balance unitemized.',
  },
];

export interface AgentDetector extends Omit<DeterminationDetector, 'kind'> {
  kind:
    | 'taxaccount.differs'
    | 'taxaccount.undistributed'
    | 'taxaccount.correction'
    | 'taxaccount.note'
    | 'taxaccount.closing'
    | 'taxaccount.unitemized';
}

export const detectors: readonly AgentDetector[] = [
  {
    kind: 'taxaccount.differs',
    summary:
      "The latest statement of the taxpayer's account differs from the books for an obligation and period: each difference with what explains it (rounding, accessories not booked, an obligation not declared or not booked, a payment distributed otherwise).",
    rules: ['ro.taxaccount.obligations', 'ro.taxaccount.distribution', 'ro.taxaccount.accounts'],
    next: [
      { operation: 'taxaccount.reconcile', by: 'agent' },
      { operation: 'documents.record', by: 'agent' },
      { operation: 'work.dispose', by: 'human' },
    ],
  },
  {
    kind: 'taxaccount.undistributed',
    summary:
      "A payment to the single account not yet distributed while obligations of the authority are due: it is distributed over them in the legal order. A sum paid in excess into a tax's own account while that tax is due: it settles that tax alone.",
    rules: ['ro.taxaccount.distribution', 'ro.taxaccount.advance'],
    next: [{ operation: 'proposals.propose', by: 'agent' }],
  },
  {
    kind: 'taxaccount.correction',
    summary:
      'A filed D100 whose obligations the books now compute otherwise: a D710 corrects them, filed outside the engine and recorded.',
    rules: ['ro.deadline.D100.micro', 'ro.deadline.D100.profit', 'ro.deadline.D100.dividends'],
    next: [
      { operation: 'questions.ask', by: 'agent' },
      { operation: 'questions.answer', by: 'human' },
    ],
  },
  {
    kind: 'taxaccount.note',
    summary:
      "A person's own note on the micro-enterprise or the profit tax whose period nobody said (`tax.correction`): the computations and the D100 leave it out or wait for the answer.",
    rules: ['ro.deadline.D100.micro', 'ro.deadline.D100.profit'],
    next: [
      { operation: 'questions.ask', by: 'agent' },
      { operation: 'questions.answer', by: 'human' },
    ],
  },
  {
    kind: 'taxaccount.closing',
    summary:
      "A person's own note that closes revenue and expenses to 121 beside other lines and does not add up: the profit and micro taxes, the thresholds on turnover, dividends and the annual statements wait until it is reversed and booked in two, or someone says which lines close (`closing.lines`).",
    rules: ['ro.deadline.D100.micro', 'ro.deadline.D100.profit'],
    next: [
      { operation: 'questions.ask', by: 'agent' },
      { operation: 'questions.answer', by: 'human' },
      { operation: 'proposals.propose', by: 'agent' },
    ],
  },
  {
    kind: 'taxaccount.unitemized',
    summary:
      'An opening balance owed to or recoverable from the state that no obligation and period explains yet: it is asked, then itemized with tax.opening while the opening month is open; a payment that settled it first is reversed before and booked again after.',
    rules: ['ro.taxaccount.obligations', 'ro.taxaccount.accounts'],
    next: [
      { operation: 'questions.ask', by: 'agent' },
      { operation: 'questions.answer', by: 'human' },
      { operation: 'proposals.propose', by: 'agent' },
    ],
  },
];

/** The fields a booking template sets: where the payment went (`to`: the single account or a
 * tax's own account); the distribution itself is the engine's, never the template's. */
export const templates: readonly string[] = ['to'];
