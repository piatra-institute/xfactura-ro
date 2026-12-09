# Migration handover and production activation

This is the required MIG-01 handover specification. The implemented opening-entry, source-retention, export and local backup/restore mechanics do not constitute a complete historical importer or a signed company migration/activation workflow. [IMPLEMENTATION.md](IMPLEMENTATION.md) owns that coverage boundary; [ROADMAP.md](ROADMAP.md) owns the remaining delivery work. Migration assistance in the [feature vision](FEATURE_VISION.md) must produce this proof rather than conceal missing history.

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

A Q2 filing due after a 1 July cutover is assigned explicitly; accounting-period dates alone do not decide who files it. Existing receipts are imported as evidence, not regenerated as new submissions.

## Staging, activation and incomplete history

Stage imports and run reconciliations without changing official prior books. Activation approves the exact manifest, snapshots and responsibility assignment. Prior to activation, abandoning staging leaves the old system unchanged. After official activation, switching back uses a reviewed handback/correction workflow rather than deleting posted history.

If first-half journals/tax history are missing, either establish an explicit partition of old-system responsibility with proven annual continuity and qualified approval, or refuse replacement eligibility. A partition is a limited claim, not full xFactura replacement. Never synthesize a fictional historical ledger to make totals match.

Opening balances/XML/bank extracts cannot independently recover old account/period choices, uninvoiced services, transactions outside e-Factura, settlement intent, deductibility, accruals, asset bases, tax-loss vintages, prior professional judgments or filer authority. Record every such gap and its resolution path.

At the start of the books' first financial year, `assets.takeover` can itemize the opening 28x balances from the evidenced outgoing asset register, after the opening trial balance and cards are recorded and before ordinary postings. Reconcile both gross cost and accumulated depreciation to the opening trial balance. The approver checks the depreciation start convention, rounding and the remaining life of any revalued asset, and confirms the separate fiscal reconciliation. See the [accounting behavior](ACCOUNTING_ENGINE.md#assetsdepreciate-a-months-depreciation).

The existing public invoicer remains available. Browser invoices become source records, not proof of acceptance/payment/posting. Do not merge unrelated companies into one ledger or consume legacy AI entitlements to complete an accounting migration. Retain the original browser export and data until the user removes them explicitly.

[CONFORMANCE.md](CONFORMANCE.md) owns replacement eligibility; [ARCHITECTURE.md](ARCHITECTURE.md) owns immutable records; [ROADMAP.md](ROADMAP.md) owns delivery order.
