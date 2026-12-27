import type { AgentDocumentType, AgentQuestion } from '../determinations/agent';

/*
 * What an agent needs to drive the books and the D212 of a PFA, II or IF (docs/PFA_II_IF.md §7):
 * the documents it may bring in, the questions people answer, the worklist items that move the
 * work on, and the fields a booking template sets.
 */

export const documentTypes: readonly AgentDocumentType[] = [
  {
    id: 'pfa.authorization',
    title: 'Certificat de înregistrare / autorizație (PFA, II, IF) și mențiunile lui',
    summary:
      'The registration of each income source: activity (CAEN), place, start, suspension and end; a mention adding an activity outside the nomenclator dates the move from a norm to the real system (norme pct. 8 alin. (13)).',
    evidenceFor: ['entity.form', 'books.system', 'pfa.sources.record'],
  },
  {
    id: 'dgrfp.norms',
    title: 'Normele de venit publicate de DGRFP (decizia, cu data ei)',
    summary:
      "The norm of an activity and place and its correction coefficients; for 2025 the decision's date sets the minimum wage of the floor (art. 69 alin. (3) before Legea nr. 239/2025).",
    evidenceFor: ['pit.norm', 'pfa.fiscalRegister.norms'],
  },
  {
    id: 'pfa.attribution',
    title: 'Nota de repartizare pe surse (conturi și cheia cheltuielilor comune)',
    summary:
      "The person's statement of which accounts are each source's and how an expense serving several sources is split (by gross income or fixed shares): no text sets a key (`ro.pit.sources`).",
    evidenceFor: ['pit.attribution', 'pfa.fiscalRegister.attribution'],
  },
  {
    id: 'income.statement',
    title:
      'Documente pentru veniturile din afara activității (chirii, dividende, dobânzi, drepturi de proprietate intelectuală)',
    summary:
      'Contracts, broker or bank statements and the payer’s certificates of the income the person declares for the CASS of art. 170 alin. (2)–(3), with the CASS and tax withheld.',
    evidenceFor: ['pit.income', 'pfa.fiscalRegister.declaredIncome'],
  },
  {
    id: 'pfa.double_entry.option',
    title: 'Opțiunea pentru contabilitatea în partidă dublă',
    summary:
      "The person's choice under OMFP nr. 170/2015 art. 3–4: recorded as stated, reported UNSUPPORTED (PFA_DOUBLE_ENTRY).",
    evidenceFor: ['books.system'],
  },
];

export const questions: readonly AgentQuestion[] = [
  {
    kind: 'profile.fact',
    answeredBy: 'owner',
    evidence: ['pfa.authorization', 'pfa.double_entry.option'],
    summary:
      "The person's facts the books cannot compute: the legal form, the books system, the CAS status with the date it changed, and the CASS exception at 31 December.",
  },
  {
    kind: 'pit.norm',
    answeredBy: 'owner',
    evidence: ['dgrfp.norms'],
    summary:
      'The norm of a source for a year, with its coefficients and the decision it comes from.',
  },
  {
    kind: 'pit.eurRate',
    answeredBy: 'owner',
    evidence: [],
    summary:
      "BNR's average euro rate of a year, from its publication: the register of the next year reads it too.",
  },
  {
    kind: 'pit.gross',
    answeredBy: 'owner',
    evidence: ['the fiscal register or the return of that year'],
    summary:
      "A source's gross income of a year before these books, for the 25,000 euro threshold of a norm.",
  },
  {
    kind: 'pit.losses',
    answeredBy: 'owner',
    evidence: ['the last D212 filed'],
    summary:
      "The losses of a source still to recover at the end of a year before these books, or after a year whose register gives no figure; an IF's are each member's. Never of a year whose D212 was filed here.",
  },
  {
    kind: 'pit.adjustments',
    answeredBy: 'owner',
    evidence: ['the document of each item'],
    summary:
      "A year's items the books do not hold: income in kind, assets taken over, debts forgiven, the undepreciated value of assets sold.",
  },
  {
    kind: 'pit.attribution',
    answeredBy: 'owner',
    evidence: ['pfa.attribution'],
    summary:
      "Each source's accounts and the key of the shared expenses, for a year with several sources.",
  },
  {
    kind: 'pit.income',
    answeredBy: 'owner',
    evidence: ['income.statement'],
    summary:
      "The holder's income from outside the books: rent, investments, dividends, intellectual property, other activities.",
  },
  {
    kind: 'pit.choices',
    answeredBy: 'owner',
    evidence: [],
    summary:
      'The income a holder chooses for CAS above the minimum, and the option for CASS after a loss or a zero income.',
  },
  {
    kind: 'pit.member',
    answeredBy: 'owner',
    evidence: [],
    summary:
      "Each family enterprise member's own situation and options for CAS and CASS in a year.",
  },
  {
    kind: 'vehicle.use',
    answeredBy: 'owner',
    evidence: ['the vehicle log (foaia de parcurs)', 'the registration certificate'],
    summary:
      'How a vehicle whose costs the register deducts is used, asked of a business not registered for VAT too: half its costs are not deductible unless it is used only for the business (art. 68 alin. (7) lit. k)).',
  },
  {
    kind: 'pit.vehicle',
    answeredBy: 'owner',
    evidence: [],
    summary:
      'Which vehicle a cost that looks like one and names none is for, or why it is none: one answer for all such costs from a day on, and one entry alone when it names another registration.',
  },
  {
    kind: 'pit.car',
    answeredBy: 'owner',
    evidence: [],
    summary:
      'Who uses a vehicle, whether it is a passenger car and in which period, asked when a year deducts several vehicles at the limited share: one car a person (art. 68 alin. (5) lit. j)).',
  },
  {
    kind: 'pit.payment',
    answeredBy: 'owner',
    evidence: [],
    summary:
      "What a payment booked as an expense paid, when it may be the holder's own CAS, CASS or income tax: they are deducted once, by the D212 (art. 118 alin. (2) lit. b)), never as an expense.",
  },
  {
    kind: 'pit.asset',
    answeredBy: 'owner',
    evidence: [],
    summary:
      'Whether a purchase booked as an expense at or above the value of a fixed asset (art. 28 alin. (2) lit. b)) is one, or whether any of a year is when the rule register has no value for its dates: then it is rebooked on 21x with a card.',
  },
  {
    kind: 'pit.origin',
    answeredBy: 'owner',
    evidence: [],
    summary:
      "Whether a fixed asset without a supplier's document or a payment of the business was bought for it (with the holder's own money too) or comes from the holder's personal property, whose depreciation is not deductible (art. 68 alin. (7) lit. k1)).",
  },
  {
    kind: 'pit.holder',
    answeredBy: 'owner',
    evidence: [],
    summary:
      "Who holds the PFA or II (name, fiscal domicile), which the D212 takes from the answer. The obligation closure asks it, with the holder's CAS and CASS situation (`profile.fact` on cas.status and cass.exception) and the certificate behind the income source (`evidence.missing`), until each is recorded.",
  },
];

/** A worklist item that moves this work on, and the rules it stands for. */
export interface PitDetector {
  /** The worklist kind (`work.list`) the item comes as. */
  kind: 'obligation.due' | 'close.finding' | 'rule.gap' | 'pit.open' | 'asset.fiscalMissing';
  /** The issue or check code inside it. */
  code: string;
  summary: string;
  rules: readonly string[];
  next: readonly { operation: string; by: 'agent' | 'human' }[];
}

export const detectors: readonly PitDetector[] = [
  {
    kind: 'close.finding',
    code: 'PFA_NATURE_MISSING',
    summary: 'A receipt or payment without a nature: the month does not close (pfa.natures).',
    rules: ['ro.pit.natures'],
    next: [{ operation: 'proposals.propose', by: 'agent' }],
  },
  {
    kind: 'pit.open',
    code: 'PIT_VEHICLE_USE',
    summary:
      "What the fiscal register waits on, asked as soon as it is booked: a vehicle's use, a vehicle not named (PIT_VEHICLE_UNNAMED), who uses each vehicle when there are several (PIT_VEHICLE_PERSON), cars used at the same time by fewer people (PIT_VEHICLES_PER_PERSON), where a fixed asset came from (PIT_ASSET_ORIGIN), a payment that may be the holder's own contributions or tax (PIT_OWNER_PAYMENT), a purchase that may be a fixed asset (PIT_ASSET_EXPENSE, PIT_ASSET_EXPENSED), assets without a card (PIT_ASSETS_UNCARDED). The register is not final while one is open.",
    rules: ['ro.pit.natures', 'ro.pit.limits', 'ro.profit.asset_threshold'],
    next: [
      { operation: 'questions.ask', by: 'agent' },
      { operation: 'questions.answer', by: 'human' },
    ],
  },
  {
    kind: 'asset.fiscalMissing',
    code: 'PIT_ASSET_FISCAL',
    summary:
      'A means of transport without a fiscal basis: whether the 1,500 lei a month of an M1 car limit its depreciation (art. 28 alin. (14)) is a fact nobody stated.',
    rules: ['ro.profit.depreciation'],
    next: [{ operation: 'assets.recordFiscal', by: 'agent' }],
  },
  {
    kind: 'obligation.due',
    code: 'D212',
    summary:
      'The D212 of an income year is due by 25 May of the next: the register is prepared with the attribution per source, the norms and the declared income; a blocking issue (PIT_SOURCE_UNATTRIBUTED, PIT_SHARED_KEY, PIT_NORM_SET_DATE, D212_DECLARED_TAX…) names what to ask. Card takings in transit over the year’s end are a note naming both readings (PIT_CARDS_YEAR_END), and never stop the return.',
    rules: ['ro.deadline.D212', 'ro.pit.sources', 'ro.pit.norma', 'ro.cass.other'],
    next: [
      { operation: 'pfa.fiscalRegister', by: 'agent' },
      { operation: 'declarations.prepare', by: 'agent' },
    ],
  },
  {
    kind: 'rule.gap',
    code: 'RULE_GAP',
    summary:
      'A year without its rules (the 2024 income, a year past the review horizon): the register and the D212 stop, never computed with a value that may be wrong.',
    rules: ['ro.pit.rate', 'ro.pit.norma', 'ro.cass.independent'],
    next: [],
  },
];

/** The fields a booking template sets: none of its own; a PFA books through the SRL treatments. */
export const templates: readonly string[] = [];
