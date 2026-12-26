# Delivery roadmap and executable gates

## Agent-first delivery (owner decision, 2026-10-30)

AI agents drive the engine: they gather evidence, propose bookings, ask the questions only a person can answer, and prepare returns. People check, approve and make quick corrections. The engine computes every amount from cited rules.

**Who approves.** The owner approves everyday items. The company's accountant reviews the month and signs the annual statements.
- For an SRL, Legea 82/1991 requires an employee with higher economic studies or a CECCAR member to keep the books (art. 10 alin. (2)–(4)), and that person signs the annual statements together with the administrator (art. 28 alin. (10)–(13)).
- A PFA, II or IF may keep its own books (art. 10 alin. (4^1)).

**Autonomy is earned.**
- People first approve agent proposals in batches.
- A booking template posts on its own only after a measured run of correct shadow bookings, within partner and amount limits. This includes matching payments that already happened.
- It is demoted automatically after a correction.
- Returns, submissions and money transfers always need a person.

**Order:**
1. **Phase 0:** safety fixes and the yearly rule rollover ([ROLLOVER.md](ROLLOVER.md)).
2. **Phase 1, engine plumbing for agents:**
   - intake of any document with checked extraction;
   - bank statements from CSV and PDF;
   - one worklist and a change feed;
   - questions to people;
   - batch approval;
   - booking templates with a track record;
   - earned auto-posting with a kill switch.
3. **Phase 2:** every remaining regime for SRL, PFA, II and IF under about $1M, each module agent-ready from the start: its document types, questions, worklist detectors and template fields.
4. **Phase 3, correctness machinery, running throughout:**
   - two-tier rule review: partner accountants mark rules `interpreted`, which unlocks shadow use; the expert's signed review packets unlock live use;
   - cross-return checks;
   - differential comparison with other software;
   - an agent evaluation harness;
   - release gates per profile.
5. **Phase 4:** the built-in agent on the company's own model key (Anthropic, OpenAI or any OpenAI-compatible endpoint), MCP over OAuth for external clients, and the accounting interface.
6. **Phase 5:** the free hosted launch in the EU, and retiring the legacy paid extraction.

PFA, II and IF are in scope ([PFA_II_IF.md](PFA_II_IF.md)). Excise, fiscal groups, IFRS and medium, large or audited entities stay explicitly unsupported.

## Agent-first backlog

The ordered work after Phase 1 and the first Phase 2 modules, as of 5 November 2026:
- built in Phase 2 so far: determinations and obligation closure, profit tax and the micro ↔ profit transitions, small-entity statements, the remaining PFA work, quarterly D112, the ANAF tax account, the D406 extras, the non-payer branch;
- what exists in detail: [IMPLEMENTATION.md](IMPLEMENTATION.md) and [ACCOUNTING_ENGINE.md](ACCOUNTING_ENGINE.md).

Sizes: S (one focused piece), M (a module), L (several modules' worth). Every module ships its `agent.ts`, cited parameters, review specs for the readings the text leaves open, database guards with attacks, and an official-validator test where ANAF publishes a validator.

### Now: inputs only the owner can supply

| Item | Why it matters |
|---|---|
| Download from SPV every e-Factura message still kept, received and sent, and repeat it monthly (ANAF keeps them about 60 days) | The only document evidence that does not come from the accountant's program. |
| A first conversation with the expert, before any signature: what a signature binds, the open readings the pilot's profile touches, the first keys to read | A signature must survive the yearly renewal of a rule's horizon; the review binding now does ([GOVERNANCE.md](GOVERNANCE.md#renewing-a-review)). The queue holds 67 packets, about 1,023 minutes (26 November 2026). |
| Recruit one partner accountant (CECCAR) who is not the pilot's own, ideally a SAGA or WinMentor user | Unlocks the `interpreted` tier and shadow use, checking the evaluation's expected answers, and an oracle independent of the pilot's books. |
| From January 2027, for the pilot: bank statements as MT940 or camt.053 for every account, a SAGA backup after each monthly close, the filed returns as they are filed | The parallel run and its comparison. |
| The accountant's answers on the bookings the replay could not read (lines filed without a VAT code, an ambiguous code, all-zero notes, a static 4428 balance, the standard account under each subdivided synthetic, instalments to ANAF) | Each stays an open difference until a named person answers. |
| An Anthropic API key with a budget for `bun run eval:record` | The first measurement of a real agent; today only the scripted baseline is scored. |

### The pilot's first close (owner decision, 26 November 2026)

Until the pilot's January 2027 close has been compared with its accountant's filed returns, every lane serves the pilot: waves 3 to 5 below, the agent runtime, MCP over OAuth, chat and hand-built forms for the treatments without one wait. Capture of the pilot's documents starts in January 2027; a model reads the pilot's real documents only when the owner has named it.

| Track | Work | Proof |
|---|---|---|
| Gates | An other-vendor review of the interface rebuilt on 17 November; fetched legal sources kept by hash, never overwritten | `bun run check` |
| Real books | The replay of the filed journals balances over double-entry accounts; D300, then D394, rebuilt from it and compared; a reader of the accountant's invoice tables; one past month booked from its invoices through the engine's own treatments; payroll replayed against the filed D112 figures; a semantic D406 comparison; checks across returns | Every difference classified under a named cause |
| Engine | Tax obligations carried in with their periods (`tax.opening`); a treatment that regularizes deferred VAT carried in unitemized; a storno correcting several invoices in a currency, with goods, with document allowances or with a line that adds to an invoice; reading again a credit note stored before several invoices were read, whose re-import is a `DOCUMENT_CONFLICT` and which `documents.supersede` refuses as XML; an advance deducted by a line allowance; a verified-through period for every return layout; `migration.activate` | Continuation equivalence: a company closed natively and one taken over give the same next return |
| Takeover | The takeover package and a rebuildable staging build with product operations only; a command journal that replays the staging run; the reconciliation proof and manifest of [MIGRATION.md](MIGRATION.md) | Two builds give one ledger hash; a planted difference fails one equality |
| Rules 2027 | Renewal tooling (the keys a company's months read, a per-clause difference between snapshots, the gates run with the clock in January); the rollover in three passes, each extracted twice independently; the 2027 formats as ANAF publishes them | [ROLLOVER.md](ROLLOVER.md) shows no gap for the pass's keys; everything stays `extracted` |
| Review | Done: the binding on what the reviewer judged (the whole packet item and each excerpt's hash), signed renewal records with their importer, the renewal PDF the reviewer signs, retrieval days written by the sources fetch with their history, drift in `.sources/inbox` blocking a draft, and the checks that cut every excerpt again ([GOVERNANCE.md](GOVERNANCE.md#renewing-a-review)). Left: specs for the pilot's keys without one; parameter mutation on those keys; the CIUS-RO rules in the official tests | A horizon extension keeps a signature; a changed excerpt voids it |
| Screens | Agent credentials and the automation switch; SPV archives in Documente; batch approval beside the evidence; storno from an entry; VAT settlement, payments to the state and the month close | Browser flows |

Milestones: by 20 December 2026 the replay balances and D300 is compared for every month it has a format; by 5 January 2027 January is bookable in preview and capture works; by 5 February the provisional takeover reconciles to December's closing balances; on 19 February the January figures are frozen before the filed returns are seen, then compared; activation follows the final FY2026 balances.

### Wave 1: unblock ordinary services companies (November–December 2026)

| # | Module | Content | Oracle | Size |
|---|---|---|---|---|
| 1 | V2 Exempt supplies, pro-rata, capital goods | Built 5 November 2026 ([ACCOUNTING_ENGINE.md](ACCOUNTING_ENGINE.md#exempt-supplies-the-pro-rata-and-capital-goods-v2)): purchases and sales in E, K and G with their legal basis and VATEX reason (D300 rd. 1, 14, 15, 29; D390 L), the option to tax a rent, the provisional pro-rata and its December adjustment (`vat.proRata`), capital goods adjusted on a change of use, each year, on supply and cessation, with their register, art. 304 on a change of regime, art. 306 where the period ended. Left: the special pro-rata, the pro-rata under VAT on collection, art. 306's proportional case and art. 332 (D394 type N, the D406 codes of a pro-rata purchase and of the reverse charge, and account 463 on existing companies followed on 5 November 2026). | DUKIntegrator D300/D394/D390, e-TVA | M–L |
| 2 | V3 Receipts and domestic reverse charge | `receipts.recognize`: a fiscal receipt with the buyer's CUI as a simplified invoice up to the art. 319 limit (source it); VAT from expense reports; receipts in D394; domestic reverse charge (art. 331). Fuel and parking receipts are common to every company. | DUKIntegrator D394 | M |
| 3 | O1 Withholding | D406 withholding codes (today `D406_WHT` refuses any period with dividend or interest withholding; pin ANAF's 16.02.2026 definitions, which add 604040). Rent and IP paid to individuals. Interim dividends (463). Non-resident payees: art. 223–224, residence certificates, treaty rates, D207. | SAF-T kit, D100/D205/D207 validators | M |
| 4 | Wave-1 small fixes | D406 of an EU acquisition or import split over several accounts (404 and 401 among them): `D406_SPLIT` refuses the period, since the parts of `goods.euAcquisition` and `goods.import` name no VAT category as those of `invoices.recognize` do; each part takes the invoice's one category, with its share of the base and VAT, in the journal and in the purchase invoices. An invoice that sells a fixed asset and something else (`ACCOUNT_MIX`). A supplier's credit note received after its month was declared (`TAX_PERIOD_LOCKED`). A car's VAT deducted late by half at 11%, 9% or 5% has no active D406 code. One confirmation for a whole upload of purchases ("primite până la…"): each invoice added after its period ended asks on its own (`HELD_DATE_ASSUMED`). A financial discount in a currency (`DISCOUNT_CURRENCY`). A first financial year starting mid-year (determinations read facts at 1 January). D101 listed for an SRL whose tax regime is unknown. The half-year report in the closure: done with Y1. `cross-border.ts` and `etva.ts` still choose the rate by BT-7. Art. 291 alin. (6) regularisation of advances across a rate change. | existing suites | S each |

### Wave 2: the FY2026 close and the 2027 rollover (December 2026 – February 2027)

| # | Module | Content | Oracle | Size |
|---|---|---|---|---|
| 5 | Y1 Year-end in full | Built 5 November 2026 ([ACCOUNTING_ENGINE.md](ACCOUNTING_ENGINE.md#year-end-in-full-y1)): the annual inventory's lists (OMF 2861/2009) against the books and their cash and fixed-asset differences, impairment on 491 and 29x, provisions (untaken leave, bonuses, litigation, warranties) per obligation with their art. 26 parts, the cut-off review (408/418, 471/472, FX of every monetary item, unbooked SPV invoices, the bank), the half-year report in the closure, the reviewed year close with its database lock, and the 2027 opening checked against the itemized closing snapshot. Left: stock differences (G1), recovering imputations from the salary, releasing 4754, additional depreciation, write-offs and the VAT at a customer's bankruptcy, 4118. | property tests, replay | M |
| 6 | R0 Rollover 2027 | 154 of 156 keys stop on 1 January ([ROLLOVER.md](ROLLOVER.md)): 148 past their review horizon, 6 without a version. Source the December acts (minimum-wage decision, fiscal measures, budget laws) and review the stable keys again. Pin the 2027 return formats as ANAF publishes them: the engine prepares the monthly and quarterly returns through December 2026 and its fourth quarter, and the annual ones through 2025, the periods the format registry has verified ([ROLLOVER.md](ROLLOVER.md#return-layouts-to-pin)); each period of 2027 is a `FORMAT_GAP` until someone checks ANAF's package and extends it, and so is a return already prepared whose format is no longer verified for its period. | texts, new ANAF packages | S–M, calendar-driven |
| 7 | FY2026 forms as published | S1005, S1003 and S1046 for FY2026 (expected January–February 2027) and D212 for 2026 income (due 25 May 2027) are a `FORMAT_GAP` until pinned; nothing is inferred from 2025. D101, D204, D205, D207 and D406's assets file for 2026 are verified through 2025 in the format registry and are a `FORMAT_GAP` too until checked against the forms then in force. | ANAF packages | S each |

### Wave 3: remaining VAT schemes, payroll, profit-tax leftovers (Q1 2027)

| # | Module | Content | Size |
|---|---|---|---|
| 8 | V4 Special VAT schemes | OSS/IOSS (distance sales to EU consumers above €10k, the OSS return); margin schemes (art. 311–312: second-hand goods, art, travel agencies); the agricultural flat rate (art. 315^1). | M ×3 |
| 9 | W1 Payroll extras | Built 5 November 2026 ([ACCOUNTING_ENGINE.md](ACCOUNTING_ENGINE.md#benefits-in-kind-w1)): benefits in kind, the indemnity codes with their payer, tax and CASS, corrections of a posted month with the rectifying D112, garnishments, the administrator's mandate, REGES-ONLINE as an external obligation. With the owner's downloads (5 November 2026): every indemnity percentage of OUG nr. 158/2005, confirmed work accidents (Legea nr. 346/2002, D112 B3 and C3), the voucher limits of Legea nr. 165/2018 and the REGES deadlines of HG nr. 295/2025. Left: unconfirmed work accidents, sick leave with the minimum-wage relief or the part-time minimum, amounts owed by law or a court (tip_rec 2), garnishments below the net minimum wage, REGES suspensions and detachments. | M |
| 10 | Profit-tax leftovers | The annual system with prepayments; sponsorship carried forward (D107 and D101 row 43.2); reinvested-profit and other exemptions and credits; the D700 and D710 writers (both tracked as filed outside today); prior-year rectifications. | M |
| 11 | PFA/IF leftovers | Fiscal receipts in single-entry books; the distribution of the 55.04 tax account; advance invoices outside VAT; the expert's answers on an asset's exchange difference and on card takings over a year's end; an IF with several sources; an IF on a norm (pending the expert); how D212 presents a method change within the year; tax not final at source on declared income. | S–M |
| 12 | Tax-account leftovers | Payment facilities and insolvency; the individuals' single account (55.04); art. 167's offset order; ANAF's month-end interim distribution; D300 row 42. | S–M |

### Wave 4: goods (Q1–Q2 2027)

| # | Module | Content | Size |
|---|---|---|---|
| 13 | G1 Stock | Built 5 November 2026 ([ACCOUNTING_ENGINE.md](ACCOUNTING_ENGINE.md#the-stock-register-g1)): `effect@2` with stock layers and moves (effect@1 hashes unchanged), guarded by the database; items and warehouses; FIFO, LIFO (allowed by OMFP 1802/2014 pct. 96) and the weighted average after each receipt or monthly as dated policies; perpetual and periodic inventory; the NIR on invoices, fiscal receipts and delivery notes with its differences, sales discharged at cost (`sales.issue`), consumption, transfers, returns both ways, the takeover of an existing balance; counts with the art. 304 VAT consequences and imputations (`inventory.stock`), write-downs (39x); the register equals 30x–38x at each close; the D406 on-demand stock file (ANAF's SAF-T kit passes it; MovementOfGoods is not in the monthly file). Left: the retail sale-price method (378/4428, UNSUPPORTED; built in G2), production (built in G4), stock at third parties, compensation of shortages with surpluses, the legal perishability limits, OMFP 2634/2015's annexes 2–3 to download by hand. | L |
| 14 | G2 Retail and B2C | Built 5 November 2026 ([ACCOUNTING_ENGINE.md](ACCOUNTING_ENGINE.md#retail-and-b2c-g2-z-reports-the-retail-price-method-b2c-e-factura)): Z reports read from photos with citations or imported from the register's A4203 export, booked by rate and payment (5311, 5125, 5328), the goods out of stock by article or a person's answer; the register's numbering, fiscal memory and missing days checked at the close; card settlements net of the fee (627); the retail price method (378, 4428 on analytics of their own control kind, apart from VAT on collection; the monthly discharge by K; counts at sale price); B2C e-Factura (sealed CNP or 13 zeros); the invoice for a receipt as one sale; the e-Factura deadline on the worklist; cash registers and their events tracked, never integrated; D300 and D394 op2 through DUKIntegrator, D406's 3803xx. Left: VAT on collection for Z reports, exempt operations and taxes outside the base (SGR deposits), vouchers and other payment methods, an earlier month's receipt invoiced, D406 for receipt invoices (751/310327), imputations, returns, supplier credit notes and transfers at retail price, op2 I2; HG nr. 479/2003, the OUG after 2018, OPANAF nr. 4.156/2017 and the CIUS-RO schematron to download by hand. | M |
| 15 | G3 EU goods, imports, exports | Built 5 November 2026 ([ACCOUNTING_ENGINE.md](ACCOUNTING_ENGINE.md#goods-across-the-border-g3-intra-community-supplies-and-acquisitions-imports-exports)): intra-community supplies (`goods.euSupply`: VIES through `parties.checkVies`, recorded as a document with its answer, the transport presumed under Regulation (EU) No 282/2011 art. 45a or shown by OMFP nr. 103/2016's documents, pending proofs on the worklist for 150 days, the art. 283 tax point, D300 rd. 1, D390 L) and acquisitions (`goods.euAcquisition`: 4426 = 4427 at the invoice or the 15th, the goods into stock, D300 rd. 5/5.1 and 20/20.1, D390 A); imports with the customs declaration as a cited document, the duties into the goods' cost, the VAT paid at customs (rd. 24–25) or deferred under the certificate (rd. 7 and 22); exports with the exit certified (rd. 14); INS's Intrastat thresholds as determinations with their 80% watch, the declarations on the calendar (filed outside, by the 15th) and their data from the books; RO e-Transport's transports and UIT codes tracked; D406 with ANAF's AIC and import codes; D300, D390 and D406 through ANAF's validators. Left: triangular operations (D390 T) and call-off stock, a non-payer's acquisitions and imports, these operations' credit notes and advances, the deferral grounds of art. 326 alin. (4) lit. b)–d), a separate carrier's invoice capitalized into goods already received, INS's XML writer, the e-Transport API, D406 for non-EU partners without a VAT code (06); the owner's downloads: OMFP nr. 103/2016 consolidated, OUG nr. 41/2022 consolidated with ANAF's orders on goods of high fiscal risk, the customs procedure acts (OMFP nr. 4.121/2015 on the deferral certificate). | L |
| 16 | G4 Production | Built 5 November 2026 ([ACCOUNTING_ENGINE.md](ACCOUNTING_ENGINE.md#production-g4-bills-of-materials-work-orders-work-in-progress-the-standard-and-the-actual-cost)): BOMs versioned and dated and work orders (append-only, guarded by the database), the policy `policy.production.cost` (standard or actual), materials given to orders through G1's layers (`production.consume`, 60x against 30x), products handed over at the standard cost or residual ones at net realizable value (`production.output`, 345/341/346 against 711), the month's costing (`production.cost`: direct labour from the payroll by the timesheet's hours or a stated key, overheads by machine hours, labour hours, labour cost or materials with the fixed ones at normal capacity, abnormal waste a person's answer to `production.excess`, the open orders' work in progress counted on 331 against 711, the closed orders' differences on 348 or their products at the actual cost), the work in progress taken back on the month's first day (`production.wipReverse`), the differences spread by the coefficient of pct. 286 (`production.differences`), products sold and returned through `sales.issue` onto 711, counted and written down at the year's end, D406's stock file with movement types 20 and 70 passing the SAF-T validator, the closure covering production once its policy is recorded; three review specs (labour's contributions, a job order's work in progress, the coefficient's period). Left: the intermittent inventory for products, services in progress (332) and agricultural products (347), multi-phase production (semi-finished products into another order) and returns of materials, joint products, partial deliveries at the actual cost, indirect labour as a fixed overhead, borrowing costs (pct. 80), the coefficient by group of stock, a change of cost method within the year, work in progress taken over without its orders. | L |

### Wave 5: leftovers

| # | Module | Content | Size |
|---|---|---|---|
| 17 | F1/X1 | Overdrafts and revolving credit; the calendar for interest-only months; local taxes (rates from the local council's decision as evidence); the environment fund where it applies. | S each |
| 18 | Live e-Factura | The first live call from the owner's session; verifying the Ministry's XMLDSig against a pinned chain. | S–M |
| 19 | Verification follow-ups (5 November 2026) | Left by the full-year tests and the review's fixes ([IMPLEMENTATION.md](IMPLEMENTATION.md#recorded-verification)). Not built (6 November 2026): the CIUS-RO schematron in the e-Factura validation (`.validators/` has the UBL 2.1 schema and EN 16931 only); D406 for a month without any VAT code (refused with `D406_TAX_TABLE`); an origin-regime euro credit note's InvoiceLineAmount at the receivable's rate; a currency return of goods with a credited charge line (`STOCK_CREDIT_CHARGES`); exits valued before a return of goods are not recalculated; `ro.deadline.D100.withholding` cites art. 97 alin. (2) for interest, which is paid when the interest is. Personal data: the money registers, the year-end's partner confirmations, D112's period and sick leave at rest were closed on 6 November 2026; what [SECURITY.md](SECURITY.md#personal-data) still lists as not yet done (totals that state a withheld amount, a viewer's payroll reads, an inventory list naming the people it records). For the expert: 462 and 461 for refunds after a credit note; 310326 or 310324 for a non-payer's sales and 3563xx or 3063xx for its services bought abroad; the REG-310 codes; the rate a credit note in a currency reduces its revenue or expense at, its own date's or its invoice's (`ro.fx.adjustment.books`); the Union scheme's sales in D406, 310340 at the consumer state's rate or 310325 at 0% (`ro.d406.oss`); D406's lines in a currency that no rate gives, split at the receivable's rate with the rest in lei or written in lei, and an invoice line's TaxBase at the tax's rate or the line's (`ro.d406.conversion`); goods back to the supplier, or a receipt reversed, out of a weighted-average pool at their purchase price or at the date's average (`ro.stock.returns`); a purchase received after its tax point's period: D300 rd. 33 or rd. 24–25, D406 in the month of its entry (the ledger 1:1 with the journal) or in the month it was received (ANAF's answers v1.2, Răspuns 3), which would date the entry there too (`ro.d406.late_purchases`), and its VAT at the month's end, on 4426 until the later return or on 4428; the date ANAF places such an invoice by in the pre-filled e-TVA, its issue or its receipt; the deduction at a pro-rata of a purchase received in the next year (`PRORATA_LATE_YEAR`), at the provisional pro-rata of which year. | S each |
| 20 | Individuals known by CNP (December 2026) | Left by the partner of a document naming a person ([ACCOUNTING_ENGINE.md](ACCOUNTING_ENGINE.md#documents-from-pdfs-and-photos)). (a) An individual recorded without a code, whose CNP was only sealed with `parties.recordCnp`, is not found by that CNP: a document, an e-Factura or the invoicer's export naming the person records a second partner, and `parties.recordCnp` accepts the same CNP on it, so the D406 would identify two partners by one CNP. Fix without a schema change: before recording an individual (`partyFor`, the invoicer's `buyerParty`), open the sealed CNPs of the company's individuals without an identifier (`acc_party_cnps`) and reuse a match; refuse `parties.recordCnp` when another partner already holds that keyed identity or that sealed CNP. (b) A document (`documents.record`) or an e-Factura (`invoices.import`, the SPV) naming the thirteen zeros of a person who gave no CNP, or thirteen digits that are no CNP, is refused by the database guard (`ACCOUNTING_INVARIANT`, `inv:party_cnp`), while the invoicer's import records such a buyer as an individual without an identifier: give the zeros that partner here too, and the others a typed refusal. (c) and (d), the invoicer's buyer code written with a `CNP` label and the D394 reading such a code, were closed on 11 December 2026: the invoicer's partner and the D394 read the code as `partyFor` does, and the document keeps it as the invoicer wrote it, so its SPV copy matches. (e) A foreign partner whose code is thirteen digits passing a CNP's check is kept and shown as it is. (f) Partners recorded before 11 December 2026 from a document, an e-Factura or the invoicer's export keep a CNP printed in their name, or a code holding one (a labelled code kept as a company's, `CNP1800101400016`), and every read that names them shows it; no data step corrects them. Their documents' bodies, citations and checks are masked at read for callers who may not read personal data (`maskCnps`); the partners' names and codes are not. (g) A code that writes a CNP's groups with slashes (`1800/1014/00016`) is no CNP to `cnpOfCode`, which reads only spaces, dots and hyphens between them: a registry number (`J40/1234567/2020`) is thirteen digits in groups too, one in eleven of which would pass the check digit, so a company's e-Factura would be taken for a person's. Such a code is kept and shown as a company's code, as before 11 December 2026. | S each |
| 21 | A banking day without a BNR rate | A banking day on which BNR publishes no rate has no way past yet: every operation due at its rate stays blocked (`FX_RATE`). | S |
| 22 | Land and other assets without depreciation | An asset on 2111 (and one held for sale or under construction) has no depreciation, book or fiscal; today a card needs a depreciation account and a life of 1 to 1,200 months, so land is registered with an invented life or left out. Design: `acc_assets` takes a nullable `depreciation_account`, `expense_account`, `life_months` and `fiscal_life_months`, all null together or none, by a migration that rebuilds the table with a CHECK allowing null only for a non-depreciable account (`2111`), existing rows unchanged, and `acc_asset_fiscal.life_months` null for the method `none`; the guard against changing a posted card stays. `assets.register` takes `depreciable: false`, refused for any other account, and records the fiscal basis `none` with the entry value as its fiscal value (art. 7 pct. 44 lit. c)). `assets.depreciate`, the opening takeover and the worklist's gaps skip such a card; `assets.derecognize` books the whole value on 6583; impairment (2911), inventory, the S1003 and S1005 asset tables and D406's annual asset file read zero depreciation and no life (D406's life element to be checked against ANAF's validator). Improvements to land (2112) stay depreciable. A card registered with an invented life is reversed month by month in the open year and through 1174 for closed ones, then registered again. | M |
| 23 | Preparation leftovers | What `books.prepare` leaves to an agent or a person ([ACCOUNTING_ENGINE.md](ACCOUNTING_ENGINE.md#preparation)): advances paid and received before their invoice; goods for stock, from the quantities the invoice states and the catalogue; credit notes and their refunds; exchanges between the company's currencies; the payments of a PFA, II or IF to the state; ANAF's list of Treasury accounts by budget code, registered as an act, which the codes of VAT and CAM the matcher knows are to cite, so that VAT's payment needs no equal amount and other taxes are recognized. | M |

### Correctness track (runs alongside every wave)

| Item | Content |
|---|---|
| Expert reviews | Send packets as the queue ranks them. Write specs for the 85 keys that have none, so the queue can score them. Partner accountants raise rules to `interpreted`. |
| Cross-return checks | A registry run in the `declarations.authorize.request` preview: D300↔D394, D300↔D406↔trial balance, D112↔payroll↔421/431/444, D100↔4418/446, D205↔D100s, D204↔D212s, F10↔trial balance, D101↔fiscal register. |
| Readiness report per profile | `scripts/conformance/report.ts`: preview, shadow or live per company type, from the register and the recorded proof ([CONFORMANCE.md](CONFORMANCE.md)). |
| Parameter mutation tests | `scripts/mutate-params.ts`: perturb each version; a mutant no test catches enters the review queue. |
| Differential comparison | SAGA, WinMentor or Ciel outputs from the partner accountant, compared field by field (`scripts/differential/`, kept in `.private/`). |
| Pilot replay | The pilot company's quarter and FY2025, against its filed returns and its accountant's books. |
| Agent evaluation | Record real-model runs. Add worlds for a non-payer, a profit-tax SRL, a small entity, a PFA on a norm and an IF. The partner accountant checks the expected answers. |
| Rounding of a currency batch | A bank's entry that pays several invoices in a currency is converted once, its parts one by one: the remaining 0.01 leu goes to 6651 or 7651 as an exchange difference. Book it as rounding, by a new version of the settlement treatments, so that proposals already recorded keep their hashes. |
| Validator hygiene | ANAF publishes new validator versions often (D112 J27.0.8 on 3 November 2026). Check the packages monthly. Note that some validators don't check arithmetic (S1003 2025, D406 balances), so the engine's own checks are the only line there. |
| Test speed | Reuse one Java process in the official-validator suite; agents run only the affected tests while working and the full set once; keep the machine awake during long runs. |

### Product track: Phase 4, after Phase 2 unless the owner moves it earlier

| Item | Content | Size |
|---|---|---|
| Agent runtime | `engine/agent/`: providers for Anthropic, OpenAI and OpenAI-compatible endpoints; the `Keyring` with key ids; egress records; limits and a three-level kill switch; the run loop (intake, worklist, ask, propose, report); run records. | L |
| MCP over OAuth | An authorization server with PKCE and client ID metadata documents; a consent screen; short-lived tokens bound to grants; scopes matching toolsets; live checks from Claude.ai, Claude Code and ChatGPT. | M |
| Interface | Built (17 November 2026): the shell with Acasă, De verificat, Întrebări, Documente, Bancă, Registre, Declarații and Setări, the company setup, the journal entry grid, evidence beside the effect. Left: one schema-driven form for the treatments without their own, creating and revoking policies and templates, SPV archives, batch approval with exact totals, storno, the month-end actions, the accountant portfolio, camera upload. | L |
| PDF page images | `evidence.render` for providers without PDF input: PDFium compiled to WebAssembly (MIT) or MuPDF (AGPL, which would settle ADR 0004). | S |
| Chat | Streaming chat with a per-member grant; citations checked against tool results. | M |

Phase 5 (hosting, sign-up, quotas, backups, retiring the legacy extraction) stays set aside until the owner reopens it.

### Decisions the owner still owes

1. Whether to build Phase 4 for services SRLs and PFAs before the goods wave. That would change the "all regimes first" order.
2. The PDF renderer licence (PDFium or MuPDF).
3. Whether reviewers' names and CECCAR numbers may be published in the repository (`--publish-identity`).
4. Hosted identity (standalone Better Auth or the Piatra handoff), before Phase 4.
5. Whether AMEF cash registers and e-Transport are integrated or only tracked (the recommendation is tracked first).

## Sequencing

Keep the public invoicer available. Agents perform routine work through the same typed command API used by the application. The UI primarily verifies evidence, exact effects, decisions and results; manual accounting remains available without a model. Every domain feature needs an API/tool capability and a corresponding review projection.

This file owns planned delivery and acceptance gates. [IMPLEMENTATION.md](IMPLEMENTATION.md) owns the current capability inventory and recorded proof; [ACCOUNTING_ENGINE.md](ACCOUNTING_ENGINE.md) owns exact implemented behavior. Proposed outcomes in [FEATURE_VISION.md](FEATURE_VISION.md) do not establish released coverage.

The product completion target is one company's complete applicable accounting cycle: reviewed opening books and tax history → economic facts → accounting/fiscal treatment → reconciled books and subledgers → calculated tax positions → monthly/quarterly/annual outputs → authorized external fulfillment and receipt tracking. A domestic-services SRL must be able to complete a full year on its selected VAT and income-tax branch. Broader payroll, stock and production claims require their own complete facets and interactions.

Do not infer completion from invoice variants, migrations, test counts, arbitrary balanced journals or the existence of API/MCP. A new increment must close a named coverage gap or a demonstrated correctness/security defect. The nine steps are dependency order, not equally sized percentage points.

| Order | Deliverable and exit condition |
|---|---|
| 1 | General foundation: sourced/versioned chart and analytical accounts, financial years separate from the company and fiscal years, arbitrary balanced opening/general proposals, dated registrations, policies/rules and obligation catalogue. Schema changes are generated Drizzle migrations from the kernel baseline ([ADR 0012](adr/0012-baseline-reset-and-oracles.md)); posted history and its hashes are preserved. |
| 2 | Evidence to ledger: incoming/outgoing e-Factura XML/archives; VAT and non-VAT sales, purchases and linked credit notes; counterparty positions; partial/grouped settlements, bank fees, multiple accounts, cash and CSV/MT940/camt. Deferrals, advances, accruals and unbilled sales, removed in the kernel switchover, return here as treatments. Proof reconciles source totals, tax amounts, ledger and open items without duplicate recognition. |
| 3 | VAT and FX: cash VAT, recoverability/pro-rata, adjustments, registration changes, EU/special-VAT branches, imports/exports and independent accounting/VAT/settlement rate dates. Prove VAT registers and their declaration mappings across transitions and periods. |
| 4 | Assets and financing: acquisitions, depreciation, disposals, separate fiscal bases, leases, loans, interest, owner loans/dividends and withholding. Prove accounting/fiscal differences and settlement controls. |
| 5 | Native payroll: contracts and effective changes, gross-to-net, employer costs, absence/leave, benefits, corrections, liabilities/payments and D112 mappings. Version every calculation input and rule; independently reconcile payroll to ledger and return. |
| 6 | Native stock and production: warehouses, quantities/units, receipts/issues/transfers/returns, approved valuation policies, inventory counts, BOM/work orders, consumed materials/labor/overheads, finished goods and work in progress. Reconcile quantity/cost subledgers to the general ledger and reporting. |
| 7 | Tax and year close: both microenterprise and profit-tax branches, fiscal adjustments, loss vintages, credits, payments, withholding, prescribed fiscal register, annual close and reviewed opening roll-forward. Execute FP-01–05 and independent regime/transition/mutation cases. |
| 8 | Reporting and official packages: required journals/ledger/inventory/trial balances, applicable D100/D101/D112/D300/D301/D390/D394/D406 and conditional reports; annual statements and supporting documents. Pin schemas and official validator/PDF tools, reconcile content, export an exact signing/submission package and track imported receipts. |
| 9 | Replacement proof: MIG-01 continuity and responsibility, independent fiscal review, quarterly/year-end reference outputs, real-company parallel closes, complete obligation closure and restore/replay. Approve only the exact covered company, interval and version combination. |

Run steps in this order, carrying forward existing evidence, API/MCP access, exact approvals and tests. Within a step, deliver bounded vertical workflows with explicit exclusions. Do not label a generic journal capability as complete support for payroll, stock, VAT or a declaration. Step 2 needs a finite supported-month exit fixture and an explicit register of remaining scenarios; it must not expand indefinitely through unrelated document variants while later modules remain absent.

Initial verification covers 2025 and 2026. Historical opening balances and tax vintages need retained authority; later annual formats remain pending until published and independently checked. Both VAT and non-VAT, micro/profit taxation, payroll and manufacturing remain committed scope, not unspecified future product ideas.

The existing capability API and scoped-credential MCP are infrastructure already available to every new accounting module. The built-in agent and MCP over OAuth follow the accounting modules (Phase 4 above); AI billing is outside the sequence. The UI verifies actual evidence/effects; do not grow a second manual accounting application alongside the engine.

Filing fulfillment initially uses external signing/submission of the validated official package and receipt import. Reserve explicit authorization for exact artifacts and keep prepared/validated/exported/submitted/accepted states distinct. Direct submission automation is not a prerequisite.

## Definition of a complete company cycle

For an exact company, claimed interval and profile combination, demonstrate all of the following:

1. Company identity, financial/fiscal years, dated registrations, accounting policies and relevant business facts are evidenced. Unknown facts have an owner and resolution path; absence of records does not imply non-applicability.
2. Opening books, material open items and fiscal history reconcile, including carried losses/credits/bases and responsibility for obligations spanning a migration cutover.
3. All in-scope economic facts have supported treatments and source lineage. Bank/cash, receivables/payables and every relevant accrual, asset, payroll or stock control reconcile without unexplained differences.
4. Accounting result and each applicable tax position are calculated and independently reconciled. Amounts paid, amounts declared, tax credits and outstanding liabilities remain distinct.
5. Applicable statutory records, periodic declarations, annual statements and supporting documents can be reproduced from approved snapshots, using the correct period-specific formats and official validation tools.
6. Required preparers, reviewers, management signers and authorized submitters are identified. Exact packages can be handed off for signing/submission, and pending, rejected, accepted or uncertain outcomes are retained with the actual receipts. Direct submission automation is optional.
7. Independent fiscal expectations, interaction/mutation cases, real-company parallel closes and annual comparisons support the claim. Export and fresh restore preserve every source, approved version, carry-forward and unresolved external attempt.

Even a company without employees, assets or stock must pass its applicable annual tax/reporting and inventory-verification requirements. Those exclusions do not turn a monthly bookkeeping fixture into a complete accounting system. [CONFORMANCE.md](CONFORMANCE.md) owns the formal replacement gate and [REGULATORY_BASELINE.md](REGULATORY_BASELINE.md) the dated planning findings.

## Foundation acceptance contract

These requirements define the foundation rather than a new request to rebuild working primitives. Use the current evidence in [IMPLEMENTATION.md](IMPLEMENTATION.md) and complete its remaining review/applicability gaps.

1. Source the general chart and represent postable accounts, groups and company analytical accounts; retain source/hash/version and avoid unsupported claims of a reviewed current consolidation.
2. Separate financial/fiscal years from company identity. Require an explicit report year when several exist; never sum repeated annual opening balances.
3. Generalize evidence-backed opening/general proposals and linked adjustments to arbitrary supported general-ledger accounts. Approval binds the full exact lines, dates, source and year.
4. Preserve existing evidence, fact/proposal hashes, approved entries, idempotency and database guards through a populated-book upgrade, export and restore.
5. Run independently specified sales/purchase posting fixtures for VAT and non-VAT in both 2025 and 2026, alongside stale approvals, closed periods, cross-company access and direct balanced-tampering failures.
6. Expose configuration, proposals, exact posting effects and year reports through the shared API/MCP. Reuse the existing review screen.
7. Add effective-dated policy/rule/obligation records and move to the document-to-ledger workflow. Independent fiscal review remains required before any conformance claim.

## A1 regression fixture

1. Create a domestic non-VAT profit-tax services SRL. Import approved opening entries: debit bank 1,000.00 RON, credit paid-in capital 1,000.00 RON.
2. Retain a synthetic domestic supplier invoice for 100.00 RON with no VAT and its source metadata/hash.
3. Review the accounting interpretation and post debit services expense 100.00 RON, credit supplier payable 100.00 RON. Preserve the distinct fiscal interpretation/position reference.
4. Import a statement starting at 1,000.00 RON, containing the 100.00 RON payment and ending at 900.00 RON. Match and post the payment.
5. Show bank 900.00 RON, supplier payable zero, expense 100.00 RON, capital 1,000.00 RON and a balanced trial balance, with traceable evidence.
6. Reimport/retry without adding entries; restart and reproduce results. A second company/user cannot read or mutate any record.
7. Run the same domain commands from API and UI. No AI, payment collection, live ANAF authorization or global plugin framework is needed.

## A1b full periodic fixture

This fixture spans the ledger, VAT and official-reporting steps. Passing its posting/reconciliation subset does not complete its declaration, source-authority or receipt requirements; [IMPLEMENTATION.md](IMPLEMENTATION.md) records the actual subset proved. The full fixture remains an integration exit condition as those modules arrive.

Use one normal-VAT RON company with an approved source/configuration snapshot and a fixed period-specific oracle:

1. Receive supplier e-Factura XML with a conflicting rendered PDF; record a source-authority decision without erasing either source.
2. Recognize a reviewed service purchase and its accounting/fiscal/VAT treatment.
3. Import a partial bank payment and separate bank fee; preserve the payable and distinguish payment timing from VAT treatment.
4. Close the first month and create its applicable D300/D394/D406 outputs from the same ledger and tax-position snapshot.
5. Receive a linked credit note in the following month; produce the reviewed cross-period accounting/tax effects.
6. Introduce an error discovered after close. Use the approved correction procedure, preserve the old closed snapshot/artifacts, invalidate stale approvals and produce the applicable revised outputs.
7. Retry imports/jobs, inject a lost submission response and verify that the system neither duplicates records nor claims receipt acceptance.

The oracle specifies complete amounts, source/rule versions, statement/control balances and expected reporting artifacts. Official tools validate complete applicable outputs before the corresponding public reporting claim; a fragment/shape test is explicitly labeled and never presented as that proof.

## Accountant adoption and pilot

Recruit an accounting partner alongside the accounting work. Obtain consented opening balances, tax-history registers, representative statements, source documents and reference outputs. Publish only synthetic or explicitly cleared anonymized cases.

Deliver a minimal accountant portfolio with the first real-company parallel pilot. Show only available company/period freshness, missing evidence, bank differences and blocked work; add pending/rejected filings when fulfillment exists. Every count drills into actual authorized records, and revoked membership removes access immediately. Extend the same view for step 9 replacement proof. Full firm billing/staff orchestration is not required.

Preserve the migration process in [ARCHITECTURE.md](ARCHITECTURE.md): reviewed opening position, separate tax-history evidence, control reconciliation, retained originals and explicit activation. Do not infer historical books from XML or require a legacy paid-AI conversion to migrate accounting.

## Module backlog

This is the local delivery backlog. Work-item IDs identify required outcomes, not implemented endpoints or external tracker issues. A module's required accounting/fiscal operations remain deterministic and available without AI.

| Priority / ticket | Required proof | Delivery |
|---|---|---|
| P0 GL-01 | Retain working accounts/years/general postings; finish current chart consolidation and clause-to-control review. Generic journal access must not advertise automatic module coverage. | Step 1 |
| P0 CFG-02 | Evidenced fiscal vector, reporting periodicity, relevant activities/locations, professional authority and historical registration correction/supersession. A corrected history identifies affected interpretations and approvals. | Steps 1–3 |
| P0 DOC-01 | A complete supported domestic RON service month for VAT/non-VAT purchase/sale: sources, account classification, positions, partial/grouped payments, fees/refunds and close controls reconcile. Allocation to supported expense/revenue accounts is explicit; importing all purchases must not classify them all as 628 services. | Step 2 |
| P0 DOC-08 | Remaining document/period decisions: source-linked price corrections and correction formats, positive reversal of storno, broader line/account classification, uncompleted milestones and mid-month service changes. Scope each treatment; preserve unsupported facts and original sources. Historical tax/annual effects depend on the later fiscal/correction modules. | Steps 2/3/7 |
| P0 VAT-01 | Normal/special/cash VAT, reduced/exempt/out-of-scope distinctions, full/partial/no recovery, mixed use/pro-rata, advances, corrections and effective-dated registration transitions. Independent fixtures prove eligibility, tax point, deduction and register effects. | Step 3 |
| P0 FX-01 | Original-currency amounts, source/rate/date provenance, distinct accounting/VAT conversion, partial settlement differences, period-end revaluation and reversal/correction. Ledger, positions and reports reconcile at exact declared precision. | Step 3 |
| P0 INTL-01 | Domestic/foreign service and goods branches, EU/special identification, reverse-charge cases, imports/exports and applicable reporting mappings. A foreign SaaS invoice must trigger the correct supported branch or an explicit gap. Marketplace/OSS/IOSS or other specialized regimes require separately reviewed extensions before the corresponding company is covered. | Step 3 |
| P0 ASSET-01 | Asset acquisition/capitalization, accounting and fiscal bases, useful lives/methods, depreciation, improvements, impairment/disposal and itemized control reconciliation. Prove reporting inputs without collapsing fiscal depreciation into book value. | Step 4 |
| P0 FINANCE-01 | Loans, interest, financing fees, leasing classification/schedules, repayments and lender/counterparty controls under reviewed policies. Separate principal, interest, cash settlement and tax treatment. | Step 4 |
| P0 OWNER-01 | Capital/equity movements, shareholder loans, reviewed distributions/dividends, withholding, payment and reporting dependencies. Preserve period and recipient status and prevent distributions being treated as ordinary service costs. | Steps 4/7/8 |
| P0 PAY-01 | Native employee/contract history, gross-to-net, employer costs, leave/absence, benefits, corrections, liabilities/payments and payslips. Independently reconcile calculations to postings and D112 content; employee data has separate access/egress controls. | Steps 5/8 |
| P0 STOCK-01 | Item/unit/warehouse records, receipts/issues/transfers/returns, supported valuation policies, stock counts/differences, write-downs and cost of goods sold. Quantities, valuation layers and GL controls reconcile; browser-local invoicer inventory is not this subledger. | Step 6 |
| P0 PROD-01 | Versioned BOMs/work orders, material/labor/overhead consumption, yield/scrap, finished goods, work in progress and cost variances. Prove quantity/cost lineage to stock, payroll/purchases and the general ledger. | Step 6 |
| P0 TAX-MICRO-01 | Effective-dated microenterprise eligibility, tax base/exclusions, periods, changes of regime, liabilities/payments and return mappings. Use reviewed rules and evidence; revenue alone cannot select the regime. | Step 7 |
| P0 TAX-PROFIT-01 | Accounting-to-tax bridge, nondeductible/limited expenses, fiscal depreciation, loss vintages/utilization/expiry, credits/reliefs, quarterly/annual calculations and corrected returns. Prove the prescribed fiscal register and loss/credit/payment continuity separately. | Step 7 |
| P0 CLOSE-01 | Year-end accruals/deferrals, provisions/impairments, relevant annual inventory evidence, supported prior-period error/materiality decisions, result closing and controlled opening roll-forward. Reconcile every carried subledger and fiscal position across years. | Step 7 |
| P0 REPORT-01 | Complete period-specific Registrul-jurnal, Registrul-inventar, Cartea mare, statutory trial balance, balance sheet/P&L and applicable annual statements/disclosures/supporting documents. Generated content reconciles to approved books and tax positions. | Steps 7–8 |
| P0 CONF-01 | Obligation closure; EU-service, VAT-transition, non-VAT D406 and unknown facts fail closed. | From step 1; full gate by step 9 |
| P0 FISC-01 | Effective-dated legal/calendar/register authority, official source snapshots, statutory turnover bases, reporting periods/deadlines and independently approved expected results. Changes produce impact reports and signed fiscal-package releases. | Steps 1/3/7/8 |
| P0 FISC-02 | Calculated fiscal interpretations and distinct adjustments, bases, credits, loss vintages and actual tax payments with immutable correction lineage. Reference-only records cannot satisfy this ticket. | Steps 4/7 |
| P0 LEDGER-01 | Accrual/later-invoice/credit-note links; FP-01/02 avoid cross-period duplicate recognition. | Step 2 |
| P0 TEST-01 | Independent legal/expected oracles and deliberate fiscal/period mutation failures. | Every step |
| P0 FILING-01 | Actual official artifact generators, versioned field mappings, pinned validators, reconciled full content, required signatures/supporting files, exact external handoff and imported pending/rejected/accepted receipts. Preparation, validation, authorization, submission and acceptance are separate states. | Step 8 |
| P0 CONDITIONAL-01 | A reviewed applicability decision and complete path for each other triggering obligation, including relevant withholding/registration reports and, for later profiles, Intrastat, e-Transport, e-TVA comparison or employment-registry interfaces. Retain explicit exclusions until their independent source/format/fulfillment proof exists. | Affected module/step 8 |
| P0 MIG-01 | Signed handover, current-year/tax continuity and exact controls; missing history blocks activation. | Step 9 |
| P0 PILOT-01 | Consented real-company parallel monthly closes, reviewed quarterly/year-end outputs and exact-company replacement decision. Record failures, exceptions and unresolved historical/external responsibilities. | Parallel pilot through step 9 |
| P1 UX-01 | Minimal accountant exception portfolio with real authorized drill-down; owner views distinguish money, accounting result, estimated/approved taxes and fulfillment. | First real-company pilot; extend through step 9 |
| P1 MGMT-01 | Reconciled P&L, balance-sheet and cash/aging views; optional project/customer/product dimensions and documented allocation policies can extend them without changing statutory books. | Reporting foundation in step 8; dimensions by relevant module |
| P1 CONF-02 | Independently prove combined VAT/currency/time/EU/asset/payroll/stock regimes. | Each affected step |

Each row is refined into reviewable vertical tickets when its step starts. Keep its status/evidence in [IMPLEMENTATION.md](IMPLEMENTATION.md), including partially completed mechanics. [FISCAL_FIXTURES.md](FISCAL_FIXTURES.md) owns the candidate cases, [MIGRATION.md](MIGRATION.md) the handover proof, and [REGULATORY_BASELINE.md](REGULATORY_BASELINE.md) the dated authority.

## Official reporting delivery

The form list is a planning catalogue, not a statement that every company files every form. The applicability engine selects the actual company/period set; conditional obligations cannot be omitted because a company is below the commercial revenue target.

| Output family | Required inputs and completion proof |
|---|---|
| D100 / D101 | Approved applicable tax positions, payments, adjustments and fiscal history; independently calculated expected amounts, annual/rectifying behavior and exact official validation. |
| D300 / D301 / D390 / D394 | Supported registration, domestic/foreign transaction and timing branches; purchase/sale VAT registers, deduction/reverse-charge/correction mappings and source-to-field reconciliation. |
| D406 SAF-T | Correct covered master records, accounting transactions, document/payment and applicable asset/stock data; official schema/content checks and control-total reconciliation. Passing XML syntax alone is insufficient. |
| D112 | Reviewed payroll/recipient history, effective rules and corrected periods; reconciliation to payslips, liabilities and GL, followed by official artifact validation. |
| D205 / D207 / D107 / D700 and other triggered reports | Evidenced recipient/event/registration facts, actual applicability and period-specific mappings. Do not derive them solely from an account balance or assume non-applicability. |
| Annual statements and accompanying documents | Correct accounting category, approved closing snapshot, year-specific forms and required disclosures, inventory/management approvals and signing/supporting-file procedures. A previous year's package is not the specification for an unpublished year. |

For every applicable output: pin the legal/form version → establish independent expected content → implement deterministic mapping → reconcile source/ledger/tax totals → run official validators → review/authorize exact bytes → export a signing/submission package → import actual receipts → retain corrections and unresolved attempts. A direct connector can be added later without changing that contract.

## Turning the feature vision into releases

[FEATURE_VISION.md](FEATURE_VISION.md) owns V01–V19 outcomes and their product boundaries. Existing ledger/source/API primitives support further development; they do not make the complete outcomes implemented.

| Prerequisite | Features it enables |
|---|---|
| Reliable current sources, positions and permissions | Evidence drill-down, clearer matching and the minimal exception portfolio; grounded explanations can begin only over actual supported data. |
| Complete relevant subledgers and closing controls | Continuous-close preparation, safe review batches, project/product costs and company comparisons with explicit access. |
| Calculated fiscal positions and official mappings | Tax visibility, business-change previews, filing readiness, authority-position comparison and correction impact. |
| Migration continuity, signed versions and complete recovery | Migration assistance, reproducible filing/audit packages and portable full-company archives. |
| Demonstrated domain coverage plus reviewed policy/provider contracts | Built-in L0/L1 assistance first; governed L2+ automation later. Forecasts, outbound follow-up and new integrations remain separately scoped candidates. |

PFA, II and IF are in scope with their own single-entry books, profiles and obligations. Other entity types, such as SA or nonprofit organizations, need separate accounting frameworks, conformance profiles and reviewed obligations; they are not in scope. Do not advertise support for an entity type before its profile exists.

## Launch gates and dependencies

- Independent fiscal reviewers, a consenting pilot and signed expected outputs are required for fiscal claims.
- Profile/corpus/schema compatibility, official validators, reproducible reports, security controls and recovery evidence must pass.
- RO-SRV-01-FULL-YEAR passes complete obligation closure, independent fiscal conformance, migration/source integrity, authorized fulfillment and funded recovery/capacity gates for the exact company/interval. No single ledger-close result or confidence score substitutes.
- Every required output has the applicable format/rule, reporting period, responsible qualified/authorized actors and exercised submission/guided-handoff/receipt path. Future acceptance is tracked when due; unpublished annual formats remain explicit gaps or assigned external responsibilities.
- Free hosting has a funded admission/support envelope; exact figures are operator inputs, not invented estimates.
- Licensing targets have a rights/dependency/boundary review before relicensing or applying new package licenses.
- The maintained reference self-host deployment starts without Piatra secrets and completes install/upgrade/export/restore checks.

Track executable work in one implementation tracker when tickets begin; keep this roadmap focused on delivery gates rather than appending dated status blocks.

## Work outside this sequence

The built-in agent and MCP over OAuth are now Phase 4 of the agent-first order above. Direct ANAF submission automation, deployment expansion and managed-AI billing still have separate backlog items. Existing operating/security requirements still apply to any live service. Fiscal completeness and the committed native accounting modules take priority.
