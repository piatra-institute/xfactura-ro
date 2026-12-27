# Migration handover and production activation

This is the required MIG-01 handover specification. For a move at the start of the first financial year the engine books the opening, proves it against the outgoing program's figures (`migration.reconcile`) and activates the books on the approved manifest (`migration.activate`). It has no historical importer: a midyear move, the current year's history and the assignment of responsibilities are not covered. [IMPLEMENTATION.md](IMPLEMENTATION.md) owns that coverage boundary; [ROADMAP.md](ROADMAP.md) owns the remaining delivery work. Migration assistance in the [feature vision](FEATURE_VISION.md) must produce this proof rather than conceal missing history.

## Handover manifest

Implement MIG-01 before midyear replacement activation. A balanced cutover trial balance, e-Factura and bank statements do not establish full fiscal-year continuity.

The versioned MigrationHandoverManifest binds company, cutover date, covered intervals, fiscal/profile/package versions, dataset inventory/hashes, chart mappings, policies, authority evidence, reconciliation results, unresolved/unreconstructable information, and obligation responsibility. Record the outgoing/incoming positions and accountable parties' approvals against the exact manifest hash. Preserve signatures/attestations and distinguish product approval from a qualified signature. Missing attestations are explicit gaps, not invented approvals.

For a 1 July 2026 handover, preserve the approved 1 January opening position and the first-half accounting/fiscal history, not only 30 June balances.

| Dataset | Minimum continuity evidence |
|---|---|
| Identity, policy and authority | CUI/entity, chart/mappings, dated fiscal and VAT regimes, reporting periods, materiality/accrual/correction policies, accountant/administrator and filing authority. |
| Current-year history | Approved year-opening position, journals/trial balances through cutover, subledgers, adjustments/reversals, settlements, source evidence, closed snapshots and tax-position revisions. |
| Open items | Itemized AP/AR, advances/unallocated amounts, 408/418 accruals, prepaid/deferred items, bank balances/timing items, equity/loans and tax-payable balances. |
| Fixed assets | Outgoing asset cards and acquisition and commissioning evidence, gross values and accumulated depreciation reconciled per account, and remaining accounting lives. The fiscal register separately proves the fiscal bases, prior deductions and remaining fiscal values. |
| Fiscal history | D100/D101 positions and payments, losses by vintage, credit use, fiscal asset bases where relevant, prior declarations/receipts and pending corrections. |
| Source archive | Original exports, XML/responses, statements, register/inventory/annual evidence, hashes and retrieval paths. |
| Responsibility | Each pending/due/future obligation, covered period, preparer, reviewer, authorized submitter, deadline and acceptance/handback procedure. |

Every excluded category needs reviewed non-applicability evidence. An empty array is not proof that there are no assets, employees, foreign purchases, losses or withholding obligations.

## Reconciliation proof

Use a consistent debit-signed account convention. At cutover H, prove for every mapped account:

```text
B_a(H) = B_a(year_start) + sum(debits through H) - sum(credits through H)
sum(B_a(H)) = 0
AR control = itemized outstanding receivables
AP control = itemized outstanding payables
Bank GL = bank statement + individually evidenced timing adjustments
Fixed-asset gross and accumulated depreciation accounts = the corresponding totals of the outgoing asset register
Loss remaining = reviewed opening + approved revisions - utilization - expiry
```

`migration.reconcile` computes these equalities for an opening on the first day of the first financial year, with the obligations towards the state, VAT on collection and stock, from figures given section by section with their evidence; [ACCOUNTING_ENGINE.md](ACCOUNTING_ENGINE.md#the-move-from-another-program-proof-and-activation) says what each section compares. The loss equality is not computed: the manifest names it, with the other categories the proof leaves out, under `notCovered`, and the approver answers for them.

These equalities are necessary, not sufficient. Keep advances/prepayments and other controls separate; do not hide them inside AP/AR. Establish original-currency reconciliation, mappings and accounting precision. Reconcile filed figures and payments to the approved historical tax positions, with explicit discrepancies.

| Activation gate | Required proof |
|---|---|
| Financial totals | Zero unexplained differences among journals, opening/cutover balances, bank statements and mapped controls. |
| Detailed positions | Material balances have originating evidence and allocations, not just aggregate totals. |
| Fiscal continuity | Vintages, credits, bases, registers, past returns/payments and corrections independently reconcile. |
| Evidence | Original bytes, provenance, checksums and retrieval paths survive import/export and restore. |
| Responsibility | All already-due, pending and future obligations have an accountable preparer/reviewer/submitter or explicit agreed external handoff. |
| Reproducibility | Reimport is idempotent; a fresh environment reproduces the frozen snapshot and reconciliation proof. |
| Cutover and recovery | Approved outgoing/incoming positions and a controlled activation/handback procedure. |

At a first-financial-year opening that begins a VAT period, reconcile the old VAT-on-collection register to the open items and 4428 by invoice and rate. Put their net balance on a clearing account without a control in the general opening (473, the account `retail.opening` checks before it warns), then use `vat.carryDeferred` to open the items, book the deferred tax and clear that account. After the general opening, post the fixed-asset takeover and VAT carry on the opening date; the stock opening at cost and opening loan schedules may come before, between or after them, on that date or later. Complete the VAT carry and fixed-asset takeover before posting `retail.opening` or any other ordinary entry. Keep the recorded invoices and credits, balances before credits, historical VAT profile, settlement evidence and purchase deduction choices or allocations. Reconcile the resulting trial balance and the first return to the outgoing books. List evidenced unitemized 4428 separately, including who will resolve it and what they need to obtain.

The carry uses the invoice's historical tax point and period and the same rate code as native recognition. It rounds cumulatively using the invoice or its balance after the most recent credit. The accountant should confirm those readings across a rate or VAT-period change, check original eligibility and deductions against the handover records, and approve the handling of any unitemized balance. Other historical adjustments that changed the rounding basis require their own reconciliation.

Itemize the balances owed to and by the state with `tax.opening`, from the returns, decisions, payment orders and the statement of the account: each obligation by type and period, a debt and an overpayment on one account apart, VAT to recover as carried forward or as a refund asked for. What the records do not itemize is left on its opening item as a question. The first D300 then takes its rd. 38 and rd. 41 from the books. Do it before booking the first payment to the state where the calendar allows; a payment booked first is reversed, the balance itemized and the payment booked again. Until the 2027 rules are in the register, a company with balances towards the state cannot itemize them, nor activate its books, for an opening on 1 January 2027: `tax.opening` reads `ro.taxaccount.obligations` and `ro.taxaccount.accounts` on the opening day and is refused with `RULE_GAP`. See [The tax account](ACCOUNTING_ENGINE.md#the-tax-account-t2).

The replay lab rehearses this takeover from a SAGA dump (`packages/xfactura-replay`, `--saga`): the invoices SAGA held unpaid under VAT on collection the day before the opening are recorded as extracted documents and carried with `vat.carryDeferred` against 473. When they do not explain 4428 exactly, or the VAT profile at their tax points is not stated, the lab keeps 4428 as one carried balance and attributes to it only the return differences it explains exactly, in whole lei; a real takeover resolves those gaps instead.

The lab also names, each by an exact rule, the D300 differences a takeover from SAGA leaves the accountant to settle: a filing that places a Union acquisition on the other of rows 5 and 7 than its SAF-T code (`FILED_ROW_DIFFERS_FROM_SAFT_CODE`, a source inconsistency) or splits the two rows by a larger set of moves (`FILED_ROWS_5_7_SPLIT`, a source inconsistency); row 30 (29 from 2026) as SAGA adds it from the D406 (`UNCODED_PURCHASE_ROW_30`, a source inconsistency); a rate row whose releases of VAT on collection are rounded apart from its other shares (`ROUNDING_SPLIT:CASH_VAT`, an accountant's choice); a refused note of 4426 against 462 without a VAT code that the filing adds to the import row (`REFUSED:TAX_LINE_UNEXPLAINED`, unsupported); a rate row the filing has with refused transactions whose share the D406 states, and such notes, beside the posted shares (`REFUSED:ROW_REBUILT`, unsupported, the refusals it took counted by reason); R28 following R27 (`FOLLOWS_R27_2`, R27's class); and a total over rows of several classes (`ROW_TOTAL` or `CONTROL_SUM`, the comparator's, the rows' causes listed). `ROUNDING_SPLIT:CASH_VAT`, `REFUSED:TAX_LINE_UNEXPLAINED` and `REFUSED:ROW_REBUILT` are readings pending the accountant's answer. A replay cause that a later run no longer observes is withdrawn in the store (`CAUSE_WITHDRAWN`). The conditions are in the replay README (`packages/xfactura-replay/README.md`).

A Q2 filing due after a 1 July cutover is assigned explicitly; accounting-period dates alone do not decide who files it. Existing receipts are imported as evidence, not regenerated as new submissions.

## Staging, activation and incomplete history

Stage imports and run reconciliations without changing official prior books. Activation approves the exact manifest, snapshots and responsibility assignment. `migration.activate` approves the reconciliation manifest by its hash and then fixes the opening entries, with the stock taken in on the opening day; the assignment of responsibilities stays outside it. Prior to activation, abandoning staging leaves the old system unchanged. After official activation, switching back uses a reviewed handback/correction workflow rather than deleting posted history.

If first-half journals/tax history are missing, either establish an explicit partition of old-system responsibility with proven annual continuity and qualified approval, or refuse replacement eligibility. A partition is a limited claim, not full xFactura replacement. Never synthesize a fictional historical ledger to make totals match.

Opening balances/XML/bank extracts cannot independently recover old account/period choices, uninvoiced services, transactions outside e-Factura, settlement intent, deductibility, accruals, asset bases, tax-loss vintages, prior professional judgments or filer authority. Record every such gap and its resolution path.

At the start of the books' first financial year, `assets.takeover` can itemize the opening 28x balances from the evidenced outgoing asset register, after the opening trial balance and cards are recorded and before ordinary postings. Reconcile both gross cost and accumulated depreciation to the opening trial balance. The approver checks the depreciation start convention, rounding and the remaining life of any revalued asset, and confirms the separate fiscal reconciliation. See the [accounting behavior](ACCOUNTING_ENGINE.md#assetsdepreciate-a-months-depreciation).

The existing public invoicer remains available. Browser invoices become source records, not proof of acceptance/payment/posting. Do not merge unrelated companies into one ledger or consume legacy AI entitlements to complete an accounting migration. Retain the original browser export and data until the user removes them explicitly.

[CONFORMANCE.md](CONFORMANCE.md) owns replacement eligibility; [ARCHITECTURE.md](ARCHITECTURE.md) owns immutable records; [ROADMAP.md](ROADMAP.md) owns delivery order.
