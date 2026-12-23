/*
 * The closed lists of the SAGA month driver: how a document ends, the codes the driver gives
 * when the dump is not enough or the engine lacks something, and how its entry compares with the
 * accountant's note. The engine's own codes (its refusals and its questions) pass through as the
 * engine gives them, prefixed `engine:`, and are not listed here; the driver's are `driver:`.
 */

/** How every invoice and every settlement of the month ends: exactly one of these. */
export const monthStates = {
  posted: 'Booked by its treatment and posted; the record holds the entry.',
  question:
    'Not booked until a person answers: the engine asked (its question code), or the dump does not say enough (a driver question).',
  gap: 'Not booked: the engine refused (its refusal code) or lacks what the document needs (a driver gap).',
} as const;
export type MonthState = keyof typeof monthStates;

/** The driver's questions: the dump does not say enough for the engine's operation, and a person
 * can supply what is missing. */
export const driverQuestions = {
  PARTNER_UNKNOWN:
    'The invoice names no partner code, or one its direction’s partner table (FURNIZORI for a purchase, CLIENTI for a sale) does not hold.',
  PARTNER_AMBIGUOUS: 'The partner table holds the invoice’s partner code more than once.',
  PARTNER_TAX_ID_MISSING:
    'The partner row states no tax id (COD_FISCAL) and no SAF-T identity (C_SAFT) giving one: the engine’s document needs the counterparty’s.',
  PARTNER_COUNTRY_MISSING: 'The partner row states no country (TARA) and no SAF-T identity.',
  PARTNER_IDENTITY_CONFLICT: 'The partner row’s tax id and its SAF-T identity (C_SAFT) disagree.',
  PARTNER_KIND_UNSUPPORTED:
    'The partner row’s identity is of no party kind the engine has (as the account mapping reads it).',
  PARTNER_NAME_MISSING: 'The partner row has no name, or one longer than 300 characters.',
  DOCUMENT_TYPE_UNREAD:
    'The invoice’s TIP is a value the driver does not read (neither empty nor C on a purchase).',
  DOCUMENT_NUMBER_MISSING: 'The invoice, or the original a storno invoice cancels, has no number.',
  DOCUMENT_DATE_MISSING: 'The invoice has neither a document date (DATA_DOC) nor a date (DATA).',
  AMOUNT_UNREADABLE:
    'A header or line amount is absent or is not lei with at most two decimals, as SAGA keeps them.',
  INVOICE_WITHOUT_LINES: 'The invoice has no lines in INTR_DET or IES_DET.',
  LINE_ACCOUNT_MISSING: 'A line names no account (CONT).',
  LINE_RATE_MISSING: 'A line states no VAT rate (TVA_ART), or not one as a number.',
  ACCOUNT_NOT_IN_CHART:
    'A line names an analytic account that CONTURI does not hold with a name, so it cannot be opened in the engine’s chart.',
  ACCOUNT_NOT_IN_ENGINE_CHART:
    'A line names an account the engine’s chart lacks (SAGA books ANAF’s standard subdivisions, 6052 where the chart holds 605): the mapping gives it no target, and ANAF lists it under no synthetic of its first three digits (d406AmbiguousAccounts), so no analytic of the chart can stand for it.',
  ZERO_RATE_CATEGORY:
    'A line is at 0% and no assumption says whether SAGA’s 0% is outside the scope of VAT (O) or exempt (E) for its direction and its account: `zeroRate` names neither the account, nor a prefix of it, nor a default.',
  LINE_DEDUCTION_UNREAD:
    'A purchase line carries a TIP_DED code, whose meaning for the deduction the driver does not read.',
  ADVANCE_NOT_OPEN:
    'A positive invoice deducts an advance on a revenue account (an expense account for a purchase; the commercial discounts’ 709 and 609 aside) with a negative line that nets its account and rate to nothing, and the partner holds no open advance (419; 4091 or 4092 for a purchase) to take it: the engine refuses a zero line, and books a deducted advance only against the advance’s open item.',
  ADVANCE_AMBIGUOUS:
    'A positive invoice deducts an advance on a revenue account (an expense account for a purchase) with a negative line that nets its account and rate to nothing, and the partner holds more than one open advance (419; 4091 or 4092 for a purchase): which one it deducts is not known.',
  ADVANCE_BY_AMOUNT:
    'A positive invoice has a negative line on a revenue account (an expense account for a purchase; the commercial discounts’ 709 and 609 aside) that nets nothing to zero, and its amount is an open advance’s of the partner (419; 4091 or 4092 for a purchase): it may deduct that advance or be a discount of the same amount, so a person says which. The record lists those advances (`advances`).',
  CREDIT_ORIGINAL_UNKNOWN:
    'A negative invoice whose original the dump does not identify: no invoice of its direction carries a storno link (IS_STORN) to its booking note.',
  CREDIT_ORIGINAL_AMBIGUOUS: 'More than one invoice carries a storno link to the negative invoice.',
  RECEIPT_PAYMENT_UNKNOWN:
    'A purchase read as a fiscal receipt (`tipC: receipt`) is not paid in full by one cash note (531x) of the month, so how it was paid is unknown.',
  BANK_STATEMENT_MISSING:
    'A bank payment on a bank account (5121x) the assumptions file maps to none of SOCIET’s IBANs (`banks`): the engine books one only as a movement of a recorded statement (bank.settle).',
  CASH_DOCUMENT_NUMBER_MISSING:
    'A cash note whose rows give no single document number (NDP) for the cash register.',
  SETTLEMENT_ACCOUNT_AMBIGUOUS:
    'A settlement note moves the partners against no class 5 account, or against more than one.',
} as const;

/** The driver's gaps: what the engine lacks, or what the month's books cannot hold. */
export const driverGaps = {
  SIGN_MIXED:
    'The lines of one VAT category, or of one account of a storno invoice, add up to the other sign than the invoice: a document states each category, and a credit note each account, with one sign.',
  CITATION_LIMIT:
    'Citing every field of the document would take more than the 400 citations documents.record accepts.',
  RECEIPT_NEGATIVE:
    'A purchase read as a fiscal receipt has a negative total: the engine’s receipt holds no refund.',
  CREDIT_ORIGINAL_OUTSIDE_MONTH:
    'The storno invoice’s original is booked in another month and no opening item carries its document (it was paid by the month’s start, or the opening could not take it): invoices.credit credits only an invoice the books hold open.',
  CASH_ACCOUNT_UNSUPPORTED:
    'The cash note’s account is an analytic of 531: cash.record takes a synthetic 531x only.',
  PARTNER_PARTIES_CREATE_REQUIRES_CNP:
    'The partner is an individual (by its SAF-T identity) whose code is not a valid CNP, which parties.create refuses, and nothing the run reads corrects it.',
  PARTNER_CNP_INVALID:
    'The partner row’s Romanian code has thirteen digits but is neither a valid CNP nor SAGA’s thirteen zeros of an unidentified individual: the engine keeps no such code (invariant party_cnp), and nothing the run reads corrects it.',
  PARTNER_CODE_HOLDS_CNP:
    'The partner row’s Romanian code (COD_FISCAL) holds a CNP among other characters (`1800101400016/2026`): documents.record refuses such a code (the engine’s COUNTERPARTY_CODE), which names a person only as the CNP alone, with RO, a CNP label or in groups, and parties.create takes it for no kind of party.',
  PARTNER_NAME_IS_CNP:
    'The partner row’s name (DENUMIRE) is nothing but a CNP: documents.record records no new partner so named (the engine’s COUNTERPARTY_NAME), and the party the driver would create for it with parties.create would keep the CNP as its name.',
  SETTLEMENT_ACCOUNT_UNMAPPED:
    'The note settles against a class 5 account that is neither a bank (512x) nor a cash desk (531x).',
  BANK_ACCOUNT_UNSUPPORTED:
    'The note settles against a bank account other than 5121 or an analytic of it (5124 in a currency, 5125 in transit): the assumptions file names an IBAN only for 5121x, so no statement of it can be recorded.',
  SETTLEMENT_OTHER_UNMAPPED:
    'The note settles the invoice against accounts outside class 5 (an offset, a write-off, an advance): the driver maps no treatment to it.',
  SETTLEMENT_SEVERAL_PARTIES:
    'One cash note settles invoices of several partners: cash.record takes one party.',
  SETTLEMENT_MIXED_DIRECTIONS: 'One note settles both purchases and sales.',
  SETTLEMENT_NEGATIVE:
    'The settled amount is zero or negative, or settles a storno invoice (a refund).',
  BANK_ACCOUNT_UNAVAILABLE:
    'The bank account the note moves could not be configured: SOCIET holds no valid IBAN in the field the assumptions file names, or treasury.createAccount refused it.',
  STATEMENT_BALANCE_UNFILED:
    'The bank account’s balance at the month’s start or end is not in a filed D406 the run read (none for the month before or for the month, or no one account of the filing is it), and SAGA’s own balances of the accounts under the filed synthetic (CONTURI at the year’s start and REGISTRU since) do not add up to it at both dates.',
  STATEMENT_UNBALANCED:
    'The month’s REGISTRU rows on the bank account do not lead from the filed opening balance to the filed closing balance: no statement is rendered from them.',
  STATEMENT_NOT_RECORDED: 'bank.recordStatement refused the statement rendered for the account.',
  MOVEMENT_AMBIGUOUS:
    'The note moves the bank account or the cash desk on more than one date (one entry moves it on one day), or the recorded statement holds no movement of it.',
  MOVEMENT_UNEXPLAINED:
    'The invoices the note settles and its rows on accounts without partners do not add up to the note’s movement of the bank account or the cash desk, or move it the other way: bank.settle explains a movement in full, and a cash entry booking less than the note would leave the desk apart from SAGA’s.',
  CASH_INFLOW_NOT_BOOKED:
    'The money would leave the engine’s desk below zero (cash.record’s CASH_NEGATIVE, or DEPOSIT_DESK_NEGATIVE, follows), but SAGA’s desk, from the same opening and the month’s REGISTRU rows up to the day, covers it, and the month’s notes up to the day that brought money into the desk and that the run does not book add up to the shortfall at least (the record’s `inflows` lists their kinds and amounts): the shortfall is the run’s, not the books’.',
  DEPOSIT_DESK_NEGATIVE:
    'A deposit SAGA books directly (5121x = 531x) would leave the engine’s desk below zero on its day: bank.settle, which books it, checks no desk balance (cash.record would refuse the same money leaving the desk, CASH_NEGATIVE), so the driver checks the desk as cash.record does and books nothing.',
  TRANSFER_PARTY_UNAVAILABLE:
    'A transfer between the bank and the cash desk through 581 needs the company itself as the cash entry’s party, and parties.create refused it.',
  EARLIER_INVOICE_NOT_OPEN:
    'The note settles an invoice booked before the month of which the books hold no open item: the codes after it say why (the opening was not posted, or carries no item of the invoice).',
} as const;

/** Codes of a document that waits on another one: it ends in the other's state. */
export const driverDependencies = {
  CREDIT_ORIGINAL_NOT_POSTED:
    'The storno invoice’s original is an invoice of the month that was not posted: the credit note ends in the original’s state.',
  INVOICE_NOT_POSTED:
    'A settlement of invoices that were not posted (or a receipt’s payment, of a receipt not posted): it ends in their state, a gap if any is one.',
} as const;

export type DriverCode =
  keyof typeof driverQuestions | keyof typeof driverGaps | keyof typeof driverDependencies;

/** How an engine entry compares with the accountant's note. */
export const comparisonClasses = {
  identical: 'Every account and side carries the same amount in both.',
  different: 'Some account or side differs; the causes say how.',
  'not-comparable': 'No comparison could be made; the reason says why.',
} as const;
export type ComparisonClass = keyof typeof comparisonClasses;

/**
 * Why an entry differs from the note, found in this order on the differences that remain. Each
 * pairing cause takes two accounts on the same side whose differences are exactly opposite.
 */
export const comparisonCauses = {
  date: 'The entry is dated on another day than the note: the difference names whether in another month, or in another VAT period.',
  side: 'An account with the same net amount in both, booked on the other side: a storno in black (the engine’s credit note) against one in red (SAGA’s negative invoice), or the reverse.',
  'cash-vat-timing':
    'VAT on 4428 in one and on 4426 or 4427 in the other: VAT on collection deferred by one and not by the other.',
  analytic: 'The same amount on another analytic of the same synthetic account.',
  'account-choice': 'The same amount on another account, neither of them a VAT account (442x).',
  'vat-split':
    'An amount on a VAT account (442x) in one and on another account in the other, or the VAT differences of a side made up by its other accounts: the VAT split differently between deduction, expense and the VAT accounts.',
  rounding: 'An account and side both use, its amounts at most 0.05 lei apart.',
  'extra-line': 'The engine books an account and side the note does not use.',
  'missing-line': 'The note books an account and side the engine does not use.',
  amount: 'An account and side both use, its amounts more than 0.05 lei apart.',
} as const;
export type ComparisonCause = keyof typeof comparisonCauses;
export const causeOrder = Object.keys(comparisonCauses) as ComparisonCause[];

/** How the comparison read an engine line at an account of SAGA's: named on the comparison
 * (`known`), whether it is identical or not. */
export const comparisonReadings = {
  VAT_DEFERRED_AT_SAGA_ANALYTIC:
    'The engine holds VAT on collection on the synthetic 4428; SAGA on an analytic of it by direction (4428.TP for purchases, 4428.TI for sales). The engine’s 4428 line is compared at the one 4428 analytic SAGA’s notes of the same direction use in the month; with none or several it stays on 4428, an `analytic` difference.',
} as const;
export type ComparisonReading = keyof typeof comparisonReadings;

/** Why an entry is not compared. */
export const notComparableReasons = {
  'not-posted': 'The engine did not post the document.',
  'no-booking-note':
    'The invoice has no booking note in REGISTRU (a zero-total invoice without one, or a missing one).',
  'booking-ambiguous': 'Several REGISTRU notes could be the invoice’s booking.',
  'note-rows-missing': 'The note is named but has no rows in REGISTRU.',
  'note-unreadable': 'A row of the note has no account on a side or no readable amount.',
  'note-shared-outside':
    'The settlement note also settles invoices this entry does not (of another month, or not posted): its rows hold more than the entry.',
  'booked-with-receipt':
    'The payment was booked with its fiscal receipt, in the receipt’s entry (`tipC: receipt`).',
} as const;
export type NotComparableReason = keyof typeof notComparableReasons;

/** Settlements counted and left out of the month's books. */
export const leftOutReasons = {
  'later-invoice': 'Dated in the month, of an invoice booked after it.',
  'outside-month': 'Of an invoice of the month, dated outside it.',
  undated: 'Of an invoice of the month, without a date (NOTE_FACTURI.DATA).',
  storno:
    'The storno link of an invoice to the negative invoice that cancels it: booked as that credit note.',
} as const;
export type LeftOutReason = keyof typeof leftOutReasons;

/**
 * The opening of the month's books: what the driver could not carry from the filed D406 of the
 * month before, counted in the summary. The opening holds every account's closing balance; a
 * customer's or a supplier's opens as one item per invoice SAGA leaves unpaid at the month's
 * start, and what those items do not make up as one unallocated item.
 */
export const openingCodes = {
  OPENING_ALIAS_MISSING:
    'No mapping alias was given (`--alias`): the run cannot find the filed D406, and the books start empty.',
  OPENING_FILING_MISSING:
    'The corpus holds no D406 of the month before for the company: the books start empty.',
  OPENING_MAPPING_BLOCKED:
    'The mapping still has decisions a person has not confirmed (its blockers): the opening is not posted.',
  OPENING_ACCOUNT_UNMAPPED:
    'A D406 account with a closing balance has no engine account in the mapping.',
  OPENING_PARTY_UNKNOWN:
    'A control account’s closing balance is not made up by its partners’ and the mapping binds the account to no party.',
  OPENING_PARTY_UNAVAILABLE: 'The party an opening balance belongs to could not be created.',
  OPENING_AMOUNT_FORMAT: 'A closing balance is not lei with at most two decimals.',
  OPENING_PARTNER_UNALLOCATED:
    'A customer’s or a supplier’s balance (a receivable or payable account) differs from the invoices SAGA leaves unpaid at the month’s start: the difference opens as one item without an invoice.',
  OPENING_INVOICE_UNPAID_UNKNOWN:
    'The reader gives no amount unpaid at the month’s start for an earlier invoice (an undated settlement, or one it cannot read).',
  OPENING_INVOICE_PARTNER_UNKNOWN:
    'An earlier unpaid invoice’s partner is not a party of the books.',
  OPENING_INVOICE_ACCOUNT_UNMAPPED:
    'An earlier unpaid invoice’s partner account is no one account of the filing, or the mapping gives it no engine control account.',
  OPENING_DOCUMENT_UNREAD:
    'An earlier unpaid invoice could not be rendered as a document (a storno invoice, or a driver question, which the opening record names as `unread`): its item carries no document.',
  OPENING_DOCUMENT_NEGATIVE:
    'An earlier unpaid invoice is negative (a storno invoice): rendered without its original, it is not read as a document.',
  OPENING_DOCUMENT_REFUSED:
    'The engine refused an earlier unpaid invoice’s document for its item: documents.record refused it, or the opening’s treatment blocked on it (another item carries the same document, its party is another, it is already booked). The item opens without its document; the opening record names the engine’s refusal.',
  OPENING_DOCUMENT_CHECK_FAILED:
    'The engine recorded an earlier unpaid invoice’s document with a blocking check failed (its amounts do not reconcile): no treatment takes such a document, so the driver opens the item without it.',
  OPENING_DOCUMENT_PARTY:
    'An earlier unpaid invoice was recorded without the item’s party (an individual, whom documents.record never attaches): its item carries no document.',
  OPENING_PARTNER_CONFLICT:
    'The invoices SAGA leaves unpaid at the month’s start for a customer or a supplier exceed the partner’s filed balance (or the filing holds none): the difference would open as an item on the account’s other side, an advance no one paid. The two sources contradict each other, so the partner opens at its filed balance alone, without items, and every one of those invoices carries this code. Under the assumption `openingImputation: oldest-first` only when the balance covers not even the newest invoice, or one of them is undated or on the account’s other side.',
  OPENING_INVOICE_IMPUTED_PAID:
    'Under the assumption `openingImputation: oldest-first`: the partner’s unpaid invoices exceed its filed balance, which covers its newest ones; those open as items, the rest of the balance as one unallocated item, and each older invoice is read as paid by the payments SAGA did not match to it, so it opens no item and carries this code.',
  OPENING_DEFERRED_VAT_CARRIED:
    'An earlier invoice under VAT on collection (TVAI) opens as an item while the opening carries the VAT not yet exigible (4428) as one balance: through migration.journal, as one carried tax entry, or in the unitemized balance of a posted vat.carryDeferred when the invoice is not carried per invoice (dated on or after the opening or before the VAT registration stated, not unpaid in full, or without its document). The engine holds no deferred VAT of the invoice, so its payment releases none of it, and the payment’s comparison names this code.',
  OPENING_VAT_CARRY_REFUSED:
    'The general opening posted without the 4428 balance and the items of the earlier invoices under VAT on collection it leaves to vat.carryDeferred (their net and the 4428 balance on 473), and the engine refused the carry (`opening.refusals` names it): the general opening is reversed on its day (`opening.reversal`) and the books open as without the carry, 4428 through migration.journal. Should the reversal be refused too, the books hold that balance on 473, the invoices have no item, and each carries this code; so does each other earlier invoice under VAT on collection that opens as an item, since the engine holds none of its deferred VAT and its payment releases none, which the payment’s comparison names.',
  OPENING_MAPPING_DIGITS_CONFLICT:
    'The mapping maps a filed account to an analytic of SAGA’s, and another CONTURI analytic of the same synthetic is the filed account by its digits: the balance opens where the mapping says, and this records that the two disagree.',
  OPENING_TREASURY_UNSPLIT:
    'The filing holds a bank or cash synthetic alone and SAGA’s balances of its accounts under it do not make up the filed one (`opening.treasury` says why, account by account): the balance opens on the synthetic.',
  OPENING_INVOICE_PAID:
    'An earlier invoice settled in the month that SAGA leaves paid at the month’s start: the opening carries no item of it.',
  OPENING_INVOICE_UNDATED:
    'An invoice without a booking date (DATA) is settled in the month: it is neither the month’s nor an earlier one the opening carries.',
  OPENING_REFUSED:
    'The opening was refused: by ledger.general for anything but tax lines on 4428, or by ledger.general for those and then by migration.journal. The books start empty.',
} as const;
export type OpeningCode = keyof typeof openingCodes;

/**
 * Why a bank or cash account's balance was not taken: from the filings, read through the mapping
 * (`FILED_`), or from SAGA's own books when the filings hold only a synthetic over it (`SAGA_`).
 * One per SAGA account under a synthetic the opening needed (`opening.treasury`), one per
 * statement (`balanceRefusal`): counted in `summary.json` (`opening.treasury`,
 * `bank.statements.balances`).
 */
export const balanceCodes = {
  FILED_MAPPING_UNRESOLVED:
    'A filed account that is the account (its code, or its digits) is unresolved in the mapping: its balance is not read.',
  FILED_MAPPING_UNCONFIRMED:
    'The mapping maps a filed account to the account, but a blocker names that decision (a person’s decision not yet confirmed, or a problem the mapping check finds): its balance is not read.',
  FILED_BALANCE_UNSTATED:
    'A filed account the mapping maps to the account states no closing balance.',
  FILED_ACCOUNT_ONE_FILING:
    'Only one of the two filings holds an account the mapping maps to it: its balance on the other date is not known.',
  SAGA_OPENING_AMBIGUOUS:
    'On the account’s CONTURI row DEB_PREC differs from DEB_INIT, or CRED_PREC from CRED_INIT: SAGA’s dumps carry the year’s opening balance in both, and which one holds it here is not known, so the account has no balance.',
  SAGA_OPENING_UNREADABLE:
    'A balance column of the account’s CONTURI row (DEB_INIT, CRED_INIT, DEB_PREC, CRED_PREC) is not a decimal amount.',
  SAGA_OPENING_MISSING:
    'CONTURI declares no initial balance (DEB_INIT and CRED_INIT), or holds no row of the account.',
  SAGA_JOURNAL_UNREADABLE:
    'A REGISTRU row on the account dated in the year before the date has no note or no readable amount.',
  SAGA_SPLIT_INCOMPLETE:
    'Another account under the same synthetic has no balance in SAGA’s books: the accounts cannot be checked against the filed balance.',
  SAGA_SPLIT_UNEQUAL:
    'SAGA’s balances of the accounts under the synthetic do not add up to the filed balance on the date.',
  SAGA_OPENING_UNVERIFIED:
    'SAGA’s balance at the month’s start (CONTURI at the year’s start and REGISTRU since) differs from the filed one on an account the filing holds itself: the formula does not hold for this dump, so no SAGA balance is used.',
  SAGA_SYNTHETIC_UNFILED:
    'Neither filing holds the bank account itself, and the two do not hold the same one synthetic over it with a balance: there is no filed balance to check SAGA’s against.',
} as const;
export type BalanceCode = keyof typeof balanceCodes;
export type SagaBalanceCode = Extract<BalanceCode, `SAGA_${string}`>;

/** How the books open, as the summary states it. */
export const openingModes = {
  none: 'No opening: the books start empty.',
  'month-start': 'The opening is dated the month’s first day, the first day of its financial year.',
  'year-start-shortcut':
    'A lab shortcut: the engine’s first financial year is a calendar year (companies.create), and an opening is posted only on a financial year’s first day, so the closing balances of the month before open the books on 1 January. The months before the run’s month stay empty, and the opening carries their result accounts.',
} as const;
export type OpeningMode = keyof typeof openingModes;
