# Project and fiscal governance

## Roles and public process

Separate the Romanian Accounting Conformance specification from the xFactura implementation. Public RFCs cover changes to profile semantics, Accounting IR, fiscal treatment, autonomy, security boundaries, compatibility and licensing. An RFC states the problem, alternatives, affected profiles/packages, source evidence, migration/compatibility effects, proof obligations and decision owners.

Maintain named roles for specification stewardship, code maintenance, fiscal interpretation, independent accounting review, release operation and security response. A person may hold several roles, but the person implementing a fiscal change cannot also supply its only independent expected-result approval. An LLM is not an independent qualified fiscal reviewer.

Recruit accounting reviewers before claiming fiscal conformance. Missing reviewers keep a profile in draft/shadow use; they do not prevent publishing prototype code or technical results. Publish reviewer responsibilities and decisions without requiring confidential company evidence to be public.

Contribution rights and DCO policy live in [OPEN_SOURCE.md](OPEN_SOURCE.md); security intake lives in [SECURITY.md](SECURITY.md).

## Fiscal package release protocol

1. Capture an official source change as an issue with source bytes/hash, publication/effective dates, applicability, and affected profiles.
2. A fiscal reviewer interprets the change and resolves source conflicts, including which periods and existing positions it affects.
3. An independent accounting reviewer establishes fixed expected results and boundary/interaction cases before implementation is accepted.
4. An engineer changes the rules/mappings, with code review and explicit compatibility notes.
5. Run affected profiles, the existing corpus, property/mutation checks and exact period-specific official validators.
6. Shadow-replay eligible frozen company snapshots where operational access exists; before onboarding, replay the reviewed pilot/reference set. Retain old signed results and never mutate production books.
7. Review a per-profile/per-company impact report covering changes, unchanged cases, new exceptions and potential corrective filings.
8. Approve the release manifest with distinct fiscal and engineering sign-offs, then sign the immutable package/checksums.
9. Publish source, profile/case/validator versions, impact guidance and the compatible software range. Roll out through a pilot/canary before broader activation.

No autonomous fiscal-rule publication. A critical hotfix may narrow/withdraw a claim or stop an affected operation immediately, but it cannot silently waive independent fiscal review for new consequential treatment.

## Rule review in two tiers

Every parameter version starts `extracted`: its clauses say where the value comes from, but no qualified person has confirmed it. Two kinds of reviewer raise it. Neither can be an LLM, nor the engineer who wrote the rule or its review spec.

| Tier | Reviewer | Statuses it permits | Unlocks |
|---|---|---|---|
| `interpreted` | A partner accountant | `interpreted`, `cases_approved` | Shadow use |
| `signed` | The expert contabil (CECCAR member), with a qualified electronic signature | `signed` (and the lower ones) | Posting and filing |

### Review specs

A person writes a review spec for each parameter, from the cited clauses (`xfactura-core/src/ro/reviews/specs/`). A spec holds:
- the engine's reading in one sentence, and the alternative reading;
- three to five worked cases, which run the engine's own treatments under both readings;
- the question, and the expert's estimated minutes;
- the gaps the readings could not source.

Where a clause's text is not in `.sources/`, the spec says so instead of reading it from memory. The packet generator never writes readings, cases or questions; a key without a spec gets no packet.

### Generating a packet

`bun scripts/review/packet.ts --keys a,b` builds one packet over the keys. `--act <sourceId>` builds the act's mechanical rows instead, about 20 to a packet; each interpretation gets its own packet. A packet holds:
- **identity:** an id derived from its content, and every version of each key with its value, scope, dates and clauses (not its status);
- **sources:** each clause with its locator, its summary, the registered snapshot SHA-256 and the excerpt anchors (`reviews/anchors.ts`);
- **readings and cases:** the two readings, and each case's facts and outcomes under both;
- **the question:** A the engine's reading, B the alternative, C free text;
- **scope:** the profiles and returns affected (`reviews/catalogue.ts`).

The output goes to `.reviews/packets/` (not committed):
- `<id>.pdf`, in Romanian with Noto Sans embedded. It has a form field per answer, the reviewer's name, CECCAR number and role, and an empty signature field. `packet.json` and `context.json` are attached.
- `<id>.md`, the same content for reading.

The **packet hash** is the SHA-256 of `packet.json`, the packet's canonical JSON. The packet holds nothing that depends on the day or on local files, so regenerating the PDF does not change the hash.

`context.json` is not hashed. It holds:
- the generation date and the next deadline of each parameter;
- each excerpt with its SHA-256, cut from the local `.sources/` copy: of a source with several copies, the newest whose anchors resolve (the latest `retrievedOn`, as a renewal reads it), with the copy's SHA-256. PDFs are read with poppler's `pdftotext`. When the copy is missing or has drifted, it holds "excerpt unavailable" with the reason instead.

The hash still pins each excerpt through the registered snapshot hash and the anchors it is cut by.

### Answering, signing and importing

The reviewer:
1. ticks A, B or C for each question, writing the text for C;
2. fills in their name, CECCAR number and role;
3. for the expert: signs the PDF in its signature field with a qualified electronic signature, in Adobe Reader or the signature provider's tool, and changes nothing after signing.

The owner keeps the signed PDF outside the repository (for example in `.private/reviews/`), because it carries the signer's certificate.

`bun scripts/review/import.ts <answered.pdf> --tier signed|interpreted [--publish-identity]`:
- extracts `packet.json` as `declarations.importSigned` extracts a declaration's XML (`pdfAttachments`). It refuses a packet that is not the canonical JSON of a valid packet, or that does not match its id.
- checks `context.json`, which sits outside the packet hash (`checkedContext`). It refuses a context that names another packet, shows a clause twice or a clause the packet does not cite, gives a shown excerpt whose text does not hash to the SHA-256 it states, or cuts it from a copy the packet does not list.
- **For `signed`:** requires a signature dictionary (`pdfHasSignature`) whose byte range ends at the end of the file, so nothing was appended after signing. The tooling does not verify the qualified certificate; the record says `present_not_verified`.
- reads the answers from the form. It refuses an unanswered question, or a C without its text.
- writes a `ReviewRecord` to `xfactura-core/src/ro/reviews/records/`, with:
  - the packet and its hash;
  - the tier and the reviewer's role;
  - the date (the signature's `/M`);
  - the decisions;
  - the file's SHA-256 and signature state;
  - the hashes of the excerpts the file showed, each with the copy it was cut from (`snapshotSha256`).

A reviewer's name and CECCAR number are public in the CECCAR register. Publishing them in this repository still needs the reviewer's consent, so only `--publish-identity` writes them. Without it, the record holds the role and the file's hash, and the kept file names the signer.

Importing changes no status. A person sets the version's status in its source file and commits it together with the record.

### What binds a status, and what voids it

`reviewProblems` runs as a core test over the default register (`xfactura-core/test/reviews.test.ts`). It refuses any version with status `interpreted`, `cases_approved` or `signed` unless:
- a record of the right tier answered A for the version's parameter; and
- the packet regenerated for that version hashes like the packet the record holds, or differs from it only where renewals cover the difference (next section). The regenerated packet swaps in the version's item, rebuilt from today's register, spec, clauses, anchors and catalogue.

So any of these changes voids the answer, and the check names what changed:
- the value, scope or interval (from, to) of a reviewed version, its knowledge date, its clauses, or its withdrawal;
- its review horizon (reviewed through), unless renewals extend it;
- a clause's locator, summary, status or anchors;
- a clause's copies, compared by hash (the same bytes under a moved URL are the same copy), unless a renewal found the excerpt unchanged in the newest copy added since the review;
- a source's title, unless its copies changed too and a renewal covers them (a consolidated act's title names its consolidation);
- the readings, the question, a case's facts, or any case's outcome (the cases rerun against the changed register);
- the profiles or returns in scope.

In a batch, the other answers stand. A B or C answer binds nothing: the engineer changes the rule or the spec, and the parameter gets a new packet.

### Renewing a review

A review judges the whole packet item: every version's value, scope, interval, knowledge date, clauses and withdrawal, each clause's locator, summary, status and anchors, the readings, the question and the cases with their outcomes. It also judges the excerpt of each clause by its SHA-256, which the record keeps in `excerpts` from the file's checked `context.json`. The yearly rollover moves two things in that item without changing what the reviewer read: a version's review horizon (`reviewedThrough`), and the copies of an act when a newer one is pinned, with the title of a source whose copies changed (a consolidated act's title names its consolidation). A renewal record carries a review across those, with no new packet, as long as every excerpt still hashes as the reviewer saw it.

A renewal has two parts, as a review has its packet and its record. The body (`xfactura.review-renewal-body@1`) is what the reviewer signs, attached to the file as `renewal.json` in canonical JSON:
- the horizons: for each version, the horizon as the reviewer found it (`from`) and as they extended it (`to`, a later day). A renewal that only follows a new copy extends none;
- the excerpts rechecked: for each clause once, the SHA-256 of the copy it was cut from and of the excerpt, cut by today's anchors.

The record (`xfactura.review-renewal@1`) is a JSON file in `xfactura-core/src/ro/reviews/renewals/`, one per rollover pass. It holds the body and its SHA-256 (`bodySha256`), and:
- the tier, the reviewer and the date, under a review record's rules: the expert's renewal needs a signature that covers the whole file, and the reviewer's identity is published only with their consent;
- the file's SHA-256 and signature state.

A body that does not hash to its `bodySha256` is refused, and the check says so. A renewal extends no horizon past 31 December of the year after its date.

The check accepts an item that differs from the reviewed one only in horizons, copies and the titles of sources whose copies changed, when renewals cover each difference. A renewal counts when its tier is at least the status's and it is not older than the review. It covers:
- **a horizon:** a chain of renewals leads from the horizon the reviewer saw to exactly the one the register states, each step starting where the last ended and dated no earlier than the step before. Every renewal in the chain found every excerpt of the item with the hash the review recorded, each in a copy registered today. The copies a step read were retrieved on or after the day of the step before (the review, for the first step), so next year's renewal cannot read again the copy this year's read: the act is fetched again first. A copy counts at its last retrieval on or before the step's own date, from its retrieval history (below), so fetching the same bytes next year leaves this year's reading on its day; a step whose copy had no retrieval by its date is refused, and the check names the clause, the copy and its first retrieval;
- **a new copy:** a renewal found the clause's excerpt with the reviewed hash in the newest copy added since the review (the latest `retrievedOn`, and among copies retrieved the same day the one registered last), and that copy was retrieved by the renewal's date and not before the review, as for a horizon step. An older copy, still registered beside it, proves nothing about the text a later copy brought.

Each step is checked against the copies registered today, so a newer copy is added beside the ones earlier renewals read, not swapped for them: a renewal whose copy is no longer registered breaks the chain it belongs to.

A copy's `retrievedOn` is the last day its bytes were retrieved, and `retrievals`, once there are two, lists every such day, oldest first (`retrievedBy` reads it; a core test checks each list is in order, unrepeated and ends on `retrievedOn`). `bun run sources:fetch` writes them: a fetch whose bytes are a registered copy of the source, under its URL or another, sets the day (the calendar day in Bucharest) in that copy's entry in `xfactura-core/src/ro/sources/`, editing only those two fields. A day already there changes nothing, and a day before the copy's last recorded one is not recorded: the history only grows forward, so a late entry cannot move the day a renewal read. Bytes nobody registered are kept beside the copies, and the line that reports them gives the `retrievedOn` to register them with. `--dry-run` writes nothing. A copy downloaded by hand into `.sources/inbox/` (a site that refuses automated access) has no fetch to date it: once it is registered, `bun scripts/sources/register.ts <source> <sha256> [--day YYYY-MM-DD]` records the day of the download (by default today in Bucharest) under the same rules, and exits 1 when no entry holds the copy or the day is before its last one. No copy has a history yet, so the register and packet hashes are as before.

Only an open-ended version's horizon is renewed: a version with a fixed end changes through a new version, and one with no horizon has none to extend. One changed word in an excerpt changes its hash, and the review is void; the check names the clause and the first 12 characters of both hashes. A review whose file showed no excerpt of a clause (the local copy was missing, or the clause is pending) has no hash to compare, so no renewal extends it. Nothing else is renewed: a changed value, scope, interval, clause list, anchors, reading, question or case outcome voids the review, renewed or not, and so does a title changed with no new copy. A shorter horizon is a change no renewal makes.

A renewal raises no status, and a status still needs its review record. A renewal below the status's tier renews nothing: a partner accountant's renewal keeps `interpreted`, not `signed`.

`bun scripts/rules/renewal.ts --keys a,b --through YYYY-MM-DD` prints the body to sign:
- the horizons to extend: each open-ended version of the keys, from today's `reviewedThrough` to the date given;
- the excerpt hash rechecked for every clause of each key's packet item, cut from the registered copies in `.sources/`: from the newest copy added since the key's latest review where the clause's copies changed, otherwise from the most recently retrieved copy that can be read;
- on stderr, each hash compared with the latest review record of its key: `unchanged`, `changed`, `not shown in the review` or `no review record`.

It exits 1 when an excerpt cannot be cut, when the copy it read was retrieved before the key's latest review or horizon renewal (fetch the act again first), or when a copy nobody registered lies beside the source's copies (drift to review first), naming the file: in the source's folder, or in `.sources/inbox/` under a name that belongs to the source. The inbox matches registered copies by hash, whatever their name, so an unregistered file belongs to a source by its name as files land there: the last segment of one of the source's URLs, as written or decoded, alone or followed by a dot (an extension, or the hash suffix the fetch adds), or the source's folder name in `.sources/` followed by a character that is not a letter or digit, where the longest folder name of the register wins (`L227_2015-consolidare-….html` is `L227/2015`'s, `L227_2015_LJR_171282-….html` is not). An unregistered inbox file whose name belongs to no source blocks no draft; `--check` lists it. Names starting with a dot (`.DS_Store`) are skipped, in the source folders and in the inbox. The person who commits the renewal sets each `reviewedThrough` to the renewed horizon in the same commit.

With `--pdf` (`--out DIR`, by default `.reviews/renewals/`, not committed; `--date` for the day it is generated) it also writes what the reviewer signs, when every excerpt is cut from a copy that renews and is unchanged; otherwise it writes nothing and exits 1. `scripts/review/render-renewal.ts` renders it with the packet renderer's layout, reviewer fields and signature field:
- `renewal-<first 12 characters of the body hash>.pdf`, in Romanian with Noto Sans embedded. `renewal.json` is attached, and the body hash is printed on the first page and above the signature, so the signature attests the body. For each key it shows the review renewed, each version's horizon as found and as extended, and each clause with the copy its excerpt was read in (source, retrieval day, SHA-256), the excerpt hash the review recorded and the one found. The same draft and day give the same bytes.
- `renewal-<…>.md`, the same content for reading, and `renewal-<…>.renewal.json`, the body.

`bun scripts/rules/renewal.ts --import <signed.pdf> --tier signed|interpreted [--publish-identity]` reads the signed file as the review importer does (`pdfAttachments`, `pdfHasSignature`, `signatureCoverage`, `signingDate`). It refuses a `renewal.json` that is not the canonical JSON of a valid body, an expert's file without a signature that covers it whole, and a date after today, then writes the record with the body's SHA-256. Importing changes no status.

`bun scripts/rules/renewal.ts --check` cuts every committed renewal's excerpts again from the copies they name, and every committed review record's shown excerpts from its packet's copies and anchors (from the copy the record names, when it names one). It also lists, for every source those renewals and records read, a copy nobody registered beside it, in its folder or in the inbox as the draft finds one, and every inbox file no source holds whose name belongs to no source (`belongs to no source: register it or name it after its source`). It exits 1 when a hash differs, a copy is not registered, it lists such a file, or a renewal is dated after today; a copy missing from the machine is reported unavailable, not passed, and `--strict` fails on it too. `scripts/rules/renewal.test.ts` runs both checks over the committed files when `.sources/` is present.

There are no renewal records today.

### The queue

`bun scripts/review/queue.ts` ranks the parameters below `signed` by reach × risk × urgency ÷ minutes:
- **reach:** the catalogue's estimate, 1 to 3, with the profiles it covers;
- **risk:** 3 for a tax amount, 2 for a filing rejection, 1 for presentation;
- **urgency:** 3, 2 or 1 when the next deadline of the annotated returns falls within 31 days, within 92 days, or later (the obligations calendar's deadline parameters);
- **minutes:** from the spec.

It prints the next packets to prepare. It lists the keys whose annotations or spec are missing, and never guesses them.

## Reproducibility and activation

Every package manifest identifies fiscal package ID, rule-set hash, software compatibility, profile/corpus/oracle versions, source snapshots and effective periods, validators, approvals and signature. Generated filings preserve these identifiers internally with their ledger/tax-position snapshot.

Signing proves the released bytes and approval chain, not legal infallibility. A later interpretation creates a new package and explicit impact/correction proposal. Preserve old artifacts, packages, receipts and documentation for reconstruction.

Activation is effective-date aware and observable. A roll-back does not rewrite postings produced under the later version. Test the downgrade/read path; a data migration that cannot be reversed must use a compatible fix-forward plan and backup proof.

## Standard and compatibility governance

Use semantic versioning for public schemas/API contracts and immutable revision IDs for profiles, oracle cases and fiscal packages. A changed expected legal outcome creates a new case/oracle revision; never move the goalposts under an existing report.

Provide adapter compatibility tests and a public process to report ambiguous cases. Any implementation can publish a reproducible conformance report with exact versions and limitations. Conformance wording and trademarks must not imply xFactura affiliation or government approval.

Keep migration and export readers compatible with previous published versions or provide tested converters and notice. A withdrawn profile remains readable in historical artifacts. Publish the reason and replacement path.

## Sources and review register

Maintain one source register containing official documents and amendments, dates/hashes, interpretation owner, case coverage, open ambiguities and retention/validation licensing requirements. Distinguish statutory requirements from project defaults and validator behavior. [REGULATORY_BASELINE.md](REGULATORY_BASELINE.md) owns the dated planning findings; located primary text is not an approved oracle.

Record publication, effective interval, affected fiscal years and knowledge/retrieval date separately. Deadline and register rules must retain changes such as the 2026 fiscal-register replacement and FY2026 D101 deadline. Verify official artifacts for each reporting cycle; do not infer an unpublished next-year package from the previous one. A revised source/package triggers obligation closure and downstream correction/eligibility review.

Review the applicable accounting-software clauses and their amendments alongside release evidence. A normative clause needs a linked control, test and operating/documentation artifact; a checklist alone is not conformance proof. [Financial-accounting document norms](https://legislatie.just.ro/Public/DetaliiDocumentAfis/173683)
