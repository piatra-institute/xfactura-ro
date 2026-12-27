# PFA, II and IF: sourced specification and architecture proposal

Prepared 30 October 2026 for the xFactura engine (`packages/xfactura-core`, `packages/xfactura-api/source/engine`). Sections 0–6 are the research; §7 records what was then built (phases P0–P3, including D212; the web form's structure is in [D212_WEB_FORM.md](D212_WEB_FORM.md)).

**Status of every value below: `extracted`.** An expert contabil has not reviewed any of it. Where a value comes only from a secondary source, or from an official text that disagrees with another official text, it is marked **[SECONDARY]** or **[CONFLICT]**. "Code" means Legea 227/2015 privind Codul fiscal, as consolidated by ANAF (text updated through Legea 204/2026). "Norme" means its methodological norms (HG 1/2016 as amended), from the same file.

---

## 0. Sources read

| Id (proposed) | What | URL | SHA-256 | How read |
|---|---|---|---|---|
| ANAF/Cod-fiscal-consolidat | Codul fiscal + norme, ANAF consolidation (last update Legea 204/2026) | https://static.anaf.ro/static/10/Anaf/legislatie/Cod_fiscal_norme_2023.htm | aba0c753fd326414d4327af00bc56269024a9c248857096aef7354a68013e7c1 (repo `.sources/`, same hash as register) | full text, HTML stripped locally |
| OMFP170/2015 | Reglementări contabile privind contabilitatea în partidă simplă (MO 139/24.02.2015) | https://static.anaf.ro/static/10/Anaf/legislatie/OMFP_170_2015.pdf | 158d5ad1647f0fc613c0315bc09fd3a99494e189d717444f01b2d95f5eedfd37 | full |
| OMFP3254/2017 | Registrul de evidență fiscală (MO 10/05.01.2018) | https://static.anaf.ro/static/10/Anaf/legislatie/OMFP_3254_2017.pdf | 4b241a874d513dce4559dfa326afc72ff355fa91306969463d78f937d3c3b0d2 | full |
| OMFP925/2017 | Nomenclatorul activităților pentru norme de venit | https://static.anaf.ro/static/10/Anaf/legislatie/OMFP_925_2017.pdf | 42cf3241aa5aac83b8125d9a7ab302ada5013417cc0a3f570c88b2d320695172 | header only |
| OMF1960/2025 | Modifies OMFP 925/2017 for CAEN Rev. 3 (MO 1215/30.12.2025) | https://static.anaf.ro/static/10/Anaf/legislatie/OMF_1960_2025.pdf | c2b018724003861220f3f2b242d11718d8be33f307ed72c4f1efaac0d1fab10d | header; "applies from income of 2026" is [SECONDARY] (contabilul.manager.ro) |
| OMFP2634/2015 | Documentele financiar-contabile | https://static.anaf.ro/static/10/Anaf/legislatie/OMFP_2634_2015.pdf | 295230f6e767e378fa293dff1bc5a02362e876f9dd8b4183de5e41946863c7ff | pct. 47–49 (annexes 2–3 are in MO 910 bis, not available) |
| L82/1991 | Legea contabilității (ANAF copy, old consolidation) | https://static.anaf.ro/static/10/Anaf/legislatie/Legea_82_1991.pdf | 4ba2780cc74bc427d7b5ec66edb0d83bdb92af1bd8d87e21a97955b7b486c591 | art. 1, 4 |
| OUG44/2008 | PFA, II, IF (ONRC consolidation to 17.01.2017, after Legea 182/2016) | https://www.onrc.ro/documente/legislatie/15.11.2017/OUG%20NR.%2044%20-%202008.docx | 2ff04cbad6fd4aede526d8ee706398a4ec3257ad10dc9daa46c1fbae4af496e8 | art. 15–34. Later amendments not checked. |
| L239/2025 | Măsuri de redresare (MO 15.12.2025): Code art. 67–69, 68^3, 148, 170, 174; Legea 70/2015 | https://static.anaf.ro/static/10/Anaf/legislatie/L_239_2025.pdf | 376bcec34439ffc37f2e74a83d12f828eab1ba6471e772ec6ce12dc2981ccd08 | art. II, XII pct. 3–6, 18–20, XIII |
| L141/2025 | Măsuri fiscal-bugetare | https://static.anaf.ro/static/10/Anaf/legislatie/L_141_2025.pdf | ee46f1e5164bdd0262de8707269cb83d263dadf40366f5b273e79699bbc434ef | searched only: no change to art. 148/170/174 |
| L204/2026 | Approves OG 22/2025 (last consolidation step) | https://static.anaf.ro/static/10/Anaf/legislatie/L_204_2026.pdf | a52b4fe486fba7a298c320822bf34ac53bbce187162e880da6d10d948b1d9b0a | title only |
| L70/2015 | Numerar (ANAF copy = original text) | https://static.anaf.ro/static/10/Anaf/legislatie/L_70_2015.pdf | 772976efe067b1a229291afbe7a6a430c01bad29ad3c1f9edcb4ccf6cd6f5571 | art. 3–4; art. 4^2 absent from this copy |
| HG1506/2024 | Salariul minim 4.050 lei de la 1.01.2025 | repo `.sources/HG1506_2024` | c829e477306d69e8f1e1d523baf2b6375cda7961dd34219bc36a9d6ae4d5e4f5 | via register clause |
| HG146/2026 | Salariul minim 4.325 lei de la 1.07.2026 | https://static.anaf.ro/static/10/Anaf/legislatie/HG_146_2026.pdf | 3dce4be85c2330ff6c79049014c538081c2e55de647125072e8b6937cc8f2488 | via register clause |
| OPANAF2736/2025 | Formular 212 (MO 1207 bis/29.12.2025): income 2025, CASS option 2026 | https://static.anaf.ro/static/10/Anaf/legislatie/OPANAF_2736_2025.pdf | 6d1afc4fdd317662d8982421e5df745abaf7796300cf144670f424a68ccae3f0 | form layout (annex 1) |
| ANAF/D212-instr-2736 | Instrucțiuni D212 (annex 2) | https://static.anaf.ro/static/10/Anaf/formulare/Instructiuni_D212_2736_2025.pdf | eb5609f85728d2fdaa62c244623fbe6ec37e50f461d049666be049f2a33d35ef | parts I–IV, sec. 8 |
| ANAF/D212-structura-1.0.3 | XML structure D212_A1.0.3, v11, 01.08.2025 (OPANAF 1929/2025: income 2024) | https://static.anaf.ro/static/10/Anaf/Declaratii_R/AplicatiiDec/structura_D212_2025_v1.0.3_01082025.pdf | b01d056ed97c9d12cc1ad4dd5f358ec2c04f539c41840a9def42b0e3e424e39d | element list, nomenclators |
| ANAF/D212Validator-J13.0.1 | DUKIntegrator package (J13.0.1, P10.0.0) | https://static.anaf.ro/static/10/Anaf/Declaratii_R/AplicatiiDec/D212Validator_01082025.zip | 58abef98dd0e5147dfe8c6842014d04c9595841000f8a13a0113b6b78ca61f4d | version history; not run |
| ANAF/D212-xsd-v9 | Last published XSD (namespace v9) | https://static.anaf.ro/static/10/Anaf/Declaratii_R/AplicatiiDec/d212_20250113.xsd | 458a9c61ad0579b50a1c42655766c900b623d94754dc259130e08dc2a7bb0fe4 | header |
| ANAF/D212-page | ANAF declaration page (fetched 30.10.2026) | https://static.anaf.ro/static/10/Anaf/Declaratii_R/declaratie_unica.html | 4b9849d266b6662752be2de48cd58815fd62194254d64b511710fabc6586d07d | full |
| ANAF/D212-web | ANAF web form "Declarație Unică 2026", V-1.8.10 / 15.05.2026 | https://www.anaf.ro/declaratii/duf | page 80dd4fc7fc1bb16ccb158da8a6d42b7740a753791de71fb17be503a2ad4763a8; bundle `0q0aa-_tiydwh.js` e93cef76053d11622890e2ad9b48505d4f42d0f377c3477135170e6ed0d10337 | sections; XML root attributes in the public JS |
| ANAF/D212-ghid-2026 | Ghid precompletare D212 2026 v1 | https://www.anaf.ro/declaratii/Ghid_Precompletare_Declaratie_Unica_D212_2026._v1.pdf | 8dee0477272d702bbef21c29bb5a5251cc119cd18f0729672f9274e95cad2808 | deadlines, bonus |
| ANAF/D212-brosura | Broșură D212 2025 | https://static.anaf.ro/static/10/Anaf/AsistentaContribuabili_r/Brosura_Declaratia_Unica_212_2025.pdf | b847c110eb4b78ae000d5d775e3352f42b81384ed8500b00e064ec82162f93c9 | grep only |
| OPANAF97/2019 | Formular 204 (associations) | https://static.anaf.ro/static/10/Anaf/legislatie/OPANAF_97_2019.pdf | d389db58065d6de85c119cca7d1aadc3fd9bf3a659f5caef83d55de76cfecdf0 | instructions pct. 1–3 (superseded by OPANAF 90/2022 per ANAF's page; 90/2022 not read) |
| ANAF/D204Validator-2026 | D204 validator package (16.01.2026) | https://static.anaf.ro/static/10/Anaf/Declaratii_R/AplicatiiDec/D204_16012026.zip | 5679dd855e0142f066a3715101ed803e079f3dba2416d3f43ccf529bdd541aee | listing only |

Not obtained: OMFP 1040/2004 (repealed); OPANAF 90/2022 (D204); the annual budget law that sets the 2025-income bonus; DGRFP norm publications; OMF/ANAF order on SAF-T scope for individuals; the text of Legea 70/2015 art. 4^2.

---

## 1. The legal model

### 1.1 Who and which regime

- **Forms (OUG 44/2008).** PFA (art. 16–21), II (art. 22–27), IF (art. 28–34). PFA may employ at most 3 people (art. 17 alin. (1)); II at most 8 (art. 24 alin. (2)); IF may not employ (art. 28 alin. (4)). IF: 2+ family members, written acord de constituire with each member's quota of net income/loss and a representative (art. 29); no patrimony or legal personality of its own (art. 30 alin. (1)); members liable jointly by quota (art. 31).
- **Income category.** Income from production, trade, services and liberal professions, individually or in association (Code art. 67 alin. (1)); from 2026 also accommodation services and short-term letting of more than 7 rooms (art. 67 alin. (1^1), L239/2025 art. XII pct. 3; applies from income of 2026, art. XIII alin. (2) lit. b)).
- **Three ways to determine net income:**
  1. **Sistem real** (art. 68): gross income minus deductible expenses, on single-entry books. Default; mandatory for liberal professions and for non-nomenclator activities.
  2. **Normă de venit** (art. 69): for activities in the nomenclator (OMFP 925/2017 as amended by OMF 1960/2025), except liberal professions.
  3. **Accommodation services** (art. 68^3, from 2026): 30% flat expenses, final 10% tax; only the income part of the fiscal register.
- **Tax rate:** 10% (art. 64 alin. (1) lit. a)). Incomes, expenses and tax bases are rounded to the leu, 50 bani down (art. 66; norme pct. 4); the tax, CAS and CASS from 50 bani up (OUG 59/2005 art. 1 alin. (1)), as D212 computes them (`math.round`), and one leu when they are below a leu (the same paragraph; the consolidation's note disputes it, an expert question). Each norm is taxed, then the taxes are added.
- **Fiscal period:** calendar year (art. 65).

### 1.2 Sistem real: gross income (art. 68 alin. (2)–(3); norme pct. 7)

Cash basis. Gross income includes:
- amounts **collected** and the lei value of in-kind income (alin. (2) lit. a));
- interest on commercial receivables (lit. b));
- gains on transfer of business assets (lit. c));
- non-compete income (lit. d));
- cancelled or forgiven debts (lit. e));
- taxi fiscal-register income (lit. f)).

The norms add (pct. 7 alin. (1)–(2)):
- advances collected for other years;
- bank interest on business funds;
- invoices collected after cessation;
- business assets passing to the personal patrimony, valued at market price.

**Not gross income (alin. (3)):** contributions in cash or kind, loans and bank credits, compensation (despăgubiri), sponsorship, patronage and donations received.

Collected VAT is not income (OMFP 3254/2017 art. 4 alin. (3)).

### 1.3 Sistem real: deductible expenses (art. 68 alin. (4)–(7); norme pct. 7 alin. (4)–(8))

**General conditions (alin. (4)):** an expense is deductible if it is:
- incurred in the activity and documented (lit. a));
- **paid in the year** (lit. b): cash basis);
- a salary expense as defined by cap. III (lit. c));
- within the Title II depreciation rules (lit. d)).

Also deductible:
- insurance premiums on business assets, assets pledged for credit, leased goods, and professional risk (lit. f));
- travel of employees (lit. g)) and of the taxpayer (lit. h));
- contributions to own social-insurance systems and mandatory professional contributions (lit. i));
- non-depreciable assets of art. 28 alin. (4): deductible at sale (lit. k)).

Advance payments for later years are deductible when paid (norme pct. 7 alin. (5) lit. v^1)). Running costs of premises are deductible even if the documents are in the owner's name.

**Limited deductions (alin. (5)), with the base in alin. (6):** the base is gross income minus deductible expenses other than scholarships and protocol.

| Lit. | Expense | Limit |
|---|---|---|
| a) | private scholarships | 5% of base |
| b) | protocol | 2% of base |
| c) | social expenses | 5% of annual salary costs |
| d) | losses, perishables, expired goods | per specific law |
| e), f) | meal vouchers, holiday vouchers | per law |
| g), g1), g2) | voluntary, occupational and PEPP pensions (personal) | 400 EUR/year per person, each |
| h) | voluntary health insurance, medical subscriptions (personal) | 400 EUR/year per person |
| i) | mixed personal/business | business share only |
| j) | car operating costs | per alin. (7) lit. k), at most one car per person |
| k) | employer social contributions | listed without a figure: see open question 14 |
| m) | occupational safety | per law |
| n) | interest on non-bank loans | BNR reference rate at repayment (lei); art. 27 alin. (7) lit. b) rate (foreign currency) |
| o) | leasing | operational: rent; financial: depreciation and interest |
| p) | professional associations | 4,000 EUR/year |
| q) | mandatory professional contributions | 5% of gross income |
| r) | sport subscriptions (CAEN 9311–9313) | 100 EUR/year per person |
| s) | ETF purchases (personal) | 400 EUR/year per person |

EUR limits are converted at **BNR's average rate of the year of payment** (norme pct. 7 alin. (6)).

**Not deductible (alin. (7)):**
- personal and family use;
- expenses tied to non-taxable income;
- income tax;
- other insurance;
- donations;
- fines, penalties and late-payment interest owed to authorities;
- loan instalments (principal);
- **acquisition of depreciable assets in the Registrul-inventar** (lit. h): recovered through depreciation only);
- uninsured missing or degraded goods;
- tax borne for others;
- **50% of the costs of road vehicles** of at most 3.5 t and 9 seats not used exclusively for the business. Depreciation is excluded from this limit. The exceptions 1–5 are deductible in full. Exclusive use is shown by a foaie de parcurs (norme pct. 7 alin. (7), which refers to the VAT norms on art. 298);
- depreciation of personal assets used in the business (lit. k1));
- sponsorship and patronage (lit. k3));
- corruption-linked expenses (lit. k4)).

**Change of form while continuing the activity (alin. (7^1); norme pct. 7 alin. (2)–(3)), e.g. PFA → II:**
- transferred assets and uncollected receivables are not income;
- assets taken into the personal patrimony are income at market value;
- net income and loss are computed per period and added up for the year.

### 1.4 Fixed assets and depreciation

- Depreciation follows Title II art. 28 (art. 68 alin. (4) lit. d)).
- **Threshold:** a fixed asset is a tangible asset with a **fiscal entry value of at least 5,000 lei** and a useful life over one year (art. 28 alin. (2)). Assets of 2,500–5,000 lei held on 31.12.2025 keep depreciating (Title II art. 45 alin. (21^3)). That suggests 2,500 lei applied before 2026; the amending act was not identified. Whether alin. (21^3) reaches PFAs is open question 12.
- **Methods (art. 28 alin. (5)–(8)):**
  - buildings: straight-line;
  - technological equipment and computers: straight-line, degressive or accelerated;
  - other assets: straight-line or degressive;
  - super-accelerated depreciation for new subgroup 2.1 and 2.4 assets commissioned in 2026 (alin. (8^1)).
- **Registers:** all goods, rights and obligations of the business go into the Registrul-inventar (norme pct. 7 alin. (8)). Fixed assets each get a Fișa mijlocului fix 14-2-2 (OMFP 170 cap. III pct. 17).
- **Disposal:** the undepreciated value of a sold asset is deductible up to the sale proceeds (norme pct. 7 alin. (5) lit. o)).
- **Switching to a normă:** depreciation under the real system does not reduce the norm. Selling such investments increases the norm (norme pct. 8 alin. (12)).

### 1.5 Fiscal register (Registrul de evidență fiscală)

- **Who keeps it:** mandatory in the real system (art. 68 alin. (8)). Under a normă, only its income part (art. 69 alin. (8); OMFP 3254 art. 1 alin. (2)). For accommodation, only its income part (art. 68^3 alin. (7)). In an association, the designated associate keeps it (OMFP 3254 art. 1 alin. (4)).
- **Model (OMFP 3254/2017 annex 1):** header with the year, a rectification flag and the source/category of income; then rows of nr. crt., "elemente de calcul pentru stabilirea venitului net anual/pierderii nete anuale", and value in lei.
- **When and how it is filled (art. 3–9):**
  - annually, with totals, per source and per category, before the D212 is filed;
  - it must agree with D212 (or D204) and with any rectification (art. 6);
  - one page per source, no blank rows, kept on paper or electronically (art. 7–9).
- **What it leaves out:**
  - collected VAT and deducted VAT (art. 4 alin. (3), art. 5 alin. (6));
  - expenses over the limits and non-deductible expenses (art. 5 alin. (4));
  - **the owner's own CAS and CASS** (art. 5 alin. (5)). That article still refers to the repealed art. 75. The Code now deducts them in the D212 (art. 118 alin. (2) lit. b)).

### 1.6 Losses and the taxable income (art. 118, 123)

- **Recalculated net income** per source: net income minus losses carried forward (art. 118 alin. (2) lit. a)).
- **Taxable income:** the sum of the recalculated net incomes, **minus deductible CAS and CASS** (lit. b)).
  - Deductible CAS is CAS due × the share of real-system net income in the art. 148 alin. (3) total (alin. (2^2)).
  - Deductible CASS is CASS × the share in the art. 170 alin. (1) total (alin. (2^3)). The minimum-CASS difference of art. 174 alin. (6) is not deductible.
  - Neither may exceed the recalculated net income (alin. (2^4)).
- **Losses (alin. (4)–(5)):**
  - kept per source;
  - offset up to **70% of the same source's net income** in each of the **next 5 years**, oldest first;
  - personal and not transferable; whatever is left after 5 years is lost.
  - The norms (pct. 35 alin. (7): "până la al șaptelea an") and the D212 form (rd. 6 footnote: 70%) are older wording; the Code governs. **[CONFLICT, norms out of date]**
- **Tax:** 10% × taxable income (art. 123 alin. (1)), paid by the D212 deadline (alin. (7)).

### 1.7 Normă de venit (art. 69, 69^1, 69^2; norme pct. 8, 8^1)

- **Setting and floor:**
  - The DGRFP sets the norm per activity and place and publishes it with correction coefficients in Q4 of the previous year (alin. (2)).
  - **Floor: 12 × the minimum wage in force on 1 January of the income year**: 12 × 4,050 = **48,600 lei for 2026**. The 1 January rule comes from L239/2025 pct. 6, from income of 2026. In an association the floor applies per member (alin. (3)).
- **Adjustments:**
  - reduced in proportion to part-year activity: days/365 (alin. (5); norme pct. 8 alin. (8)–(10));
  - several activities or places are added up (alin. (6); norme pct. 8 alin. (2)–(3));
  - coefficients for 13 criteria; the highest increase and the highest reduction apply (alin. (10); norme pct. 8 alin. (6)–(7)).
  - Worked example, usable as an oracle: norm 23,000 lei, +25%, then −60% → net 11,500 lei, tax 1,150 lei (norme pct. 8 alin. (14)).
- **When the real system becomes mandatory:**
  - mixing a nomenclator activity with another independent activity (alin. (7); norme pct. 8 alin. (13));
  - **gross income above 25,000 EUR** in the previous year, converted at BNR's annual average rate of that year: real system from the next year (alin. (9)).
- **Books:** only the income part of the fiscal register; no accounting obligations (alin. (8)). The engine must still record receipts to test the 25,000 EUR limit.
- **Option for the real system:** made in the D212 by the art. 122 alin. (3) deadline (25 May); binding for 2 years and renewed tacitly (art. 69^1). The norms (pct. 8^1: 15 March, or 30 days after starting) predate this. **[CONFLICT, Code governs]**
- **Tax:** 10% × the adjusted norm, paid by 25 May (art. 69^2).
- **Nomenclator:** OMF 1960/2025 maps it to CAEN Rev. 2 and Rev. 3. The CAEN codes are illustrative; the norm attaches to the activity [SECONDARY on the details].

### 1.8 VAT interplay

- A PFA, II or IF is a taxable person under Title VII like an SRL. Small-enterprise exemption up to **395,000 lei** turnover (art. 310 alin. (1)). Once over it, it applies for registration under art. 316 by the date it is passed (alin. (6)). It may opt for the normal regime at any time (alin. (3)).
- **Recording:** the Registrul-jurnal records receipts and payments **including VAT** (OMFP 170 cap. V). The fiscal register excludes collected and deducted VAT (OMFP 3254 art. 4–5). Records of all operations under art. 321 (the VAT journals).
- **Consequences:**
  - a VAT payer's income and deductible expense are **net of VAT**;
  - non-deductible VAT (a non-payer, the 50% vehicle share) is part of the expense;
  - VAT paid to the state or refunded is neither expense nor income.
- **Normă:** coefficient criterion (l) uses the VAT informative return (norme pct. 8 alin. (7)).
- **Returns:** D300, D394 and D390 exactly as for an SRL. A non-payer buying services from the EU needs art. 317 registration (and D301; the form version was not checked). TVA la încasare is available on the same terms (art. 282, not re-read).

### 1.9 Payroll when it employs

- **Caps:** PFA ≤ 3, II ≤ 8, IF 0 employees (OUG 44/2008).
- **Deductibility:** salaries are deductible as defined in cap. III (art. 68 alin. (4) lit. c)) **when paid** (lit. b)). Employer contributions (alin. (5) lit. k)), meal vouchers (lit. e)) and holiday vouchers (lit. f)) are listed.
- **Unchanged from the SRL engine:** CAS, CASS, income tax and CAM calculations; D112 monthly by the 25th (art. 147).
- **Retention:** payroll registers 50 years (OMFP 170 cap. IV pct. 3).

### 1.10 Cash limits

- Legea 70/2015 covers PFAs, IIs, IFs and liberal professions (art. 1 alin. (1)). L239/2025 art. II rewrote that article from 1 January 2026 to require that their payments be made "**also** through modern payment means".
- Daily limits: art. 3 alin. (1) and art. 4 (5,000 lei per operator; 10,000 lei total payments; 10,000 lei per individual), already in the register as `ro.cash.limits`.
- The 50,000 lei end-of-day cash ceiling (art. 4^2) was not read in a current text. Whether it binds a PFA is open question 17.
- The account obligation of art. 1 alin. (12) binds legal persons only.

### 1.11 CAS and CASS of the self-employed

**Minimum wage used:** the one in force on **1 January of the income year**, even if it changes during the year (art. 135^1 alin. (3)).
- For income of 2025 and of **2026**: **4,050 lei** (HG 1506/2024, still in force on 1.01.2026).
- HG 146/2026 (4,325 lei from 1.07.2026) does **not** change the 2026 bases. It sets 2027's: 4,325 lei is the wage in force on 1 January 2027, and a rise within 2027 does not change that year's bases (art. 135^1 alin. (3)).

| | Rule | Income 2025 (D212 filed 2026) | Income 2026 (D212 by 25.05.2027) |
|---|---|---|---|
| CAS rate | 25% (art. 138 lit. a)) | | |
| CAS threshold | due if independent net income or norms, plus IP net income, reach 12 minimum wages (art. 148 alin. (1), (3)) | 48,600 | 48,600 |
| CAS base | income chosen, at least 12 wages (incomes of 12–24 wages) or at least 24 wages (incomes of 24 wages or more) (art. 148 alin. (2)) | 48,600 / 97,200 → CAS 12,150 / 24,300 | same |
| CAS below threshold | optional, at least 12 wages (art. 148 alin. (4)); not refunded (art. 151 alin. (4)) | | |
| CAS exempt | pensioners, own systems such as lawyers (art. 150 alin. (1)); part-year rule (art. 151 alin. (3)) | | |
| CASS rate | 10% (art. 156) | | |
| CASS base | net income or norms, **losses ignored** (art. 170 alin. (1)) | | |
| CASS cap | | **60** wages = 243,000 (per OPANAF 2736/2025 form) | **72** wages = **291,600** → max 29,160 (L239/2025 pct. 19, from income of 2026) |
| CASS minimum | if the base is below 6 wages, CASS up to 6 wages (art. 174 alin. (6)) unless the person had salary ≥ 6 wages, other art. 155 c)–h) income ≥ 6 wages, or a pension (alin. (7)–(8)) | 24,300 → 2,430 | 24,300 → 2,430 |
| Loss or zero income | no CASS; may opt under art. 180 (6 wages) (art. 174 alin. (2)) | | |
| Payment | by 25 May N+1 (art. 151 alin. (1), art. 174 alin. (15)); voluntary payments any time (art. 151 alin. (13), art. 174 alin. (16)) | | |

### 1.12 Anticipated payments

- **Repealed:** the estimated-income declaration and the tax prepayments based on it (art. 120 and 120^1). Which act repealed them was not identified. The D212 versions for 2023 and 2024 still had an estimated part (ANAF's page); OPANAF 1929/2025 and 2736/2025 no longer do.
- **What remains:**
  - withholding at source for some income: art. 68^2 (ANRP; taken into account under art. 123 alin. (8)), IP, sports contracts;
  - the **voluntary early payments** of CAS and CASS (art. 151 alin. (13), art. 174 alin. (16)); none is refunded if the threshold is not reached.
- **Bonus** (art. 121, 151 alin. (14), 174 alin. (17)): up to 10%, set each year by the budget law. For **income of 2025: 3% of income tax**, if the D212 is filed and income tax, CAS and CASS are paid in full **by 15 April 2026** (ANAF guide 2026; the budget-law text was not read) **[SECONDARY within ANAF]**. For income of 2026 it is unknown until the 2027 budget law.
- **For the engine:** "anticipated payments" means tracking payments made before 25 May against the year's D212 obligations, and the bonus window.

### 1.13 D212: deadlines, contents, and what changed for 2026

**Deadlines:**
- File and pay by **25 May N+1** (art. 122 alin. (3), 123 alin. (7)). The same deadline applies when activity starts, stops or is suspended (art. 122 alin. (2)–(3)).
- CASS option (Ch. II): any time in the year.
- Rectification: allowed until the reserve of later verification is cancelled (instructions I.2–I.8).
- Disability: the exempt days reduce the net income (art. 122 alin. (5)).

**Contents (OPANAF 2736/2025, annex 1):**
- **A. Identification:** CNP/NIF, address, IBAN.
- **B. Sections ticked.**
- **Chapter I, income of the year:**
  - Sec. 1, Romanian income:
    - Subsec. 1, real system: A. activity data (category 1.1 independent; net income method; individual / association / change of form; CAEN; seat; authorization number and date; start, end and suspension dates; exempt days). B. rows 1–9: venit brut, cheltuieli deductibile, venit net, pierdere, pierderi reportate, pierdere compensată (≤ 70% of rd. 3), venit net recalculat. Rows 8–9 are not used for independent real income.
    - Subsec. 2, normă: A1 form and authorization; A2 per place: CAEN, dates, interruption days, a 13-criterion coefficient table, rd. 7 norm, rd. 8 adjusted norm, rd. 9 net, rd. 9.1 taxable. B: punct gastronomic local. C: total and 10% tax.
    - Subsec. 3–4: tourist rooms, agriculture.
  - Sec. 2: foreign income.
  - Sec. 3: CAS (A.1/A.2/A.3/B; rows 1–5) and CASS (2.1 for independent income, rows 1–8; 2.2 for other categories).
  - **Sec. 4: real-system tax:** rd. 1 Σ recalculated net incomes, rd. 2 deductible CAS (4.1), rd. 3 deductible CASS (4.2), rd. 4 taxable, rd. 6 tax at 10%.
  - Sec. 5: IP.
  - Sec. 6: tax on a CASS overpayment.
  - Sec. 7: summary.
  - Sec. 8: bonus.
- **Chapter II:** the CASS option (art. 180) and dependants (art. 182^1) for the current year.

**What changed for 2026:**
1. **CASS cap 60 → 72 minimum wages** for independent income, from income of 2026 (L239/2025 art. XII pct. 19–20, art. XIII alin. (2) lit. b)).
2. Normă floor tied to the minimum wage on 1 January of the income year (pct. 6).
3. New art. 68^3 for accommodation (30% flat, final tax), and art. 67 alin. (1^1) (pct. 3–5).
4. The CAS cumulation in art. 148 alin. (3) includes art. 68^3 (pct. 18).
5. Nomenclator on CAEN Rev. 3 (OMF 1960/2025).
6. Fixed-asset threshold 5,000 lei and super-accelerated depreciation for 2026 (art. 28).
7. Legea 70/2015 art. 1 rewritten from 1.01.2026.
8. D212 for income 2025 under OPANAF 2736/2025, filed through ANAF's **web form** (see §3). 3% bonus by 15.04.2026.
9. Minimum wage 4,325 from 1.07.2026, irrelevant to the 2026 bases.

### 1.14 Microenterprise specifics

- A PFA, II or IF cannot itself be a microenterprise: Title III is for legal persons (art. 47).
- **Link to an SRL:** if a microenterprise has a shareholder holding more than 25% who also runs a PFA, II or IF, that business's revenue counts toward the micro's **100,000 EUR** limit:
  - real system: receipts entered in the Registrul-jurnal, of the art. 53 kinds;
  - normă: a quarter of the annual norm for the current year.
- Sources: art. 47 alin. (1^1) lit. d); art. 52 alin. (5^1)–(5^2); norme (Title III), "încasate și înregistrate în registrul-jurnal de încasări și plăți".
- **For the engine:** the SRL's `tax.micro` treatment needs, as a read, the linked PFA's year-to-date art. 53 receipts. If both run in xFactura this is a cross-company read; otherwise it is an input with evidence.

### 1.15 IF and association specifics

- The IF representative keeps the single-entry books (OUG 44/2008 art. 15) and the fiscal register (OMFP 3254 art. 1 alin. (4)).
- **Association rules (art. 125):**
  - written contract with quotas and a designated associate (alin. (2)); registered with the tax office within 30 days;
  - relatives up to the 4th degree must prove they contribute property they own (alin. (3));
  - **annual return D204 by the last day of February** (alin. (4)), as OPANAF 470/2021 also says (it replaced OPANAF 97/2019's 15 February from the income of 2020; OPANAF 90/2022 replaced only the form). The norms (pct. 41 alin. (4)) say 15 March, text of an older Code that OPANAF 138/2026 does not follow; see §7.8.
  - net income or loss distributed by quota (alin. (5)); each member declares the distributed amount in their own D212, with "asociere fără personalitate juridică" ticked (art. 122 alin. (4)).
- **Normă:** each member's norm has the 12-wage floor (art. 69 alin. (3)). No distribution and no D204 (art. 125 alin. (1) lit. c), (10); OPANAF 97/2019 instr. pct. 2).
- **Open:** whether an IF is an "asociere fără personalitate juridică" under art. 125. The Code does not name IF there. OMFP 170 cap. I pct. 1 a.1 and ANAF's D204 practice suggest so.

### 1.16 Single-entry or double-entry

- **Single entry:** natural persons taxed in the real system keep single-entry books (OMFP 170/2015 art. 2 lit. a); cap. I pct. 1 a.1 names PFA, II and IF; OMFP 2634/2015 pct. 48).
- **Double entry by option:**
  - allowed "except where the founding act, special laws or other acts expressly provide single entry" (OMFP 170 art. 3; L82/1991 art. 1 alin. (5));
  - switch only from the start of the next financial year, or from set-up (art. 4);
  - double-entry books run up to the trial balance, with Registrul-jurnal 14-1-1 and Registrul-inventar 14-1-2 and no annual statements; the opening balances go through 455 (art. 5).
- **[CONFLICT]** OUG 44/2008 art. 15 says the PFA, the II titular and the IF representative "**vor ține** contabilitatea în partidă simplă". Read with OMFP 170 art. 3's carve-out, that could bar PFA, II and IF from the double-entry option. Common practice assumes the option exists. This needs the expert's sign-off (open question 1).
- **Normă:** no accounting obligation at all.
- **Single-entry persons** draw up no annual financial statements (OMFP 170 cap. II pct. 11).

---

## 2. The books

### 2.1 Registrul-jurnal de încasări și plăți (14-1-1/b), OMFP 170 cap. V sec. 2

- **Columns:** 0 Nr. crt.; 1 date of the receipt or payment; 2 document (type, number); 3 explanation (the nature of the operation); 4 receipts in cash; 5 receipts by bank; 6 payments in cash; 7 payments by bank.
- **One row per receipt or payment, per supporting document;** cash and bank together; at the document amount **including VAT**.
- **Totalled monthly.**
- **Order:** with IT, chronological by the date of the receipt or payment.
- **Printing:** annually or when an inspector asks.
- **Receipts cover:** activity income; contributions; loans and credit; compensation; sponsorship and donations; grants; other receipts (tax refunds, penalties).
- **Payments cover:** activity payments; return of contributions; loan repayments; other payments (fines, penalties).
- **Foreign currency:** in lei, with the currency amount in the explanation. Rate: **BNR rate of the last banking day before the operation**, as available at the time (cap. III pct. 18).
- **Fiscal cash registers:** the daily Z report is the document (pct. 19).
- **Retention:** 10 years for the registers, 5 years for documents, 50 years for payroll (cap. IV).

### 2.2 Registrul-inventar (14-1-2/b)

- **Columns:** 1 Nr. crt.; 2 items inventoried (one by one, or group totals from inventory lists annexed); 3 inventory value.
- **Values:** entry value, or the amount left to collect or pay for receivables and payables.
- **When:** at the start of activity, at year-end and at cessation (actual count at cessation). An inventory at least yearly (cap. II pct. 8–9, under OMFP 2861/2009).
- **What it holds:** fixed assets, stock, intangibles, receivables and payables (cap. II pct. 10; norme pct. 7 alin. (8)).

### 2.3 Fișa mijlocului fix (14-2-2)

Per asset (OMFP 170 cap. III pct. 17). The model is in OMFP 2634/2015 annex 3 (MO 910 bis), which was not obtained.

### 2.4 Registrul de evidență fiscală

See §1.5: an annual table per source.

### 2.5 Fișa pentru operații diverse: not a current statutory register

- It belonged to OMFP 1040/2004 (form 14-6-22/b per [SECONDARY]), which **OMFP 170/2015 art. 7 lit. a) repealed**. OMFP 170's nomenclator (cap. V sec. 1: ten forms) does not list it.
- OMFP 170 cap. II pct. 2–4 allows using other OMFP 2634/2015 forms "în funcție de necesități", leaving the account columns blank.
- It is therefore **optional**, not mandatory. The plan's "Scope amendment" lists it as a register; that should be corrected or confirmed by the expert (open question 2).

### 2.6 What an "entry" is in single entry

- **The statutory entry** is one cash or bank receipt or payment, backed by one supporting document. For the engine it is tagged with its **nature**:
  - income: activity income, interest, asset sale, debt forgiven…;
  - not income: contribution, loan, compensation, donation, VAT refund;
  - expense, by deductibility class: full, limited (protocol, vehicle 50%, …) or none (personal, fines, loan principal, fixed asset);
  - VAT: paid to suppliers, or settled with the state.
- **Non-cash operations** never appear in the Registrul-jurnal but change the net income:
  - fiscal depreciation;
  - in-kind income;
  - assets withdrawn to the personal patrimony (market value);
  - forgiven debts;
  - undepreciated value of assets sold;
  - uninsured shortages;
  - contributions in kind (not income, but they enter the inventory).
- They are carried in the fiscal register's annual computation, and in the optional fișa if the company uses it.

---

## 3. Declarations

### 3.1 D212

- **Current order:** OPANAF 2736/2025 (income 2025, CASS option 2026).
- **Filing channels:** SPV, e-guvernare.ro with a qualified signature, or on paper (instructions III).
- **What ANAF publishes for it:** only a **web form** (https://www.anaf.ro/declaratii/duf, V-1.8.10 / 15.05.2026). Its tabs: identification, income, withholdings, CAS, CASS, tax bonus, CASS option 2026, dependants 2026. Declaration types: initial, rectification of 2025 income, of 2026 options, or both.
- **Its XML**, read from the public JS bundle: root `d212`, `xmlns="mfp:anaf:dgti:d212:declaratie:v11"`, `an_r="2026"`, `luna_r="12"`.
- **Newest published Java package:** `D212Validator_01082025.zip`:
  - J13.0.1 / P10.0.0, for OPANAF 1929/2025;
  - structure D212_A1.0.3, namespace v11;
  - it validates in practice only income of 2024 (an_r 2025). It does not itself enforce `an_r = 2025` (see §7.6): the 2026 form's XML fails its schema on new attributes. It loads only in ANAF's SAF-T kit.
- **The gap:** **no Java validator, structure or XSD is published for an_r = 2026**. The last XSD on the page is v9 (13.01.2025). For income of 2026 (filed in 2027), a new order is expected around December 2026 to January 2027.

**XML structure (D212_A1.0.3, v11):**
- `<d212>` attributes:
  - `d_rec`, `rectif1`, `rectif2`;
  - `totalPlata_A` = sum of the CIF's digits;
  - `luna_r` = 12, `an_r`;
  - identification: `nume_c`, `prenume_c`, `cif`, `cont_bancar`, address, `nerezident`, …;
  - representative: `den_i`, `cif_i`, …
- `<oblig_realizat>` 0..1: sections 3–8, e.g. `cas_total_ven`, `cas_baza`, `cas_datorat`, `cas_retinut_platitor`, `cas_dif_plus`; `cass_*`; `real_venit_net_impozabil_ai`; `real_cas_*_ai`; `real_cass_*_ai`; `real_impozit_datorat_ai`; `oblimpoz_real_total`; `dif_de_plata`; `dif_de_restituit`; bonus fields.
- `<oblig_estimat>` 0..1: Ch. II, with `situatie_optiune` A–F, `baza_optiune`, `cass_optiune`.
- `<cap11>` 0..n: real system, one per source:
  - `reg`, `categ_venit` (**1016 = activități independente**, 1003 IP, 1004/1006 rental classed as independent / tourist, 1009–1011 agriculture);
  - `det_ven_net` (1 real, 2 flat-rate), form of organization, `mod_forma_org`, `caen`, seat;
  - `nr_doc_autoriz`, `data_doc_autoriz`, `data_incep`, `data_sf`, `nr_zile_scutite`;
  - `venit_brut`, `chelt_deduc`, …, `pierdere_compensata`, `venit_redus`.
- `<cap12>` 0..n: normă, one per place: `norma_forma_org`, `norma_caen`, seat, document, dates, `real_norma_venit`, `real_ajustare`, `real_venit_net_anual`, `real_venit_impozit`, `real_impozit`.
- `<cap14>`: foreign income.
- `<coasigurat>` 0..3.
- Amounts N(15), whole lei.

### 3.2 Other returns

| Return | When for PFA/II/IF | Status in the engine |
|---|---|---|
| D204 | IF and associations in the real system: by the last day of February (Code art. 125 alin. (4)) | new; validator `D204_16012026.zip` (5679dd85…) |
| D112 | employer, monthly by the 25th | existing writer; check that the PFA employer identifies by CUI |
| D300, D394, D390 | VAT payer | existing, unchanged |
| D301 / art. 317 | non-payer buying EU services | not built (B1) |
| D100 / D205 | only if the PFA withholds tax at source (open question 6) | existing writers |
| D406 SAF-T | **not filed**: OPANAF 1783/2021 anexa 5 pct. 4 lit. a)–c) exempts PFA, II and IF in every version (373/2022, 2518/2022, 407/2025; §7.9) | the closure lists no D406 for them |
| S1005 | **not applicable** (OMFP 170 cap. II pct. 11) | block by `entity.form` |
| D101, micro tax, dividends | not applicable | block |

---

## 4. Architecture proposal

### 4.1 Recommendation: one kernel, with cash-basis projections

**Option A**, a parallel single-entry journal (receipt/payment rows with nature tags), would duplicate:
- evidence, proposals, approval, posting, invariants, period locks and exports;
- the treasury reconciliation;
- the VAT accrual logic a VAT-paying PFA still needs (exigibility is at invoice, not at receipt).

**Option B (recommended): keep the kernel's internal double-entry ledger and produce the statutory single-entry registers as projections.** The single-entry registers are outputs that "se editează anual sau la cererea organului de control" (OMFP 170 cap. V). The law regulates the registers, not the internal data model.

- **Internally,** the existing treatments post as for an SRL: invoices to 4111/401 with 70x/6xx and 4426/4427, `bank.settle`, `cash.record`, payroll to 421/431x/444/436, assets to 2xx. Every statutory fact (receipt, payment, document, nature) is already in lines, open items and documents.
- **Registrul-jurnal de încasări și plăți:**
  - one row per posted line on a treasury account (5121, 5124, 5311, 5314);
  - date = the movement or receipt date;
  - document = the bank movement reference or the chitanță / dispoziție number;
  - explanation = the nature;
  - columns by cash or bank and by side;
  - monthly totals.
- **Nature of each receipt or payment:**
  - a payment settling an open item takes the nature of the document that created the item, **pro rata** for partial payments, split into net and VAT by the original's lines; when one purchase owes several debts (the supplier on 404 and 401, the customs authority for an import), each payment takes its own part;
  - payments on accounts without partners take the account's nature;
  - FX differences on settlement are folded into the receipt's lei amount, since cash basis measures income at the receipt rate.
- **Fiscal register:** the year's cash-basis natures by source, plus non-cash items (fiscal depreciation, in-kind, withdrawals), minus non-deductibles, with the annual limits applied. Prepared as an artifact like a declaration.
- **Registrul-inventar at a date:** the existing `ledger.inventoryRegister` (assets by inventory number, open items by partner, cash and bank), in the 14-1-2/b layout.
- **Double-entry option (OMFP 170 art. 5):** the native ledger, the trial balance and Registrul-jurnal 14-1-1, with an opening through 455 equal to the last Registrul-inventar.

### 4.2 Modules: carry over or need a PFA variant

| Module | Verdict |
|---|---|
| e-Factura issue/import, SPV, party status, evidence, documents | unchanged. The invoicer's PFA seller data (BT-30 is the CUI) is already modelled. |
| VAT recognition, settlement, D300/D394/D390, e-TVA | unchanged (accrual VAT). Rule: the fiscal register uses net amounts for payers and gross for non-payers. |
| Bank import, `bank.settle`, `cash.record`, cash register, Legea 70/2015 checks | unchanged. Add a **nature** requirement for unmatched lines on PFA books; a month does not close with a treasury line without a nature. |
| FX | rate rule differs: a new version of `ro.fx.rate_date.accounting` scoped `books=single_entry` = previous banking day (OMFP 170 pct. 18). No month-end revaluation (`fx.revalue` blocked for single entry). |
| Payroll run, D112 | unchanged; the projection classifies payments settling 421, 4315, 4316, 444 and 436 as salary or employer-contribution expense when paid. |
| Assets register | reused; **new `assets.depreciateFiscal`** (art. 28: 5,000 lei threshold, methods, super-accelerated 2026) and the Fișa mijlocului fix layout. The asset purchase is non-deductible in the projection. |
| Accruals and deferrals (408/418/471/472), `fx.revalue`, year-end close to 121, legal reserve, dividends, `tax.micro`, D100 micro, S1005 | **blocked** for `entity.form ∈ {pfa, ii, if}` with single-entry books. Cash basis makes deferrals pointless. |
| Declarations pipeline (prepare → validate → authorize → pdf → importSigned → submit) | reused for D212 and D204. `validated_official` is unavailable for D212 2026: the kind declares no official validation for that period, `declarations.validate` refuses it (`NO_OFFICIAL_VALIDATOR`), and authorization stays blocked (`NOT_VALIDATED`). |
| Obligations calendar | add D212 (25.05), D204 (end of Feb), the bonus window (by budget law), CASS option; remove S1005, D101 and micro for PFA. |
| Linked micro (SRL) | `tax.micro` reads the linked PFA's art. 53 receipts (§1.14). |

### 4.3 Data model additions

- **Profile axes** (company.ts `profileAxes`):
  - `entity.form`: srl, pfa, ii, if;
  - `books.system`: single_entry, double_entry; a change only from 1 January (OMFP 170 art. 4);
  - `pit.method`: real, norma, accommodation; per source, dated, with a 2-year lock after opting for real (art. 69^1);
  - `cas.status`: liable, pensioner, own_system; `cas.option`: yes, no per year;
  - `cass.exception`: salary ≥ 6 wages, pension, …, per year;
  - `pit.disability`, with its exempt period.
- **Sources** (a new table, or a profile fact per source): an activity source = CAEN, place, authorization number and date, start / suspension / end dates. D212 needs one `cap11` or `cap12` per source.
- **IF members:** `enterprise_members` with the party (CNP sealed in the existing `partyCnps`), quota %, representative flag, from/to and evidence (the acord de constituire). Cross-check that quotas add up to 100%.
- **Nature catalogue:** a mapping from (account or analytic, open-item kind) to (fiscal-register row, deductibility class). It is versioned in the rule register, because limits change. Limited classes are analytics, e.g. `623.PROTOCOL`, `6xx.VEH50`.
- **Loss vintages:** derived from the engine's own filed D212s (as D300 carries balances forward), plus an explicit `pit.lossOpening` memo entry with evidence for years before the engine.
- **Norm data:** the DGRFP value per county and activity, and coefficients, given by the preparer with the publication as evidence. The DGRFP publications are official but local, with no central dataset.
- **Rule register parameters** (each with its clause):
  - `ro.pit.rate` (art. 64);
  - `ro.min_wage.contributions` (axis `fiscal_year_start`, value on 1 January; art. 135^1 alin. (3));
  - `ro.cas.rate` and `ro.cas.thresholds` (art. 138, 148);
  - `ro.cass.rate` and `ro.cass.independent` {min 6, max 60 → 72 from 2026} (art. 156, 170, 174);
  - `ro.pit.loss` {70%, 5 years} (art. 118);
  - `ro.pit.limits` (art. 68 alin. (5), (7) lit. k));
  - `ro.pit.norma` {floor 12 wages, real above 25,000 EUR} (art. 69);
  - `ro.pit.accommodation` 30% (art. 68^3);
  - `ro.assets.threshold` 5,000 lei from 2026 (art. 28);
  - `ro.pit.bonus` (budget law, per year);
  - `ro.deadline.D212` (art. 122 alin. (3)), `ro.deadline.D204` (art. 125 alin. (4));
  - `ro.fx.rate_date.accounting` scoped by books system.
  - **New date axis:** `income_year`, or reuse `fiscal_year_start`.
- **Tax entries:** none needed for income tax, CAS or CASS. Those are annual computations from the projection. The resulting liabilities are booked by a `pit.d212.recognize` treatment: Dr titular's account / Cr authority (open item `tax.payable`). The owner's own taxes are personal, not business expenses (art. 68 alin. (7) lit. c); OMFP 3254 art. 5 alin. (5)). Payments are then tracked against 25 May and the bonus date.
- **Owner account:** contributions and withdrawals through a titular account (e.g. 4551.TITULAR, or a dedicated analytic); "not income" and "not expense" in the projection.

### 4.4 Build order, exit tests, oracles

| Phase | Build | Exit test | Oracle |
|---|---|---|---|
| P0 Profile and rules | `entity.form`, `books.system`, the parameters above with clauses; blocks on SRL-only treatments | `rules.parameters` lists every PFA parameter; 2027 values show `NO_VERSION`; register `check()` passes | the texts in §0 |
| P1 Registrul-jurnal and Registrul-inventar | nature tagging, the pro-rata projection, monthly totals, the 14-1-1/b and 14-1-2/b layouts | a synthetic PFA year (RON/EUR invoices, partial payments, cash, fees, contributions/withdrawals, a loan, VAT settlement): receipts − payments = change in treasury per account and month; every treasury line has a nature; no SRL treatment reachable | property tests; the bank statements |
| P2 Fiscal register | deductibility classes, annual limits (EUR at the annual BNR average), fiscal depreciation, non-cash items, losses | hand-computed cases from the expert (not by the engine); the norme examples: art. 118 (pct. 35 alin. (9): 38,750 → 3,875 lei) and normă (pct. 8 alin. (14): 11,500 → 1,150 lei) | expert fixtures FP-PFA-01… |
| P3 D212 real + CAS/CASS | the v11 writer; Sections 1/1, 3, 4, 7, 8; Ch. II option | (a) income 2024: DUKIntegrator with `D212Validator_01082025.zip` passes and rejects broken files; (b) income 2025: the same data typed into ANAF's web form gives identical totals and an XML diff equal to the engine's, a manual oracle; (c) income 2026 blocked until ANAF publishes its package | ANAF validator J13.0.1, ANAF web form |
| P4 Normă, IF, D204 | `cap12`, coefficients, the 25,000 EUR test; members and distribution; D204 | D204 passes `D204_16012026.zip`; the members' D212 sums equal the D204 distribution; a normă PFA with gross over 25,000 EUR is forced to real for the next year | ANAF D204 validator |
| P5 Shared modules with a PFA profile | run the D300/D394/D112/cash suites with `entity.form=pfa` | existing official validators pass; payroll payments classified as expense when paid; employee cap warnings (3/8/0) | existing validators |
| P6 Double-entry option | switch at 1 January with the 455 opening | the opening equals the last Registrul-inventar per item | invariant test |
| P7 Pilot replay | a real PFA year against the filed D212 and the accountant's registers | every difference explained and signed off | filed returns |

---

## 5. Open questions for the expert contabil

1. **Double-entry option:** can a PFA, II or IF opt for double entry, given OUG 44/2008 art. 15 ("vor ține contabilitatea în partidă simplă") and OMFP 170 art. 3's carve-out? Or only through L82/1991 art. 1 alin. (5)?
2. **Fișa pentru operații diverse:** required, or optional since OMFP 170 repealed OMFP 1040/2004? If used, which model?
3. **IF under art. 125:** is an IF an association for D204 and distribution, even though the Code does not name it?
4. **VAT-inclusive receipts:** allocating partial receipts and payments of invoices with VAT (pro rata to net and VAT), and rounding.
5. **Foreign currency:** income in lei at the BNR rate of the previous banking day (OMFP 170 pct. 18). Do exchanges between own currency accounts, or FX differences, create income or expense on a cash basis?
6. **Withholding at source:** is a PFA "an entity obliged to keep accounting" (art. 72, 84^1), so that it withholds on rent and IP and files D100 and D205?
7. **D406 SAF-T:** answered by the text (§7.9): PFA, II and IF are exempt (OPANAF 1783/2021 anexa 5 pct. 4 lit. a)–c), as replaced by OPANAF 407/2025). Only whether a PFA on the double-entry option would file (lit. n) is for single-entry entities that opt) stays for the expert, and that option is UNSUPPORTED anyway.
8. **CASS minimum:** the art. 174 alin. (7)–(8) exceptions, applied per year in the engine; the evidence needed for salary or pension.
9. **CAS and CASS deduction:** the pro-rata deduction with several sources and with normă sources (art. 118 alin. (2^2)–(2^4)).
10. **Norm values:** the authoritative source per county; is a preparer-supplied value with the DGRFP PDF as evidence acceptable?
11. **Option deadline for the real system:** Code art. 69^1 (25 May) versus norme pct. 8^1 (15 March / 30 days). Confirm the Code governs.
12. **Fixed-asset threshold:** the 5,000 lei date of effect and the act; does Title II art. 45 alin. (21^3) apply to PFAs? The treatment of assets of 2,500–5,000 lei bought earlier.
13. **Bonus:** the legal basis of the 3% for income 2025 (budget law 2026) and the rule for 2026.
14. **Employer contributions:** what limit art. 68 alin. (5) lit. k) imposes, if any.
15. **Payroll timing:** December salaries paid in January are deductible in January. Confirm, and confirm that withheld taxes paid to ANAF count as salary expense when paid.
16. **D212 validator:** is any official validator or structure coming for an_r = 2026? Until then, is the web form an acceptable oracle, or must filing go through it?
17. **Cash ceiling:** does Legea 70/2015 art. 4^2 (the 50,000 lei ceiling) bind PFAs? Its current text was not read.
18. **Repealed estimated income:** which act repealed art. 120 and 120^1, and do transitional effects remain for older years?
19. **Exchange difference on a fixed asset paid in currency:** a cost or income of the year it is paid, as the engine reads art. 68 alin. (4) lit. a) with OMFP 170 pct. 18, or part of the asset's fiscal value, recovered by depreciation? The total is the same, the years differ.
20. **Card takings over a year's end:** income of the year the customer paid, or of the year the acquirer paid the bank account? Art. 68 alin. (2) lit. a) says only "sumele încasate". Applied: the day of the bank statement, as within the year, because norme pct. 26 alin. (12) to art. 282 dates a card payment so for VAT on collection, used here by analogy. The other reading: the day of the Z report, the document of the daily takings with a fiscal cash register (OMFP 170/2015 cap. III pct. 19). The register stays final and names the amount and both readings (`PIT_CARDS_YEAR_END`, a note; none on a norm).
21. **A change between a norm and the real system within a month:** the engine depreciates from the first whole month after it. No text read says how that month counts.
22. **The 1,500 lei a month of an M1 car (art. 28 alin. (14)):** does it bind a PFA? Applied: art. 68 alin. (4) lit. d) requires expenses to respect the depreciation rules of Title II, alin. (7) lit. k) leaves depreciation out of the 50%, and norme pct. 7 alin. (5) lit. n) and alin. (7) send it to art. 28. The other reading: "după caz", and a limit written for the taxable profit, leave the whole depreciation deductible.

## 6. Not sourced or not verified

- Exact effective dates of the 5,000 lei asset threshold and of the art. 120 / 120^1 repeal.
- D212 2026 XML: only the root attributes, read from ANAF's public JS. The element list is the 2025 structure's (v11).
- 2027 minimum wage, CAS and CASS bases.
- Legea 70/2015 consolidated text.
- OUG 44/2008 amendments after 17.01.2017.
- OMF 1960/2025 application date [SECONDARY].
- The micro-link norms example still uses an old 500,000 EUR figure; the 100,000 EUR limit is from the register (`ro.micro.revenue_limit_eur`).

---

## 7. Built: P0–P2 (30 October 2026)

Every value below is still `extracted`; nothing is reviewed. The open questions of §5 stand, and the choices made for them are listed at the end.

### 7.1 P0: profile and rules

**Profile axes** (`modules/company.ts`, helpers in core `ro/entity.ts`):

| Axis | Values | Rule enforced by `profile.record` |
|---|---|---|
| `entity.form` | `srl`, `pfa`, `ii`, `if` | no fact means `srl`; never between `srl` and `pfa`/`ii`/`if` (`ENTITY_FORM_CHANGE`); `pfa` ↔ `ii` ↔ `if` allowed (change of form, art. 68 alin. (7^1)) |
| `books.system` | `double`, `single` | no fact means the form's own (single for `pfa`/`ii`/`if`); `single` only for `pfa`/`ii`/`if`; `double` for `pfa`/`ii`/`if` refused until question 1 is answered (`BOOKS_SYSTEM_FORM`) |
| `cas.status` | `liable`, `pensioner`, `own_system` | `pfa`/`ii`/`if` only (`PROFILE_FORM`); read at 31 December of the income year |
| `cas.option` | `no`, `yes` | as above (art. 148 alin. (4)) |
| `cass.exception` | `none`, `salary`, `other_income`, `pension`, `previous_year` | as above (art. 174 alin. (7)–(8)) |
| `income_tax` | (existing) | refused for `pfa`/`ii`/`if` (`PROFILE_FORM`) |

**Income sources:** table `acc_income_sources` (migration `0012_income_sources`), one version per change: CAEN, place and county, authorization, start, suspension and end dates, liberal profession, method `sistem_real` (`required` or `option`) or `norma`, evidence. Operations `pfa.sources.record` (human approval) and `pfa.sources.list`. Checked by the module and again by the trigger `inv_income_source_guard`:

- `income_source_sequence`: versions numbered without gaps, the first from the start date, none earlier than the previous;
- `income_source_form`: only after an `entity.form` fact of `pfa`/`ii`/`if`;
- `income_source_method_date`: to a norm, or to the real system by option, only from 1 January; the real system the law requires may start mid-year (norme pct. 8 alin. (13));
- `income_source_option_lock`: back to a norm only at the start of a new 2-year period of the option (art. 69^1 alin. (2)–(3), read as tacit renewal for further 2-year periods).

CHECK constraints: CAEN four digits; `real_basis` exactly when the method is `sistem_real`; no norm for a liberal profession; dates in order.

**Parameters** (core `ro/pit/parameters.ts`, axis `fiscal_year_start`; sources and clauses in `ro/sources`):

| Key | 2025 | 2026 | Clauses |
|---|---|---|---|
| `ro.pit.rate` | gap | 10% | art. 64 alin. (1) lit. a), art. 69^2 |
| `ro.pit.rounding` | as 2026 | incomes, expenses and tax bases: leu, ≤ 50 bani dropped; the tax and contributions follow `ro.declaration.rounding` | art. 66 |
| `ro.pit.loss` | gap | 70%, 5 years; losses before 2024: 7 years | art. 118 alin. (4)–(5); OPANAF 2736/2025 instr. rd. 6 |
| `ro.pit.limits` | as 2026, without occupational pensions, PEPP and investments (null: the deduction did not exist) | 2% protocol, 5% scholarships, 5% social, 5% professional, 50% vehicles, 4,000 EUR associations, 400 EUR pensions/occupational/PEPP/health/ETF, 100 EUR sport; occupational pensions, PEPP and investments only when paid from 1 March 2026 (`newLimitsFrom`), the whole year from 2027 | art. 68 alin. (5)–(7); norme pct. 7 alin. (6)–(7); OUG 8/2026 art. 6 pct. 27–28, art. 10 alin. (6)–(10) |
| `ro.pit.norma` | gap | floor 12 minimum wages; real above 25,000 EUR | art. 69 alin. (3), (9); L239/2025 art. XII pct. 6, art. XIII |
| `ro.pit.natures` | as 2026 | the nature catalogue (§7.2); `*.CEID` not deductible before 2027 (`excluded.ceid`), in full from 2027 (`expense.ceid`) | art. 68 alin. (2)–(7); OMFP 3254/2017 art. 4–5; OMFP 170/2015 cap. V; L202/2026 art. 19 pct. 2 (2027) |
| `ro.min_wage.contributions` | 4,050 | 4,050; 4,325 for 2027 (each year closed) | HG 1506/2024 art. 1; HG 146/2026 art. 1; art. 135^1 alin. (3) |
| `ro.cas.rate` | gap | 25% | art. 138 lit. a) |
| `ro.cas.independent` | gap | threshold 12, bases 12/24 wages | art. 148 alin. (1)–(4), art. 150 alin. (1); L239/2025 pct. 18 |
| `ro.cass.rate` | gap | 10% | art. 156 |
| `ro.cass.independent` | min 6, cap 60 wages | min 6, cap 72 wages | art. 170 alin. (1), 174; L239/2025 pct. 19, art. XIII; OPANAF 2736/2025 instr. pct. 47.1 (2025) |
| `ro.fx.rate_date.accounting` | | now scoped `books`: `single` = `before` (last banking day before the operation) | OMFP 170/2015 cap. III pct. 18 |

Open-ended versions are reviewed through 2027-06-30, so the income of 2027 is computed and 2028 is `BEYOND_HORIZON`; the minimum wage has one version per year, so 2028 is `NO_VERSION`. Legea 202/2026 is registered without a copy (its clause is `pending`). New registered sources: OMFP170/2015, OMFP3254/2017, L239/2025, OPANAF2736/2025, OUG44/2008 (all with the snapshot hashes of §0).

**Blocks:** on single-entry books, proposals of `accruals.*`, `deferrals.*`, `fx.revalue`, `year.closeResult`, `year.legalReserve`, `year.transferResult`, `dividends.*` and `tax.micro` carry the blocking issue `SINGLE_ENTRY_EXCLUDED` (core `singleEntryExcluded`, checked in `Proposals.evaluate` at the entry's date). `declarations.prepare` refuses S1005 with `SINGLE_ENTRY_EXCLUDED`, and `obligations.calendar` no longer lists S1005 for such years.

### 7.2 P1: the registers as projections

**Natures** (core `ro/pit/natures.ts`): kinds `income`, `expense`, `limited`, `excluded`, `asset`, `vat`, `transfer`, `advance`. The catalogue maps account prefixes (longest wins) and analytic tags (win over prefixes: `*.PROTOCOL`, `*.VEH50`, `*.SOCIAL`, `*.BURSE`, `*.CONTRIBPROF`, `*.ASOCPROF`, `*.PENSIE`, `*.PENSIEOCUP`, `*.PEPP`, `*.SANATATE`, `*.SPORT`, `*.ETF`, `*.CEID`, `*.PERSONAL`, `*.SPONSOR`, `*.TITULAR`) to a nature, with a separate nature for money paid out where it differs (4551 contribution/withdrawal, 16x/519 loan/repayment).

**Attribution** (core `ro/pit/journal.ts`), for each posted line on 5121, 5124, 5311, 5314 (and analytics):

1. a counter-line on an invoice's open item takes the invoice's composition: the other lines of the entries in journals VANZARI/CUMPARARI that touched the item (the invoice and its credit notes up to the end of the year of the payment, a note shared with other positions for this one's part), netted per account, pro rata to the amount settled (largest remainder), so net, VAT, non-deducted VAT and advances keep their accounts;
2. a realized exchange difference (765/665) in the same entry is folded into the settled income or expense parts, not the VAT (cash basis at the receipt rate); on a fixed asset alone it stays `expense.fx` or `income.fx`, since the asset keeps its entry value;
3. an item a credit note opened for what is to be given back (461, 462) takes the nature of what the note took back; any other item without a document (542, 4551, 461/462, payroll 421/43x/444) takes its control account's nature; a plain line its account's;
4. treasury lines of one entry on opposite sides offset as a transfer; DESCHIDERE entries are opening balances, not rows.

A line no rule classifies is `unclassified`; an invoice whose composition cannot be read is `unattributed`. Both are reported, and the close check `pfa.natures` blocks the month (`PFA_NATURE_MISSING`).

**Operations** (`kernel/reports.ts`, defined in `engine.ts`):

- `pfa.journal` {year, month?}: rows (nr. crt., date, document, explanation, receipts and payments in cash and bank, natures; the currency amount and rate in the explanation), monthly totals, and per treasury account and month the opening, receipts, payments and closing. Single-entry books only (`SINGLE_ENTRY_ONLY`).
- `pfa.inventory` {occasion: start | year_end | cessation, year?}: fixed assets one by one at entry value (from the asset register), stocks (30x–38x), receivables and payables by partner at what is left, other class-4 balances, cash and bank. 4551, equity and depreciation are left out. `INVENTORY_ASSETS` when the 2xx balances differ from the cards.

### 7.3 P2: Registrul de evidență fiscală

Core `ro/pit/register.ts`: `realSourceIncome` (gross income; expenses in full or within art. 68's limits in the article's order, the alin. (6) base before protocol and scholarships; excluded items listed apart; totals rounded per art. 66; an amount paid for a deduction not yet in force is not deducted, `PIT_LIMIT_NOT_IN_FORCE`; one without its payment date under a limit dated within the year blocks, `PIT_LIMIT_DATE`; CEID contributions name the conditions of Legea 202/2026, `PIT_CEID_CONDITIONS`), `adjustedNorm`, `offsetLosses`, `casDue`, `cassDue`, `deductibleContributions`, `incomeTax`.

Operation `pfa.fiscalRegister` (what it leaves out is read from the facts of the year, §7.11) {year, eurAnnualRate?, casIncome?, otherIncome?, openingLosses[], adjustments[], norms[]} (`modules/pit.ts`): for the year's single source, the journal's natures plus non-cash items (fiscal depreciation, §7.10; expense reports against 542; what the holder paid or collected personally on 4551, §7.10; adjustments with evidence); losses from `openingLosses` and from the books' earlier years, simulated year by year; CAS and CASS from the profile (a holder who became exempt from CAS within the year blocks, `CAS_STATUS_CHANGED`: art. 151 alin. (3) recalculates the threshold and the base for the months before, which is not computed; not raised when the whole year's gross income, norms and other income counted are below those months' threshold and no option was made; a CEID contribution paid by a pensioner blocks, `PIT_CEID_PENSIONER`); deductible contributions; taxable income and tax. It returns the register rows, the excluded items, the contributions, the tax, every issue and the parameter versions used. Blocking issues mean the figures are not final.

### 7.4 Tests and oracles

- Core `test/pit.test.ts`: the norms' examples (pct. 8 alin. (14): 11,500 → 1,150 lei; pct. 35 alin. (9): 38,750 → 3,875 lei under the example's own 2018 rule), and fixtures built from the texts, marked as such (CAS bands, CASS minimum/cap/exception, the art. 118 example under the 2026 rules → 2,685 lei, loss windows, art. 68 limits, norm floor and proration), plus the projection's attribution cases.
- Engine `test/engine/pfa.integration.test.ts`: a 2026 PFA (invoices issued and received, bank and cash, a laptop as a fixed asset, a fine, fuel at 50%): the Registrul-jurnal (P1 exit test: per account and month, receipts − payments = the change, and the closing equals the trial balance), the Registrul-inventar, the fiscal register (net 45,042 lei, CASS 4,504 lei, tax 4,054 lei), an EUR receipt at the previous banking day's rate, profile and source rules, blocked treatments and S1005.
- Invariants: one attack per income-source rule.

### 7.5 Choices made for open questions

- **Q1 (double entry):** refused for `pfa`/`ii`/`if` until answered.
- **Q3 (IF):** an IF is handled as one taxpayer with one source; members, quotas and D204 are P4. Per-person euro limits count one person.
- **Q4 (partial payments):** pro rata to the invoice's composition, net and VAT.
- **Q5 (FX):** single-entry books book at the previous banking day's rate; the realized difference goes to the income or expense settled; differences without an invoice are income (`income.fx`) or a deductible expense (`expense.fx`).
- **Q9:** CAS and CASS deducted in proportion to the real-system net income within the cumulated income; the person's other independent activities are an input (`otherIncome`), zero when not given; intellectual property is declared apart (`declaredIncome`), counted for CAS and for the CASS of art. 170 alin. (2) unless the person had salaries or a pension (`otherStatus`).
- **Q14:** employer contributions deducted in full, flagged `PIT_EMPLOYER_LIMIT`.
- **Q15:** salaries, withheld contributions and tax (421, 431x, 444) are salary expense when paid; 436 an employer contribution.
- **Not modelled, reported instead:** several sources in a year (`PIT_SOURCES_MULTIPLE`), a mid-year change of method (`PIT_METHOD_CHANGE`), a norm alongside another activity (`PIT_NORMA_MIXED`), invoices settled without money (`PIT_NONCASH_SETTLEMENT`), assets disposed of (`PIT_ASSET_DISPOSED`, the undepreciated value as an adjustment), a missing owner status (`CAS_STATUS_UNSTATED`, `CASS_EXCEPTION_UNSTATED`).
- **Interpretations to confirm:** a loss year contributes zero to the CAS and CASS cumulation; the option for the real system renews for 2-year periods, so the return to a norm is possible only at their start; inventories list cash and bank and leave out the owner's account 4551; fiscal depreciation stops the month before disposal.


### 7.6 P3: the Declarația unică (D212)

Built 30 October 2026. Every value is still `extracted`.

**What the sources said, checked by running them:**

- `D212Validator_01082025.zip` (J13.0.1 / P10.0.0) is still the newest package on ANAF's page; the URL and SHA-256 of §0 are confirmed. It is pinned in `scripts/validators/sources.json` **in the SAF-T kit** (`anaf-saft`): in the general kit (DUKIntegrator 1.4.17.3.3) it fails with `NoClassDefFoundError: dec/DECTagCtx`; only the SAF-T kit's newer `dec` library loads it. `saftKinds` now routes D212 there.
- J13.0.1 enforces the XSD (attribute names and types, the CAEN Rev. 2 list, `situatie_optiune` A–F, non-negative amounts), the CNP's control digit, the namespace by period (an_r 2024 is refused with another namespace) and the rules R1, R4 (`totalPlata_A`), R6.2, R7, R8, R10 and `Rcass_estimat`. It does **not** enforce the structure's arithmetic (a wrong CAS, CASS, tax or `dif_de_plata` passes), and it does **not** enforce `an_r = 2025`: an_r 2026 and 2027 pass in namespace v11. §3.1's "it validates income of 2024 only" holds only because the 2026 form's new attributes (`initiala_c`, `cass_anuala_ai`, `den_venit`…) are unknown to its XSD.
- The web form (V-1.8.10) writes the XML in its browser code and posts it to a server check (`actionValidare`) that is not public. Its structure for our case was read from the bundle (SHA-256 e93cef76…): root, `oblig_realizat`, `cap11` and `oblig_estimat` attribute lists and order, the zeros it writes, the weights rounded to 4 decimals and printed with 5, `impozit11` not written for 1016, `forma_org` 4 replacing `mod_forma_org`, `bifa_succesor` gone, the constants `Number("4050")`, 6/12/24/60 wages, 25%, 10%, and 70% for losses.

**Core** `ro/declarations/d212.ts`: `d212Format(year)` (2024 → an_r 2025, D212_A1.0.3, validator J13.0.1; 2025 → an_r 2026, the web form's structure, no validator; other years null), `calculateD212`, `writeD212`, `checkD212`. The model holds the fiscal register's amounts in whole lei; the writer derives only what the form derives (net or loss, recalculated income, the weights, Section 4's taxable income, Section 7). `checkD212` carries the structure's controls against the constants each structure states (minimum wage 3,300 for 2024 and 4,050 for 2025; CAS bands and bases; CASS minimum, cap and the minimum's difference; 70% of the net income for losses; Section 4; the option's 24,300 / 2,430 lei). The tax and the contributions equal the structure's to the leu. A loss offset one leu less because art. 66 drops 50 bani, a norm one leu off and the weights' one leu of taxable income are warnings (`D212_ROUNDING`); any other difference is an error.

**Engine** `modules/d212.ts`, kind `D212`, period = the income year: prepared from `pfa.fiscalRegister`'s computation and the profile. Options: the holder (`holderPartyId`, an individual partner whose CNP is sealed through `parties.recordCnp`), their name, initial and domicile, phone and e-mail, the IBAN for refunds, the register's own inputs (`register`, without the year), the CASS option of Chapter II (situation B after a loss, C after a zero net income; base and CASS from `ro.cass.option`, `ro.min_wage.contributions` and `ro.cass.rate` of the filing year) and `rectifies` (income, option, both). The read set is every line up to the year's end (losses come from earlier years), the profile, the asset register and the income sources' versions. `DeclarationKind.officialValidation(period)` is new: false for the 2025 income, so its return is never sent to DUKIntegrator, `declarations.validate` refuses it (`NO_OFFICIAL_VALIDATOR`) and authorization stays blocked (`NOT_VALIDATED`): it is filed through the web form. The CNP appears only in the XML.

**Refused, with the code:** a year without a structure (`FORMAT_GAP`), the register's gaps (`RULE_GAP`: the engine's register has no PIT values for 2024 or 2025, so in production both years stop here until they are sourced), an IF (`D212_IF`), a form other than PFA/II (`D212_FORM`), a change of form in the year (`D212_FORM_CHANGE`), income outside the books (`D212_OTHER_INCOME`), norms (`D212_NORMA`), more than one source or not the real system (`D212_SOURCE`, and the register's `PIT_SOURCES_MULTIPLE`…), an unstated CAS or CASS status (`CAS_STATUS_UNSTATED`, `CASS_EXCEPTION_UNSTATED`), a missing authorization (`D212_AUTHORIZATION`), a holder without a sealed CNP (`D212_CNP`), amounts with bani (`D212_BANI`), an option that does not fit the year (`D212_CASS_OPTION`), the CAS option below the threshold in the 2024 structure (`D212_CAS_OPTION`), and the checks' codes `D212_YEAR`, `D212_AMOUNT`, `D212_NAME`, `D212_ADDRESS`, `D212_IBAN`, `D212_CAEN`, `D212_SEAT`, `D212_DATE`, `D212_LOSS`, `D212_CAS`, `D212_CASS`, `D212_SECTION4`, `D212_TOTAL`, `D212_RECTIFICATION` (warnings: `D212_ROUNDING`, `D212_PHONE`, `D212_EMAIL`, `D212_SUSPENSION`, and `D212_ADDRESS` for characters the 2024 structure lists as not allowed but J13.0.1 accepts). Not written at all: non-residents, withholding at source, the disability exemption, the bonus of Section 8 (`bifa18` = 0), dependants.

**Rules:** `ro.cass.option` {6 wages} (2025: OPANAF 2.736/2025 instr. pct. 49.1.5; 2026: Code art. 180 alin. (2)); `ro.deadline.D212` = 25 May of the next year from the income of 2025 (Code art. 122 alin. (3); OPANAF 2.736/2025 instr. cap. I pct. 1; a new deadline kind `next_year_date`). `obligations.calendar` lists D212 for each income year of a PFA, II or IF.

**Tests:** core `test/d212.test.ts` (the web form's worked example attribute for attribute and in the form's order, the CASS minimum, a loss with the option, a pensioner, losses carried, the 2024 structure, the rounding conflict, the controls); `scripts/validators/official-d212.test.ts` (seven synthetic 2024 returns J13.0.1 accepts; nine mutations it rejects); `test/engine/pfa.integration.test.ts` (2024 from the books to `validated_official`, stale after a later entry; 2025 prepared and never validated; the refusals; the calendar). The two engine tests for 2024 and 2025 run on a register with **test fixtures** for those years (the 2026 rules, with the 2024 structure's 3,300 lei and 60 wages), marked as such: they test the path, not the values.

**Choices to confirm (expert contabil):**

- Rounding: the tax bases drop 50 bani (art. 66), the tax and contributions round them up (OUG 59/2005 art. 1), as the form does; a loss offset or a norm where the form's rounding differs is written with the register's figure and a warning.
- Section 4 rows 2–3: in the 2024 structure the register's deductions, capped at the recalculated income (art. 118 alin. (2^4); the structure's rd.1 ≥ rd.2 + rd.3); in the 2025 form the weighted 4.1/4.2 amounts, uncapped, as the form writes them. The taxable income and the tax are the same.
- The 2025 form's zeros and absences for a loss, for income below 12 wages and for a pensioner (`statut` 2; `statut` 5 for an own system) are read from its code, not confirmed by ANAF: the manual oracle (typing the same data into the form and comparing the XML) is still to be run. `den_caen` (the form's CAEN title) is not written; `adresa_c` is, though the form has no field for it.
- The fiscal register's PIT parameters for 2024 and 2025 are not in the register: sourcing them (the 2024 instructions, OPANAF nr. 1929/2025, were not read) is what unblocks those years in production.

### 7.7 The 2025 income year in the rule register

- **Sourced versions for 2025** (`2025-01-01`–`2025-12-31`), from the instructions in OPANAF 2736/2025's annex:
  - `ro.pit.rate`, from rd. 9;
  - `ro.pit.loss`, from rd. 6;
  - `ro.cas.rate` and `ro.cas.independent`, from pct. 43 and 46;
  - `ro.cass.rate`, from pct. 47.1.
- **From the Code as it stood in 2025:** the euro limits of `ro.pit.limits` (art. 68 alin. (5)), before OUG 8/2026 added occupational pensions, PEPP and investments.
- **Carried from the 2026 consolidated text:** `ro.pit.rounding` (art. 66), the other limits of `ro.pit.limits` and `ro.pit.natures` (art. 68 alin. (2)–(7)). They are taken as unchanged because none of OUG 156/2024, Legea 141/2025, Legea 239/2025 (which changes only art. 68 alin. (1)) or Legea 204/2026 amends those paragraphs. The expert confirms.
- **Effect:** the D212 for 2025 income is prepared from the engine's own register, no longer from test values.
- **Still gaps:**
  - 2024 income;
  - `ro.pit.norma` for 2025 (sourced since, §7.9). The register reads it only for a source on a norm, so a source in the real system is unaffected.


### 7.8 P4: normă de venit, the family enterprise's members, D204

Built 30 October 2026. Every value is still `extracted`; nothing is reviewed.

**Sources added** (snapshots in `.sources/`, registered in core `ro/sources`):

| Id | What | SHA-256 |
|---|---|---|
| OPANAF470/2021 | Formular 204 and its instructions (anexa 2), income from 2020 | `6e22afaee25f50f3bcf928a39992db3f3cc6a953d907d3f377fc674609393fb9` |
| OPANAF90/2022 | Replaces the form of anexa 1, income from 2022; the instructions stay 470/2021's | `d6148e2397db765f1106d4609092688a11d7a1bfdb1ae911881003896f7339bf` |
| ANAF/D204-structura-2025 | XML structure `declaratie:v3` for an >= 2018, 15.01.2026 | `1aa53edc1e1b35c5e52d042d3635b9d152690f373661c3425760a12421a44f3a` |
| OPANAF97/2019 | The earlier form 204 (income 2018–2019), kept for the deadline history | `d389db58065d6de85c119cca7d1aadc3fd9bf3a659f5caef83d55de76cfecdf0` |

`D204_16012026.zip` (J3.0.14 / P2.0.2) hashes `5679dd855e0142f066a3715101ed803e079f3dba2416d3f43ccf529bdd541aee`, as §0 says. It is pinned in `scripts/validators/sources.json` in the **general kit**: unlike D212's it loads in both kits, with the same verdicts (only the wording of structural errors differs).

**What the validators check, verified by running them:**

- **D204 J3.0.14:**
  - checks the CNP, CUI and NIF control digits, the lists (counties, CAEN by year: Rev. 2 to 2024, Rev. 2 and Rev. 3 from 2025), the dates (R40–R41.2), the loss rows (R46.1, R46.2), `totalPlata_A = 0` and empty attributes;
  - does **not** require the quotas to add up to 100%, does not tie `net3` to `venit3 − chelt3`, does not compare the shares' sum with the total or `nr_asoc` with the members, and only **warns** (R57.2, R58.2) about a share more than 1 leu from the quota.
  - `checkD204` adds those as errors (the structure's own ERR rows), and a sum of shares different from the total as a warning.
- **D212 J13.0.1 and `cap12`:** `validateCap12` is empty; only R8 (`bifa112` ⇒ `cap12`) touches it. The 2024 structure's Subsection 2 is **only for an activity started in December 2024** (its rules on `norma_data_incep`); the others' 2024 norm tax was set in the declaration filed in 2024. The writer refuses other 2024 norm returns (`D212_NORMA_START`).

**Normă de venit** (`pfa.fiscalRegister`, core `adjustedNorm`):

- The norm is a person's statement, with the DGRFP publication as evidence (`pit.norm`, §7.11, or `norms[]`), now with the **criterion** (01–13, as the web form codes and names them: `normCriterionNames`) of the highest increasing and reducing coefficients.
- The register returns rd. 8 (`yearly`: the norm × increase × reduction), the days of activity and of interruption, rd. 9 (`adjusted`, prorated over 365 days) and the tax.
- The floor of 12 minimum wages blocks (`PIT_NORM_FLOOR`).
- **The 25,000 EUR threshold, both ways:**
  - this year's gross income above it is a note: real system from next year (`PIT_NORMA_THRESHOLD`);
  - last year's gross income above it blocks this year's norm (`PIT_NORMA_REAL_REQUIRED`). It is read from the books, or from `previousGross` when the books do not hold that year (`PIT_NORMA_PREVIOUS_GROSS`), at last year's BNR average (`previousEurAnnualRate`, else `PIT_EUR_RATE`).
- The 2-year option lock is P0's (module and trigger).
- **`ro.pit.norma` for the income of 2025 stayed a gap** (sourced since, §7.9, from the portal's 2025 consolidation and OUG 128/2024):
  - OPANAF 2736/2025's instructions state neither a floor nor a threshold;
  - Legea 239/2025 rewrote art. 69 alin. (3) only from the income of 2026, and the earlier wording is not in the sources;
  - when alin. (9) (25,000 EUR) took effect cannot be read from the consolidated text.
  - A 2025 norm source therefore stops at `RULE_GAP`; the engine tests use a marked fixture.

**D212 on a norm** (core `D212Norm`, `cap12`):

- **2024 structure:** the flat `cap12` (norm, rd. 8, rd. 9, rd. 9.1, tax); `bifa111` 0 and `bifa112` 1.
- **Web form:** `cap12` with one `norma_loc` and a `corectie` per coefficient. It writes `real_ajustare` 0 when there is no coefficient, as the form does. It does **not** write the place's county, locality and street codes: they come from ANAF's nomenclators, which are not public (`D212_NORMA_PLACE` warning).
- **Both:** CAS and CASS count rd. 9. Section 4 is empty, and the norm's tax goes into Section 7.
- **Checks:** rd. 8 from the coefficients, rd. 9 from the days, and the tax at 10%. One leu off is a `D212_ROUNDING` warning; more is `D212_NORMA`. A sum owed raised to one leu has the same warning: ANAF's form shows 0.

**Family enterprise members** (table `acc_enterprise_members`, migration `0013_enterprise_members`):

- **One version per agreement** (the acord de constituire, then each addendum), recorded whole by `if.members.record` (human approval). `if.members.list` returns no CNP.
- **Each member row holds:** its position, the party (an individual with a sealed CNP), the quota in hundredths of a percent, the representative flag, from/to and the evidence.
- **The module checks** (codes `ENTERPRISE_MEMBER_*`): the form `if` on the date; at least 2 members (OUG 44/2008 art. 28); quotas adding to 100% and one representative (art. 29); CNPs sealed; distinct members; an addendum after the previous agreement.
- **The trigger `inv_enterprise_member_guard` checks again**, with one attack each in `invariants.integration.test.ts`:
  - `enterprise_member_version`: numbering of agreements and positions;
  - `enterprise_member_form`;
  - `enterprise_member_cnp`;
  - `enterprise_member_quota`: never above 100%;
  - `enterprise_member_representative`: at most one;
  - `enterprise_member_terms`: one date and evidence per agreement;
  - `enterprise_member_complete`: a new agreement only after a complete one (≥ 2 members, exactly 100%, one representative);
  - `enterprise_member_dates`.
- **The last agreement's completeness** cannot be checked by a row trigger while it is being written. The operation checks it, and so does the register (`PIT_IF_MEMBERS_INCOMPLETE`).
- The export includes the table.

**The IF's register and D204:**

- **The register:** for an IF, `pfa.fiscalRegister` returns the source and `enterprise` with each member's share of the net income or loss. Its `contributions` and `tax` are null: they are each member's.
  - **Shares:** to the leu, largest remainder, so that they add up. This is within the structure's `round(net × cota)` ±1.
  - **Blocking cases:** no agreement (`PIT_IF_MEMBERS`), a change in the year (`PIT_IF_MEMBERS_CHANGE`; the norms' interim allocation of pct. 41 alin. (6) is not built), or an incomplete agreement.
  - **On a norm:** nothing is distributed (`PIT_IF_NORMA`).
- **D204** (core `ro/declarations/d204.ts`, engine kind `D204`, period = income year):
  - Pinned for the income of 2022–2026.
  - **Filled from:** the register's totals and shares, the company's name and CUI, and the representative's name and CNP.
  - **Taken from the options:** the addresses, the contract as registered with the fiscal body (`nr_contr`, `data_contr`), the locality and the Bucharest sector.
  - It reaches `validated_official` in the general kit.
  - **Refused:** not an IF (`D204_FORM`), on a norm (`D204_NORMA`), a change of form (`D204_FORM_CHANGE`), several sources (`D204_SOURCE`), and the checks' `D204_*` codes.
- **D212 of a member (extended):**
  - `holderPartyId` is the member. `member` gives their CAS status and CASS exception (`D212_MEMBER` if missing). `association` gives the registered contract (`D212_ASSOCIATION`).
  - **cap11 is `forma_org` 2**, and only the net income or loss distributed is written:
    - web form: `nr_doc_asociere` and `data_doc_asociere`, no `venit_brut`/`chelt_deduc`;
    - 2024 structure: the contract in its single document field.
  - **The member's own figures:** the losses carried are their shares of the books' earlier years plus their declared opening losses; CAS, CASS and tax are on their share.
  - **Refused:** a non-member (`PIT_IF_MEMBER`), and members of an IF on a norm (`D212_IF_NORMA`: each member's own norm is not modelled).
  - The integration test checks that the members' D212 add up to the D204's distribution.

**D204 deadline: the last day of February.**

| Text | Deadline |
|---|---|
| Code art. 125 alin. (4) | last day of February |
| OPANAF 470/2021 anexa 2 pct. 3, as OPANAF 138/2026 rewrote it from the income of 2025 | last day of February |
| Norme metodologice, titlul IV pct. 41 alin. (4) (not updated) | 15 March |
| OPANAF 97/2019 pct. 3 lit. a) (income 2018–2019) | 15 February |

- `ro.deadline.D204` is the last day of February: a norm cannot give a later deadline than the Code it applies.
- `obligations.calendar` lists D204 for each income year of an IF in the real system.
- §1.15's "15 February" was OPANAF 97/2019's, which OPANAF 470/2021 replaced from the income of 2020.

**Choices to confirm (expert contabil):**

- **An IF is an association under art. 125.** The Code, OPANAF 470/2021 and 90/2022 never name it; norme pct. 41 alin. (1) lists "asociații familiale".
- **Shares** by largest remainder (sum exact), not each `round(net × cota)`.
- **A member's 2024 `nr_doc_autoriz`** carries the association contract ("autorizare/ contract de asociere").
- **Norm proration** over 365 days in a leap year too (norme pct. 8 alin. (10)).
- **The previous year's 25,000 EUR test** uses this year's rule.
- **Each member of an IF on a norm owes the whole norm** (art. 69 alin. (3), "stabilită pentru fiecare membru asociat"). This is read, not built.


### 7.9 Phase 2 PF: several sources, method change, declared income, 2025 norms; D406; quarterly D112

Built 4 November 2026. Every value is still `extracted`; nothing is reviewed.

**Sources added** (snapshots in `.sources/`, registered in core `ro/sources`):

| Id | What | SHA-256 |
|---|---|---|
| OPANAF407/2025 | Replaces anexa 5 of OPANAF 1783/2021 (who files D406), MO 310/08.04.2025 | `65c28805d4832feae60ec627c9842c46a9eb48a4aa3a7b348a495ecf2098b082` |
| OPANAF605/2026 | Form 112 from July 2026, instructions in anexa 6, MO 463/02.06.2026 | `2c7c4a03e9cf14d2b77201d98a9af10d70b22171379d76aab606d0ca971e5e6d` |
| OUG128/2024 | Art. 69 alin. (9) rewritten, from the income of 2025 (art. II alin. (2)) | `e68d54c6d83da84c93b148fe8445a80f3ca6b8789ffa103547f399c5e98604e8` |
| LJR/Cod-fiscal-2025 | The Code as the legislative portal consolidated it in 2025, before Legea 239/2025 (official, informative; its exact validity date on the portal not confirmed) | `66e5cc9a6e83c810a5407c163346bf9db576848cb7038df3c3e7c9a4b9d7722c` |

Also downloaded and read, not registered (no parameter cites them): OPANAF 1783/2021's annexes and its consolidation on the portal, OPANAF 373/2022, OPANAF 2518/2022, ANAF's SAF-T guide (2021), FAQ (2022) and communiqué 37/15.01.2025; OPANAF 1699/2021, 2420/2025 and 15/2026 (forms 010/020/070/700); OG 16/2022; the D112 page and validator J27.0.8 (03.11.2026: newer than the pinned kit, not re-pinned here).

**1. Several sources of independent income in a year.**
- *What the texts say:* the fiscal register is kept per source, in one register (OMFP 3254/2017 art. 3 alin. (3)–(4)); gross income and deductible expenses are recorded per source (art. 4 alin. (1), art. 5 alin. (1)); the D212 has a subsection per source (instructions cap. IV, pct. 3.4); losses are per source (Code art. 118 alin. (4)); CAS and CASS cumulate the sources (art. 148 alin. (3), art. 170 alin. (1)). **No text sets a key for an expense serving several sources.** The profit-tax norms split common costs in proportion to revenue (Title II norms pct. 4 and art. 23 lit. h)); that is an analogy, not a rule for individuals.
- *Built:*
  - core `ro/pit/sources.ts`, `attributeSources`: every receipt, payment and non-cash item goes to the source whose account it is booked on. The person states this in `pfa.fiscalRegister`'s `attribution`, with its document: accounts with their analytics, the longest match winning; fixed assets by their account; adjustments by their own `sourceId`.
  - An expense on a shared account is split by the key the person states (`gross`: by each source's gross income; `fixed`: by stated shares), from the keys the new parameter `ro.pit.sources` admits.
  - With one source, everything is its own, as before.
  - *Blocks:*
    - `PIT_SOURCE_UNATTRIBUTED`: an income or expense with no source, or several sources without an attribution;
    - `PIT_SHARED_KEY`: a key not admitted, shares not adding to 100%, or a gross-income key without gross income;
    - `PIT_LIMIT_SOURCES`: a per-person euro limit of art. 68 alin. (5) claimed in two sources.
  - `PIT_SHARED_EXPENSE` notes that the key is the person's.
  - Losses are carried per source, and an earlier year of several sources uses the same attribution (`PIT_PRIOR_YEAR` when it cannot).
  - The old `PIT_SOURCES_MULTIPLE` block is gone. An IF with several sources is still refused (`PIT_IF_SOURCES`; the closure's `IF_SOURCES_MULTIPLE`), because its distribution and D204 per source are not built.
  - D212 writes one cap11 or cap12 per source in both structures (`activities[]`, `norms[]` beside the single fields): CAS and CASS on the cumulated income, Section 4 summed, each loss offset at 70% of its own source's net income.
- *Expert question:* `ro.pit.sources` review packet (gross income only, or the person's documented key).
- *Tests:*
  - core `test/d212.test.ts`: two activities, an activity beside a norm (weights 0.8), and the loss cap per source;
  - official `scripts/validators/official-d212.test.ts`: a two-source 2024 return accepted by J13.0.1;
  - engine `test/engine/pfa-sources.integration.test.ts`: 2025, software and consulting, a shared phone bill by gross income and by fixed shares, the register and the web-form D212 computed by hand (85,000 lei net, CAS 12,150, CASS 8,500, tax 6,435).

**2. A change of method within the year; starting or stopping.**
- *What the texts say:*
  - The option for the real system binds 2 years and renews tacitly (art. 69^1). Its 1 January start and the 2-year lock are guarded as before (§7.1).
  - A norm becomes the real system during the year only when an activity outside the nomenclator is added. From that date the whole activity is in the real system, and the year's net income is the norm's fraction for the days before plus the books' net income after (norme pct. 8 alin. (13); art. 69 alin. (7)).
  - The norm is reduced for a part year (art. 69 alin. (5); norme pct. 8 alin. (8)–(10)).
- *Built:*
  - `segmentsOf` reads each source's methods over the year. A norm source moved to the real system (`realBasis required`) mid-year gets:
    - its norm prorated over the norm's days, the suspension included;
    - its receipts in those days as the norm's income part (`normRegister`);
    - its books from the change.
  - The result: `PIT_METHOD_CHANGE` is now a note, not a block.
  - `PIT_NORMA_MIXED` now blocks only when a norm's days overlap another source's real-system days.
  - The D212 refuses such a source (`D212_METHOD_CHANGE`): how the two periods of one source are presented in the form is not settled, so it waits for the expert.
- *Tests:* the integration test's tailoring norm until 30 June plus repairs from 1 July. Computed by hand:
  - norm: 24,795 lei (181/365 of 50,000);
  - books: 25,000 + 10,000 lei;
  - CAS 12,150; CASS 5,979;
  - deductible 7,112 and 3,500;
  - tax 2,439 + 2,479.

**3. Income the person declares from outside the books.**
- *Owner's recommended decision, applied:* only the business source, plus income the person declares, marked as declared.
- *What the texts say:*
  - CASS on rent, investments and dividends is due from 6 minimum wages, on 6, 12 or 24 wages by the band reached (art. 170 alin. (2)–(3); OPANAF 2736/2025 instr. pct. 51–52).
  - It lifts the CASS minimum on independent income (art. 174 alin. (7) lit. b)).
  - It never counts for CAS. Intellectual property owes the same CASS (art. 170 alin. (2)) and does count for CAS (art. 148 alin. (1), (3)), unless the person has salaries or, for the CASS, a pension (art. 150 alin. (2), art. 154 alin. (1) lit. h^1)), whatever their amount.
- *Built:*
  - Input `declaredIncome[]` (kind rent, investment, dividends or intellectual property; amount; CASS withheld; whether the tax is final at source; evidence).
  - Input `otherStatus {salaries, pension}`: whether the person had salaries or a pension in the year. `cass.exception` `salary` or `pension` and `cas.status` `pensioner` settle it from the profile; `none` leaves a salary below 6 minimum wages open, and a pension too when a pension fact applied earlier in the year. With intellectual property and an open fact, or an answer against the profile, the register is not final (`PIT_IP_STATUS`); an exclusion applied is noted (`PIT_IP_EXCLUDED`).
  - A family enterprise refuses `declaredIncome`, `otherIncome` and `casIncome` (`PIT_IF_PERSONAL_INCOME`): they are a member's.
  - The new parameter `ro.cass.other` (bands 6/12/24) and core `cassOtherDue`.
  - The register returns `declared` (`declared: true`) and `contributions.cassOther`, and derives the art. 174 alin. (7) lit. b) exception (`CASS_EXCEPTION_DECLARED`).
  - The web form's D212 writes Section 3.2.2 as its code does:
    - rent on row 1.3, investments and dividends on 1.4;
    - the band, the base, the CASS, what was withheld and both differences;
    - Section 7 adds them.
- *Refused:*
  - declared income whose tax is not final at source (`D212_DECLARED_TAX`): its own subsection, for example rent from an individual (1015), is not written;
  - Section 3.2.2 in the 2024 structure (`D212_DECLARED`);
  - other independent income outside the books (`otherIncome`, `D212_OTHER_INCOME`), as before;
  - intellectual property (`D212_INTELLECTUAL_PROPERTY`): its subsection is not written.
- *Tests:* the integration test's 30,000 lei of dividends give band 1, base 24,300 and CASS 2,430, and appear in the XML and in the summary, marked declared. Rent with `taxSettled: false` is refused.

**4. The 2025 rules for income norms: sourced.**
- Art. 69 alin. (3) for 2025 is the wording before Legea 239/2025. The portal's 2025 consolidation reads "salariul de bază minim brut pe țară garantat în plată, în vigoare la momentul stabilirii acesteia, înmulțit cu 12". Legea 239/2025 art. XIII alin. (2) lit. b) applies the new wording from the income of 2026.
- Alin. (9) is OUG 128/2024 art. I pct. 1 (25,000 euro at BNR's annual average of the year of the income), applicable from the income of 2025 (art. II alin. (2)).
- `ro.pit.norma` 2025 is `{ floorWages: 12, floorWage: 'when_set', realAboveEur: 25000 }`; 2026 has `floorWage: 'january_1'`.
- For 2025 the norm needs the DGRFP decision's date (`setOn`, else `PIT_NORM_SET_DATE`). The floor is 12 × `ro.payroll.minimum_wage` on that date. A date the register has no wage for (before 2025: HG nr. 598/2024, which HG nr. 1.506/2024 art. 2 repealed, is not in the sources) blocks with `PIT_NORM_WAGE` until the person states that day's wage with its act (`pit.norm`, `minimumWage`); a wage the register holds is never taken from the answer. A decision dated after the income year is refused (`PIT_NORM_SET_DATE`): the DGRFP publishes a year's norms in the last quarter of the year before (art. 69 alin. (2) lit. b)); one dated within the year is accepted as published late.
- *Tests:* the 2025 norm D212 runs now on the engine's own register, no longer on a test fixture. Without the date it gives `PIT_NORM_SET_DATE`; with a November 2024 date, `RULE_GAP`; with January 2025, 44,000 lei.

**5. An IF on a norm: the refusal stays.**
- *What the texts say:*
  - the norm is "stabilită pentru fiecare membru asociat" (art. 69 alin. (3));
  - each member's norm is at least 12 wages and each applies the coefficients to "normei de venit proprii" (norme pct. 8 alin. (5));
  - nothing is distributed and no D204 is filed (art. 125 alin. (1) lit. c)).
- Whether a member owes the whole published norm or a share of it is not said. The per-member floor would be redundant if each owed the whole norm.
- `D212_IF_NORMA` stays. `D204_NORMA` is correct as it is: no D204 is due.
- *Expert question:* `ro.pit.norma` review packet, with cases computed under both readings.

**6. D212 for 2026 income: `FORMAT_GAP`.**
- On 4 November 2026, ANAF's D212 page is unchanged: SHA-256 `4b9849d2…`, the same as on 30 October, and the newest package is still `D212Validator_01082025.zip`.
- The web form is still V-1.8.10 / 15.05.2026.
- `d212Format(2026)` is null and the format registry's D212 layouts end at the income of 2025, so `declarations.prepare` reports `FORMAT_GAP`, naming 2025 as the last year verified. Everything else is ready:
  - the 2026 register, CAS and CASS run on the 2026 values;
  - the CASS cap is 72 wages: the integration test's 400,000 lei give a base of 291,600 and CASS of 29,160.

**7. D406 for PFA, II, IF: not applicable, removed from the closure.**
- Anexa 5 pct. 4 of OPANAF 1783/2021 lists PFA, II and IF first among the taxpayers that do not file D406. This holds in the original text and in OPANAF 373/2022, 2518/2022 and 407/2025 (current: lit. a)–c)).
- Lit. q) adds individuals with liberal professions from 8 April 2025.
- ANAF's guide (p. 7) and communiqué 37/15.01.2025 say the same.
- `obligation.d406` now cites `OPANAF407/2025:anexa5.pct.4` and lists nothing for a known PFA, II or IF. `D406_INDIVIDUAL` is gone.

**8. The double-entry option: recorded, UNSUPPORTED.**
- The texts do not settle it: OUG 44/2008 art. 15 ("vor ține contabilitatea în partidă simplă") against OMFP 170/2015 art. 3's "cu excepția cazurilor în care … alte acte normative prevăd expres" (§1.16).
- `profile.record` now records `books.system = double` for a PFA, II or IF, with its document.
- The closure derives `books@` as UNSUPPORTED `PFA_DOUBLE_ENTRY`, with that reason and no annual statements (OMFP 170 art. 5).
- `pfa.fiscalRegister` (so the registers and D212) refuses with `PFA_DOUBLE_ENTRY`.

**T3: the quarterly D112** (art. 80 alin. (2), art. 147 alin. (4)–(11); OPANAF 605/2026 anexa 6 cap. I):
- *Filing:* a quarterly filer files one D112 per month (art. 147 alin. (5)), each with its own `luna_r`. The XML does not change.
- *Deadlines:* core `ro/payroll/quarterly.ts` `d112Filing` gives each month's deadline:
  - after the quarter by default;
  - sick leave or a contract ended brings that month, and the quarter's months before it, to the 25th after it.
  - The text says so for the end of insurance in the second month. The engine applies it to sick leave too, the earlier reading (`ro.deadline.D112.quarterly` review packet).
  - The closure and the calendar use it. The closure reads the events over whole quarters.
- *Payment:* the payroll posting dates the tax and contributions owed (4315, 4316, 444, 436) by the year's own `payroll.period`: the 25th after the month or the quarter, never moved by alin. (11). The period unknown means no due date.
- *The monthly option:* "Lunară prin opțiune" on forms 010, 020, 070 or 700 of OPANAF 1699/2021, by 31 January (art. 147 alin. (8)). It is the year's determination as confirmed.
- *The D112 summary* states the filing (`filing`: period, deadline, the period it counts from, the basis, the event).
- *Tests:*
  - core `test/payroll-quarterly.test.ts`;
  - engine `test/engine/payroll-quarterly.integration.test.ts`: a micro employer's third quarter, all due 26 October 2026; sick leave in August moves July and August to 25 September, and payment stays 26 October; the monthly option; every month, the sick one included, passes DUKIntegrator.

**Agent-ready:** core `ro/pit/agent.ts` and `ro/payroll/agent.ts` (document types, questions, detectors on the existing worklist kinds `obligation.due`, `close.finding`, `rule.gap`, `determination.missing`, no templates), exercised by the two integration tests.

**Expert questions added** (review packets, with cases the engine computes): `ro.deadline.D112.quarterly`, `ro.pit.sources`, `ro.pit.norma`.

### 7.10 What decides an expense, and the holder's money

**Vehicles.** A cost is a vehicle's when its invoice names one (`vehicle`), or a person says so (`pit.vehicle`). The answer about the vehicle's use (`vehicle.use`, asked of a business outside VAT too) decides the income tax as it decides VAT: half is not deductible unless the vehicle is used only for the business or falls under an exception (art. 68 alin. (7) lit. k), norme pct. 7 alin. (7)). Without the answer the register blocks (`PIT_VEHICLE_USE`), as it does for a cost that looks like a vehicle's and names none (`PIT_VEHICLE_UNNAMED`): its words, a filling station's name, parking. The costs that are surely a vehicle's (`commonVehicleCost`: fuel on 6022, and what explicit words or a filling station's name say) are one question of the company, and the vehicle answered covers them from the day it states until another answer replaces it. The rest are asked about alone: a cost whose texts name another registration; one that only may be a vehicle's (a bare «mașină», which is a sewing machine too, or what merely looks like a registration, outside 6022); a payment on 635 or to the Treasury whose own words say anything beside the vehicle's tax, a registration, a year or a number; and one that is not fuel when the answer is that there is no vehicle. No answer about a vehicle settles whether the purchase is a fixed asset (`PIT_ASSET_EXPENSE`) or whose tax was paid (`PIT_OWNER_PAYMENT`). An entry's own answer comes first.

**One car a person (art. 68 alin. (5) lit. j)).** While two or more vehicles of a year may be cars the holder or a member uses, each one nobody described is asked about (`pit.car`, `PIT_VEHICLE_PERSON`), in an IF with a member for each car too, since one member may use both: whether it is a passenger car, who uses it (the holder or a member, or an employee), from when and until when. An answer describes the days it covers, and a cost on any other day is asked about again. Two costs need no second answer: one paid late counts on its invoice's day, and one at most 31 days before the first use (a choice of the engine, not of the law) is a new car's, insured before it is used. When the invoice itself comes after the use ended, the answer names its day (`costsUntil`), at most the end of the year the use ended in, or 15 January for a use that ended in December, by when its invoice had to be issued (art. 319 alin. (16)). Invoices paid together keep each its own day. Only passenger cars used on the same day by fewer people than cars block (`PIT_VEHICLES_PER_PERSON`); a van or an employee's car falls under the 50% alone. The last answer given holds for the days it covers.

**Depreciation** follows art. 28 (art. 68 alin. (4) lit. d), norme pct. 7 alin. (5) lit. n)), through each asset's fiscal basis (`assets.recordFiscal`).

- The limit of 1,500 lei a month of an M1 car (art. 28 alin. (14)) is applied to a PFA: art. 68 alin. (4) lit. d) asks for the depreciation rules of Title II, and norme pct. 7 alin. (5) lit. n) and alin. (7) send a vehicle's depreciation, outside the 50%, to art. 28. The texts say "după caz", so the register names the amount withheld with the articles (`PIT_CAR_LIMIT`), and the expert confirms (question 22). A means of transport (2133) without a basis blocks (`PIT_ASSET_FISCAL`), since whether it is M1 is a fact nobody stated. Any other asset without one depreciates in a straight line over its card's fiscal life.
- An asset account above its cards blocks (`PIT_ASSETS_UNCARDED`). A purchase on 602x, 603 or 604 at or above the value of art. 28 alin. (2) lit. b) is asked about (`pit.asset`), unless the document's lines give a lower price for each unit; one that is an asset has to be rebooked (`PIT_ASSET_EXPENSED`). The value is unknown for some dates (before 2026 art. 28 alin. (2) lit. b) leaves it to a government decision that is not among the sources) and is never assumed: a year's purchases on them are one question, answered up to a day, and each is asked about only when the person says one of them is an asset. The answer holds for the purchases its question showed (`shown`, their posting numbers): one booked later is asked about, whatever its date.
- Personal property used in the business deducts no depreciation (art. 68 alin. (7) lit. k1)). Only a person's answer (`pit.origin`) says an asset is such, and the register then names it (`PIT_ASSET_PERSONAL`). An asset the books do not show as bought blocks until it is answered (`PIT_ASSET_ORIGIN`): one of the opening balance, or one booked against 4551 or capital without a supplier's document, which the holder may have bought for the business with their own money. While such an entry matches no card by its value (two laptops in one entry), every card of the account without a document is asked about.
- Land (2111) and goodwill (2071) need no card and never depreciate (art. 28 alin. (4) lit. a) and c)); land improvements (2112) do (alin. (3) lit. f)). What such an asset cost counts at its sale (art. 68 alin. (4) lit. k)), given as the adjustment `undepreciated_sold` the register asks for (`PIT_LAND_SOLD`).
- An advance for an asset (4093, 4094) is part of its acquisition, not an expense (art. 68 alin. (7) lit. h)).
- In a year split between a norm and the real system, the months on the norm deduct nothing (norme pct. 8 alin. (12)–(13)).

**The holder's own CAS, CASS and income tax** are `excluded.owner_taxes`, whatever account they were booked on: the contributions are deducted once, by the D212 (art. 118 alin. (2) lit. b)), the income tax never (art. 68 alin. (7) lit. c)). A payment on an expense account that may be one (its account, its text, or a Treasury IBAN) is asked about (`pit.payment`, `PIT_OWNER_PAYMENT`), and so is every payment on 635 nothing else explains. The answer holds for the accounts it was asked about, not for a bank fee in the same movement.

**The holder's account (4551).** `bank.settle` and `cash.record` open it both ways: what the holder puts in, what they take out, and with `purpose` what was paid for them. None is income or an expense (art. 68 alin. (3) lit. a)). What the holder pays from their own money (`ledger.general`, D 401 / C 4551 for an invoice, D 604 / C 4551 for a receipt) is an expense paid that day in the fiscal register, asked about like any other; what they collect for the business (D 4551 / C 70x) is income. The Registrul-jurnal has no row, since no account of the business moved.

**Earlier years and returns.** The loss of a year with a blocking issue is not carried (`PIT_PRIOR_YEAR`), unless its D212 was filed here, which then gives it (`PIT_PRIOR_YEAR_FILED`), or it is given as declared (`openingLosses`, `pit.losses`): then that year and those before it are not computed again. An answer that reaches the year of a prepared D212 or D204 makes it stale; one about a later year does not. The filing of an earlier year enters the return that carries its loss, each member's own for an IF: recorded or corrected after that return was prepared, it makes it stale, and the finding names the year. A correction that changes nothing the return read (the net income or loss, the losses carried, the adjustments, the attribution, the euro rate) leaves it as it is, and so does any filing when the loss was given (`openingLosses`). A year whose D212 was filed is computed again with the adjustments, the attribution and the euro rate that return was prepared with, and the next year goes on from the losses that return carries, by year of loss, for an IF each member's own: how it was given them (`openingLosses`, `pit.losses`) no longer matters, and neither does what the years before it lack. The return filed is the last one sent through the engine or, when a person recorded the filing (`obligation.filed`), the version that stood then. A number and a date recorded before are the version they were recorded for then, so a wrong record corrected back goes back to its version. Recorded again for the same filing date with another number, or with a known number and another date, after a newer version was prepared, it may be a corrected record or a corrected return: the person says which version was filed (`PIT_FILED_VERSION`, a `choice` about the obligation, asked again for each number unless the newest version was already chosen; on the worklist, for each member of an IF too), and until then the earlier one holds and the register of the years after is not final. When the books still give another net income or loss, they changed: the register names both sums (`PIT_FILED_DIFFERS`), and the next year blocks where the losses carried differ, naming both carries (`details.carried`), until the person gives the one that holds (`openingLosses`, or `pit.losses`: the one filed, or first a rectifying return, §7.11). When only the adjustments are missing from the register of the filed year, it says so (`PIT_FILED_ADJUSTED`).

**The tax account.** `tax.pay` refuses a PFA, II or IF (`TAX_ACCOUNT_INDIVIDUAL`), so the worklist offers `bank.settle` alone for a payment to the Treasury.

**Not covered:** fiscal receipts in single-entry books, the distribution of the 55.04 tax account (OPANAF 2937/2018), advance invoices of a business outside VAT, the other assets art. 28 alin. (4) leaves out of depreciation (works of art, lit. b), and the rest), and the value an M1 car leaves at disposal beyond the adjustment `PIT_ASSET_DISPOSED` asks for.

**Tests:** core `test/pit.test.ts`, `test/pit-doubts.test.ts`; engine `test/engine/pfa-year.integration.test.ts` (a PFA's year, a PFA on a norm, an II, and probes on small books) and `test/engine/pfa-facts.integration.test.ts` (the facts of this section, each before and after its answer).

### 7.11 What a person states about a year

The register needs facts no document in the books gives. Each is the answer to a question (core `ro/pit/stated.ts`), kept with who gave it, when and on what document, and replaced by a later answer without being erased. No table was added: the questions already keep versioned answers. The fiscal register, the D212 of the holder and of each member, the D204, the worklist and the review of the year's end read the answers in force; an input passed with a call comes first, source by source for norms, gross income and losses.

| Fact | Kind | About |
| --- | --- | --- |
| BNR's average euro rate | `pit.eurRate` | the year; read for the next one too |
| The norm, its coefficients and their criteria, the day of the decision | `pit.norm` | the year and the source |
| The gross income of a year the books do not hold | `pit.gross` | the year and the source |
| The losses still to recover at the end of a year | `pit.losses` | the year and the source; in an IF, the member too |
| Items outside receipts and payments (art. 68) | `pit.adjustments` | the year |
| Which source each account is for, and the key of shared expenses | `pit.attribution` | the year |
| The holder's other income, and whether they had salaries or a pension | `pit.income` | the year; not in an IF |
| The income chosen for CAS and the option for CASS | `pit.choices` | the year; not in an IF |
| A member's situation and options for CAS and CASS | `pit.member` | the year and the member |

- **Asked where needed.** An issue a fact settles carries its question (`details.question`): `PIT_NORM_MISSING`, `PIT_NORM_SET_DATE`, `PIT_NORM_WAGE`, `PIT_NORM_FLOOR`, `PIT_NORMA_PREVIOUS_GROSS`, `PIT_EUR_RATE`, `PIT_SOURCE_UNATTRIBUTED`, `PIT_IP_STATUS`, `PIT_PRIOR_YEAR`, `PIT_FILED_DIFFERS`. The worklist asks for the missing ones of this year (a warning) and the one before (blocking), and for each member's situation (`PIT_MEMBER_STATUS`) once the year ended and while their return is not filed. `yearend.review` lists them as warnings (`pit.facts`): the D212 waits for them, the close of the books does not. A year before the books is not asked about, except for what the next one reads. What the stated facts or the filed returns leave blocked is on the worklist too, for each member of an IF: `PIT_NORM_SET_DATE`, `PIT_NORM_WAGE`, `PIT_NORM_FLOOR`, `PIT_NORMA_REAL_REQUIRED`, `PIT_IP_STATUS`, `PIT_LOSS_CONTRADICTED`, `PIT_FILED_DIFFERS`, and `PIT_PRIOR_YEAR` when the earlier year has no item of its own. Nothing in the books shows that adjustments, other income or choices are missing, so they are not on the worklist: before a D212 is authorized, a notice (`D212_UNSTATED`, which stops nothing) names those nobody stated, with their questions. An empty answer says there are none and ends it.
- **Losses.** The latest answer before a year holds for it, and the years up to it are not computed from the books. A loss carried from a D212 filed here is not asked for. A stated one that differs is refused, and one stated before the filing blocks the register (`PIT_LOSS_CONTRADICTED`): it is corrected by a rectifying return, prepared with the right losses and recorded as filed. So is one stated for an earlier year when it would change what the next return filed here carries: the refusal names both. No rule is read for it, so an answer never waits for one: the return's summary keeps its net income and the rules its losses were offset under (`register.terms`). Where a year not filed lies between, only the books could tell: the answer is taken, and the register after that return, which goes on from what it carries, blocks if the two differ (`PIT_FILED_DIFFERS`). A return keeps the losses it carries by year in its summary; one prepared before it did is compared by the loss of its own year. Losses no later year recovers are said in a note: those whose years ran out (`PIT_LOSS_EXPIRED`), and those left when their source closed (`PIT_LOSS_SOURCE_CLOSED`, art. 118 alin. (4)–(5)).
- **Stale returns.** A prepared D212 or D204 keeps in its summary which facts it looked for, found or not (`register.read`, `read`), and only a change of one of those makes it stale: the euro rate of an earlier year counts only when that year is computed for its loss and a limit in euro applies. An answer that there is none changes nothing; a member's fact reaches only that member's D212. A return prepared before any fact was stated stays as it is.
- **Whose filing.** In an IF `obligation.filed` names the member (`D212/<year>/<partyId>`), and the calendar shows the D212 filed once every member's is. A filing recorded without a name counts for a member only when no other member's return had been prepared by then, and for all of them when none had. A question left open without a name takes no answer: the worklist offers to withdraw it, and the D212's own item asks for each member's filing.
- **Personal data.** `pit.income`, `pit.choices`, `pit.member` and a member's `pit.losses` are personal: a viewer, or an agent whose grant covers no personal data, reads that they were answered, not what (`pfa.facts`, `questions.list`, the answer's file). Contributions and tax would give such an amount away to the leu, so once `pit.income` holds income or `pit.choices` an income chosen for CAS, `pfa.fiscalRegister` withholds them too (`redacted`): the base, the due and the deductible part of CAS and CASS, all of the CASS on other income, the taxable income and the tax. It is then computed from the books alone and says so (`PIT_PERSONAL_WITHHELD`), so no note, blocking issue or `final` tells of the fact, whatever the call gives. The D212's summary in `declarations.list` withholds the same, a member's always (their situation enters it), with their carried losses, and a return that cannot be prepared for such a reason says only that (`PERSONAL_DATA`). On the worklist and in the year's review, what one member's losses wait on has no amount, no partner and no code for these callers (subject `memberPart`). CNPs typed in a name or a description are masked. An agent reads the members' names only when its grant holds `if.members.list` or `pfa.holder`.
- **Still options of `declarations.prepare`:** the association contract, the holder's address and account when `pit.holder` does not give them, and the preparer's other D212 fields.
