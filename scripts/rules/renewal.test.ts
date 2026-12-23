// A renewal end to end on a synthetic act: the review records the excerpt hashes cut from one
// copy; the act is fetched again, replaced by a copy with a paragraph added elsewhere, or given a
// second copy, and the horizon extended; the renewal keeps the review only when it read every
// excerpt unchanged in a copy fetched since the review (a copy added since, where the copies
// changed). One changed word voids it. The real copies are used only when .sources/ is present;
// without it those tests are skipped, never passed.
import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AFRelationship, PDFDocument, PDFString, StandardFonts } from 'pdf-lib';
import * as prettier from 'prettier';
import { canonical, hashOf } from '../../packages/xfactura-core/src/hash';
import {
  buildItem,
  buildPacket,
  packetHash,
  RECORD_FORMAT,
  RENEWAL_BODY_FORMAT,
  RENEWAL_FORMAT,
  renewalRecordSchema,
  reviewContext,
  reviewProblems,
  reviewRecordSchema,
  type RenewalBody,
  type RenewalRecord,
  type ReviewRecord,
} from '../../packages/xfactura-core/src/ro/reviews';
import {
  clause as registeredClause,
  legalSources,
  retrievedBy,
  type LegalSource,
  type Snapshot,
} from '../../packages/xfactura-core/src/ro/sources';
import type { ParameterRegister } from '../../packages/xfactura-core/src/rules';
import type { LocalDate } from '../../packages/xfactura-core/src/time';
import { appendFakeSignature, fillReviewer } from '../review/fixtures';
import { generatePacket } from '../review/packet';
import { readRecords } from '../review/records';
import { reviewerFields, SIGNATURE_FIELD } from '../review/render';
import { renderRenewalMarkdown, renderRenewalPdf } from '../review/render-renewal';
import { ImportRefused } from '../review/signed';
import { excerptsFor, inboxOwners, sha256, sourcesDirectory } from '../review/snapshots';
import { fetchSources } from '../sources/fetch';
import { registerDirectory } from '../sources/register';
import {
  driftCheck,
  importRenewal,
  readRenewals,
  recordCheck,
  renewable,
  renewalCheck,
  renewalDraft,
  writeRenewal,
  type RenewalDraft,
} from './renewal';

const repository = fileURLToPath(new URL('../../', import.meta.url));
const scratch = mkdtempSync(path.join(tmpdir(), 'xfactura-renewal-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
const none = path.join(scratch, 'none');

const base = reviewContext();
const KEY = 'ro.vat.rate';
const STANDARD = 'ro.vat.rate/S/2025-08-01';
const OTHER = 'ro.vat.rate/O/2024-01-01';
const THROUGH = '2027-12-31' as LocalDate;
const clauses = buildItem(base, KEY).sources.map((source) => source.clause);
const CHANGED = 'ANAF/Cod-fiscal-consolidat:art.291(1)';
const REVIEWED_ON = '2026-11-05';
const TODAY = '2026-12-31' as LocalDate;
const FETCHED = '2026-12-20';

/** One synthetic act holds every clause of the key, each between its own anchors. */
const SOURCE = 'TEST/act';
const actText = (options: { word?: (clause: string) => string; added?: string } = {}) =>
  [
    'A synthetic act for the renewal test.',
    ...clauses.map(
      (id) => `Start of ${id}: the ${options.word?.(id) ?? 'standard'} rate applies. End of ${id}.`,
    ),
    options.added ?? '',
  ].join('\n');
const reworded = actText({ word: (id) => (id === CHANGED ? 'reduced' : 'standard') });

let files = 0;
/** A sources folder holding these texts, each under its own file name (the snapshot helpers
 * cache by path), and their hashes. */
function sourcesWith(...texts: string[]) {
  const root = path.join(scratch, `sources-${files}`);
  const directory = path.join(root, 'TEST_act');
  mkdirSync(directory, { recursive: true });
  return {
    root,
    shas: texts.map((text) => {
      files += 1;
      writeFileSync(path.join(directory, `act-${files}.txt`), text);
      return sha256(text);
    }),
  };
}
const copy = (sha: string, retrievedOn: string | null): Snapshot => ({
  url: 'https://example.test/act.txt',
  sha256: sha,
  retrievedOn,
  mediaType: 'text/plain',
});
const contextOn = (copies: Snapshot[], register: ParameterRegister = base.register) =>
  reviewContext({
    register,
    clause: (id) => {
      const found = registeredClause(id);
      return found && { ...found, source: SOURCE, status: 'located' };
    },
    source: (id) =>
      id === SOURCE
        ? {
            id: SOURCE,
            kind: 'act',
            title: 'A synthetic act',
            issuer: 'Test',
            publication: null,
            urls: [],
            fetch: false,
            snapshots: copies,
          }
        : undefined,
    anchors: Object.fromEntries(
      clauses.map((id) => [id, [{ from: `Start of ${id}:`, to: `End of ${id}.` }]]),
    ),
  });
/** The register after the person renews to `through`: both open-ended horizons extended, the
 * standard rate signed (the record must bind it). */
const registerThrough = (through: LocalDate) =>
  base.register.withVersions(
    base.register.versions.map((version) =>
      version.id === STANDARD
        ? { ...version, status: 'signed' as const, reviewedThrough: through }
        : version.id === OTHER
          ? { ...version, reviewedThrough: through }
          : version,
    ),
  );
const renewedRegister = registerThrough(THROUGH);
const evidence = {
  tier: 'signed' as const,
  reviewer: { role: 'expert contabil', name: null, ceccar: null, identityPublished: false },
  file: {
    sha256: '2'.repeat(64),
    signature: 'present_not_verified' as const,
    coversWholeFile: true,
  },
};
const renewalOf = (body: RenewalBody, date = '2026-12-30'): RenewalRecord =>
  renewalRecordSchema.parse({
    format: RENEWAL_FORMAT,
    bodySha256: hashOf(body),
    ...evidence,
    date,
    body,
  });
const renewalFrom = (draft: RenewalDraft) => renewalOf(draft.body);

// The review: a packet generated on the first copy, its excerpts as the importer records them.
const original = actText();
const reviewedSources = sourcesWith(original);
const [first] = reviewedSources.shas as [string];
const first_ = first;
const reviewedCopy = copy(first, '2026-10-29');
const packet = buildPacket(contextOn([reviewedCopy]), [KEY]);
const mediaType = () => 'text/plain';
const record: ReviewRecord = reviewRecordSchema.parse({
  format: RECORD_FORMAT,
  packetId: packet.id,
  packetSha256: packetHash(packet),
  ...evidence,
  date: REVIEWED_ON,
  decisions: [{ key: KEY, field: 'q1', choice: 'A' }],
  excerpts: excerptsFor(packet.items, mediaType, reviewedSources.root).map((excerpt) => ({
    clause: excerpt.clause,
    shown: excerpt.shown,
    sha256: excerpt.sha256,
    snapshotSha256: excerpt.snapshotSha256,
  })),
  packet,
});
const draftOn = (copies: Snapshot[], root: string, renewals: RenewalRecord[] = []) =>
  renewalDraft([KEY], THROUGH, {
    context: contextOn(copies),
    sources: root,
    records: [record],
    renewals,
  });

describe('renewal draft and binding', () => {
  test('the review showed every excerpt of the synthetic act, and names the copy read', () => {
    expect(record.excerpts.map((excerpt) => excerpt.shown)).toEqual(clauses.map(() => true));
    expect(new Set(record.excerpts.map((excerpt) => excerpt.snapshotSha256))).toEqual(
      new Set([first]),
    );
  });

  test('horizon extended over the act fetched again, unchanged: the review still binds', () => {
    const fetched = [copy(first, FETCHED)];
    const draft = draftOn(fetched, reviewedSources.root);
    expect(draft.unavailable).toEqual([]);
    expect(draft.refused).toEqual([]);
    expect(draft.body.horizons).toEqual([
      { version: OTHER, from: '2026-12-31' as LocalDate, to: THROUGH },
      { version: STANDARD, from: '2027-06-30' as LocalDate, to: THROUGH },
    ]);
    expect(new Set(draft.compared.map((entry) => entry.result))).toEqual(new Set(['unchanged']));
    expect(
      reviewProblems(contextOn(fetched, renewedRegister), [record], [renewalFrom(draft)]),
    ).toEqual([]);
    // Not fetched since the review, the copy shows nothing about the text today.
    const stale = draftOn([reviewedCopy], reviewedSources.root);
    expect(stale.refused.map((entry) => entry.reason)).toContain(
      `the copy read (${first.slice(0, 12)}) was retrieved on 2026-10-29, before the latest review of ${REVIEWED_ON}: fetch and register the act again`,
    );
    const [problem] = reviewProblems(
      contextOn([reviewedCopy], renewedRegister),
      [record],
      [renewalFrom(stale)],
    );
    expect(problem).toContain(`${STANDARD} reviewedThrough "2027-06-30" → "2027-12-31"`);
    expect(problem).toContain(`retrieved on 2026-10-29, before the review of ${REVIEWED_ON}`);
  });

  test('horizon extended over a new copy, unchanged where the clauses are: the review still binds', () => {
    const { root, shas } = sourcesWith(actText({ added: 'A paragraph added elsewhere.' }));
    const copies = [copy(shas[0]!, FETCHED)];
    const draft = draftOn(copies, root);
    expect(draft.unavailable).toEqual([]);
    expect(draft.refused).toEqual([]);
    expect(draft.body.excerpts.map((excerpt) => excerpt.snapshot)).toEqual(
      clauses.map(() => shas[0]!),
    );
    const after = contextOn(copies, renewedRegister);
    expect(reviewProblems(after, [record], [renewalFrom(draft)])).toEqual([]);
    // Without the renewal, both the horizon and the copy void it.
    const [problem] = reviewProblems(after, [record]);
    expect(problem).toContain(`${STANDARD} reviewedThrough "2027-06-30" → "2027-12-31"`);
    expect(problem).toContain(`clause ${CHANGED} snapshots changed`);
    // The excerpts it records are the copy's: cut again, they hash the same.
    expect(
      renewalCheck([renewalFrom(draft)], { context: after, sources: root, today: TODAY }),
    ).toEqual({
      checked: clauses.length,
      problems: [],
      unavailable: [],
    });
  });

  test('a second copy appended with one word changed: the draft reads it, and the review is void', () => {
    const { root, shas } = sourcesWith(original, reworded);
    const copies = [reviewedCopy, copy(shas[1]!, FETCHED)];
    const draft = draftOn(copies, root);
    expect(draft.body.excerpts.map((excerpt) => excerpt.snapshot)).toEqual(
      clauses.map(() => shas[1]!),
    );
    expect(draft.compared.filter((entry) => entry.result !== 'unchanged')).toEqual([
      { key: KEY, clause: CHANGED, against: packet.id, result: 'changed' },
    ]);
    const after = contextOn(copies, renewedRegister);
    const [problem] = reviewProblems(after, [record], [renewalFrom(draft)]);
    expect(problem).toContain(
      `clause ${CHANGED} snapshots changed: no renewal found its excerpt unchanged in the newest copy added since the review (${shas[1]!.slice(0, 12)})`,
    );
    expect(problem).toContain(`clause ${CHANGED} excerpt`);
    // A renewal that read the old copy again, still registered, proves nothing about the new one.
    const old = renewalOf({
      ...draft.body,
      excerpts: draft.body.excerpts.map((excerpt) =>
        excerpt.clause === CHANGED
          ? {
              ...excerpt,
              snapshot: first,
              sha256: record.excerpts.find((e) => e.clause === CHANGED)!.sha256!,
            }
          : excerpt,
      ),
    });
    const [oldCopy] = reviewProblems(after, [record], [old]);
    expect(oldCopy).toContain(
      `renewal of 2026-12-30: clause ${CHANGED} was read in snapshot ${first.slice(0, 12)}, not the newest copy added since the review`,
    );
    // Appended unchanged, the copy renews the review.
    const same = sourcesWith(original, actText({ added: 'An annex.' }));
    const unchanged = [reviewedCopy, copy(same.shas[1]!, FETCHED)];
    const kept = draftOn(unchanged, same.root);
    expect(kept.refused).toEqual([]);
    expect(
      reviewProblems(contextOn(unchanged, renewedRegister), [record], [renewalFrom(kept)]),
    ).toEqual([]);
  });

  test('a copy added where the anchors resolve nowhere: the draft cuts nothing from an older one', () => {
    const { root, shas } = sourcesWith(
      original,
      actText({ added: 'An annex.' }),
      'A text without any of the anchors.',
    );
    const draft = draftOn(
      [reviewedCopy, copy(shas[1]!, '2026-12-01'), copy(shas[2]!, FETCHED)],
      root,
    );
    expect(draft.body.excerpts).toEqual([]);
    expect(draft.unavailable).toHaveLength(clauses.length);
    for (const entry of draft.unavailable)
      expect(entry.reason).toStartWith(
        `excerpt unavailable: the newest copy added since the review (${shas[2]!.slice(0, 12)}): anchor not found`,
      );
  });

  test('appending twice: the draft reads the newest copy, where a word changed', () => {
    const { root, shas } = sourcesWith(original, actText({ added: 'An annex.' }), reworded);
    const draft = draftOn(
      [reviewedCopy, copy(shas[1]!, '2026-12-01'), copy(shas[2]!, FETCHED)],
      root,
    );
    expect(new Set(draft.body.excerpts.map((excerpt) => excerpt.snapshot))).toEqual(
      new Set([shas[2]!]),
    );
    expect(draft.compared.filter((entry) => entry.result !== 'unchanged')).toEqual([
      { key: KEY, clause: CHANGED, against: packet.id, result: 'changed' },
    ]);
  });

  test("the draft compares the copies' retrieval with the key's latest renewal too", () => {
    const lastYear = renewalOf({
      format: RENEWAL_BODY_FORMAT,
      horizons: [{ version: STANDARD, from: '2027-06-30' as LocalDate, to: THROUGH }],
      excerpts: record.excerpts.map((excerpt) => ({
        clause: excerpt.clause,
        snapshot: first,
        sha256: excerpt.sha256!,
      })),
    });
    // Fetched before that renewal: the copy it read, read again.
    const reread = draftOn([copy(first, FETCHED)], reviewedSources.root, [lastYear]);
    expect(reread.refused.map((entry) => entry.reason)).toContain(
      `the copy read (${first.slice(0, 12)}) was retrieved on ${FETCHED}, before the latest renewal of 2026-12-30: fetch and register the act again`,
    );
    const fresh = draftOn([copy(first, '2027-12-01')], reviewedSources.root, [lastYear]);
    expect(fresh.refused).toEqual([]);
    // A renewal of another key says nothing about this one's copies.
    const elsewhere = renewalOf({
      ...lastYear.body,
      horizons: [
        { version: 'ro.micro.rate/2026-01-01', from: '2026-12-31' as LocalDate, to: THROUGH },
      ],
    });
    expect(draftOn([copy(first, FETCHED)], reviewedSources.root, [elsewhere]).refused).toEqual([]);
  });

  test('the same bytes under a moved URL: the draft reads them as the copy the review saw', () => {
    const moved = { ...copy(first, FETCHED), url: 'https://example.test/moved/act.txt' };
    const draft = draftOn([moved], reviewedSources.root);
    expect(draft.unavailable).toEqual([]);
    expect(draft.refused).toEqual([]);
    expect(new Set(draft.compared.map((entry) => entry.result))).toEqual(new Set(['unchanged']));
  });

  test('where the copies did not change, the draft reads the most recently retrieved one', () => {
    // Two editions registered: the first fetched again since the review, the second not.
    const { root, shas } = sourcesWith(original, actText({ added: 'A later annex.' }));
    const copies = [copy(shas[0]!, FETCHED), copy(shas[1]!, '2026-10-29')];
    const draft = renewalDraft([KEY], THROUGH, {
      context: contextOn(copies),
      sources: root,
      records: [],
    });
    expect(draft.body.excerpts.map((excerpt) => excerpt.snapshot)).toEqual(
      clauses.map(() => shas[0]!),
    );
  });

  test('a new packet shows the excerpt of the copy its context retrieved last', async () => {
    // The newer copy registered first: only its retrieval day says it is the newer one.
    const { root, shas } = sourcesWith(reworded, original);
    const generated = await generatePacket([KEY], {
      out: path.join(scratch, 'packets'),
      date: '2026-12-21' as LocalDate,
      context: contextOn([copy(shas[0]!, FETCHED), copy(shas[1]!, '2026-10-29')]),
      sources: root,
    });
    expect(new Set(generated.context.excerpts.map((excerpt) => excerpt.snapshotSha256))).toEqual(
      new Set([shas[0]!]),
    );
    expect(
      generated.context.excerpts.find((excerpt) => excerpt.clause === CHANGED)?.text,
    ).toContain('the reduced rate applies');
  });

  test('one changed word in one excerpt: the draft says so, and the review is void', () => {
    const { root, shas } = sourcesWith(reworded);
    const copies = [copy(shas[0]!, FETCHED)];
    const draft = draftOn(copies, root);
    expect(draft.compared.filter((entry) => entry.result !== 'unchanged')).toEqual([
      { key: KEY, clause: CHANGED, against: packet.id, result: 'changed' },
    ]);
    const [problem] = reviewProblems(
      contextOn(copies, renewedRegister),
      [record],
      [renewalFrom(draft)],
    );
    expect(problem).toStartWith(`${STANDARD}: signed, but no review binds it:`);
    expect(problem).toContain(`clause ${CHANGED} snapshots changed: no renewal found its excerpt`);
    expect(problem).toContain(`clause ${CHANGED} excerpt`);
    expect(problem).toContain('is not the reviewed');
  });

  test('a copy in the folder that nobody registered: the draft will not renew beside it', () => {
    const { root, shas } = sourcesWith(original, reworded);
    const draft = draftOn([copy(shas[0]!, FETCHED)], root);
    expect(draft.refused).toHaveLength(clauses.length);
    expect(draft.refused[0]!.reason).toBe(
      `TEST_act/act-${files}.txt: a copy of ${SOURCE} nobody registered (drift to review)`,
    );
  });

  test('the check refuses a renewal whose hash is not the excerpt, or whose copy is not registered', () => {
    const { root, shas } = sourcesWith(actText({ added: 'Another paragraph.' }));
    const context = contextOn([copy(shas[0]!, FETCHED)]);
    const renewal = renewalFrom(draftOn([copy(shas[0]!, FETCHED)], root));
    const forged = renewalOf({
      ...renewal.body,
      excerpts: renewal.body.excerpts.map((excerpt) =>
        excerpt.clause === CHANGED ? { ...excerpt, sha256: '3'.repeat(64) } : excerpt,
      ),
    });
    const checked = renewalCheck([forged], { context, sources: root, today: TODAY });
    expect(checked.problems).toEqual([
      `renewal of 2026-12-30, ${CHANGED}: the excerpt hashes to ${renewal.body.excerpts.find((e) => e.clause === CHANGED)!.sha256}, not ${'3'.repeat(64)}`,
    ]);
    const unregistered = renewalCheck([renewal], {
      context: contextOn([reviewedCopy]),
      sources: root,
      today: TODAY,
    });
    expect(unregistered.problems).toHaveLength(clauses.length);
    expect(unregistered.problems[0]).toEndWith(
      `names snapshot ${shas[0]!.slice(0, 12)}, not registered for ${SOURCE}`,
    );
    const nowhere = renewalCheck([renewal], { context, sources: none, today: TODAY });
    expect(nowhere.checked).toBe(0);
    expect(nowhere.unavailable).toHaveLength(clauses.length);
    expect(nowhere.problems).toEqual([]);
    // Dated after the day of the check: the core binding has no clock, so the check says it.
    const later = renewalOf(renewal.body, '2027-01-02');
    expect(renewalCheck([later], { context, sources: root, today: TODAY }).problems).toEqual([
      `renewal of 2027-01-02: dated after today (${TODAY})`,
    ]);
  });

  test("the check cuts a review record's shown excerpts again from its packet's copies", () => {
    expect(recordCheck([record], { sources: reviewedSources.root })).toEqual({
      checked: clauses.length,
      problems: [],
      unavailable: [],
    });
    const altered = reviewRecordSchema.parse({
      ...record,
      excerpts: record.excerpts.map((excerpt) =>
        excerpt.clause === CHANGED ? { ...excerpt, sha256: '4'.repeat(64) } : excerpt,
      ),
    });
    expect(recordCheck([altered], { sources: reviewedSources.root }).problems).toEqual([
      `${packet.id} (${REVIEWED_ON}), ${CHANGED}: the excerpt hashes to ${record.excerpts.find((e) => e.clause === CHANGED)!.sha256}, not the recorded ${'4'.repeat(64)}`,
    ]);
    const elsewhere = reviewRecordSchema.parse({
      ...record,
      excerpts: record.excerpts.map((excerpt) =>
        excerpt.clause === CHANGED ? { ...excerpt, snapshotSha256: '5'.repeat(64) } : excerpt,
      ),
    });
    expect(recordCheck([elsewhere], { sources: reviewedSources.root }).problems).toEqual([
      `${packet.id} (${REVIEWED_ON}), ${CHANGED}: names snapshot ${'5'.repeat(12)}, not one of its packet's`,
    ]);
    // A record imported before the copy was kept is cut from each of its packet's copies.
    const older = reviewRecordSchema.parse({
      ...record,
      excerpts: record.excerpts.map(({ clause, shown, sha256: hash }) => ({
        clause,
        shown,
        sha256: hash,
      })),
    });
    expect(recordCheck([older], { sources: reviewedSources.root }).checked).toBe(clauses.length);
    expect(recordCheck([record], { sources: none }).unavailable).toHaveLength(clauses.length);
    // Over two copies, such a record holds when either gives its hash, whichever one it was.
    const two = sourcesWith(original, reworded);
    const twoCopies = buildPacket(
      contextOn([copy(two.shas[0]!, '2026-10-29'), copy(two.shas[1]!, FETCHED)]),
      [KEY],
    );
    const unnamedFrom = (newer: string) => {
      const excerpts = excerptsFor(twoCopies.items, mediaType, two.root, (_, sha) =>
        sha === newer ? FETCHED : '2026-10-29',
      );
      expect(new Set(excerpts.map((excerpt) => excerpt.snapshotSha256))).toEqual(new Set([newer]));
      return reviewRecordSchema.parse({
        ...record,
        packetId: twoCopies.id,
        packetSha256: packetHash(twoCopies),
        packet: twoCopies,
        excerpts: excerpts.map(({ clause, shown, sha256: hash }) => ({
          clause,
          shown,
          sha256: hash,
        })),
      });
    };
    const fromEither = [unnamedFrom(two.shas[0]!), unnamedFrom(two.shas[1]!)];
    expect(fromEither[0]!.excerpts).not.toEqual(fromEither[1]!.excerpts);
    expect(recordCheck(fromEither, { sources: two.root })).toEqual({
      checked: 2 * clauses.length,
      problems: [],
      unavailable: [],
    });
  });

  test('without copies, the draft lists what it could not cut', () => {
    const draft = renewalDraft([KEY], THROUGH, {
      context: contextOn([reviewedCopy]),
      sources: none,
      records: [],
    });
    expect(draft.body.excerpts).toEqual([]);
    expect(draft.unavailable).toHaveLength(clauses.length);
    expect(new Set(draft.compared.map((entry) => entry.result))).toEqual(
      new Set(['no review record']),
    );
  });

  test('the draft offers only open-ended horizons: a fixed interval changes by a new version', () => {
    const key = 'ro.deadline.S1003';
    const fixed = base.register.versions.filter(
      (version) => version.key === key && version.to !== null && version.reviewedThrough !== null,
    );
    expect(fixed.length).toBeGreaterThan(0);
    const draft = renewalDraft([key], THROUGH, { sources: none, records: [] });
    const offered = draft.body.horizons.map((step) => step.version);
    expect(offered).toEqual(
      base.register.versions
        .filter(
          (version) =>
            version.key === key &&
            version.to === null &&
            version.reviewedThrough !== null &&
            version.reviewedThrough < THROUGH,
        )
        .map((version) => version.id)
        .sort(),
    );
    for (const version of fixed) expect(offered).not.toContain(version.id);
  });
});

describe('the file the reviewer signs', () => {
  const draft = draftOn([copy(first, FETCHED)], reviewedSources.root);
  const DAY = '2026-12-21';

  test('a renewable draft renders the same bytes twice, its body attached and its hash printed', async () => {
    expect(renewable(draft)).toBe(true);
    const once = await renderRenewalPdf(draft, DAY);
    const twice = await renderRenewalPdf(draft, DAY);
    expect(sha256(twice.bytes)).toBe(sha256(once.bytes));
    expect(once.missingGlyphs).toEqual([]);
    expect(once.json).toBe(canonical(draft.body));
    expect(once.bodySha256).toBe(hashOf(draft.body));
    const document = await PDFDocument.load(once.bytes, { updateMetadata: false });
    expect(document.getSubject()).toBe(`Amprenta reînnoirii: ${once.bodySha256}`);
    expect(document.getTitle()).toBe(`Reînnoirea revizuirii: ${KEY}`);
    // The hash on the first page and above the signature, so the signature attests the body
    // (the page wraps a line between words: joined with spaces, the lines give the text back).
    const printed = once.lines.join(' ');
    expect(printed).toContain(
      `Amprenta reînnoirii (SHA-256 a fișierului atașat renewal.json): ${once.bodySha256}`,
    );
    expect(printed).toContain(
      `Prin semnare atestați reînnoirea de mai sus, cu amprenta ${once.bodySha256}.`,
    );
    // By version, the horizon as found and as extended; by clause, the copy and both hashes.
    expect(once.lines).toContain(
      `• ${STANDARD}: verificată până la 30.06.2027; după reînnoire, până la 31.12.2027.`,
    );
    expect(once.lines).toContain(
      `Revizuirea reînnoită: pachetul ${packet.id}, din 05.11.2026, semnată de expertul contabil.`,
    );
    const reviewed = record.excerpts.find((excerpt) => excerpt.clause === CHANGED)!.sha256!;
    expect(printed).toContain(
      `Copia citită: ${SOURCE}, descărcată la 20.12.2026; SHA-256 ${first}`,
    );
    expect(once.lines).toContain(`Extrasul din revizuire: SHA-256 ${reviewed}`);
    expect(once.lines).toContain(`Extrasul găsit acum: SHA-256 ${reviewed}`);
    expect(once.lines.filter((line) => line === 'Rezultat: neschimbat.')).toHaveLength(
      clauses.length,
    );
    // What the expert attests, word for word: the wording is the owner's, so a change shows here.
    const attests = [
      'Reînnoirea nu cere un răspuns nou. Prelungește perioada verificată a unei revizuiri existente și nu schimbă nimic din ce s-a confirmat atunci: valoarea, datele, clauzele, lecturile și cazurile rămân cele din pachet.',
      'Pentru fiecare clauză sunt indicate copia actului din care s-a luat extrasul (sursa, data descărcării și amprenta copiei), amprenta extrasului din revizuire și amprenta extrasului găsit acum. Revizuirea se prelungește doar dacă, pentru toate clauzele parametrului, extrasul găsit acum are aceeași amprentă ca extrasul din revizuire.',
      'Copia trebuie să fi fost descărcată după revizuire sau după reînnoirea precedentă; altfel nu dovedește că textul a rămas același.',
      'Completați la final numele, numărul de membru CECCAR și calitatea, apoi semnați documentul în câmpul de semnătură, cu semnătura electronică calificată. Nu modificați documentul după semnare.',
      'Fișierul atașat renewal.json este reînnoirea exactă, iar amprenta lui SHA-256 este cea tipărită mai sus; semnătura dumneavoastră atestă acest fișier.',
    ];
    attests.forEach((text, index) => expect(printed).toContain(`${index + 1}. ${text}`));
    expect(printed).toContain(
      'Document generat de xFactura la 21.12.2026; 1 parametru; perioada verificată se prelungește până la 31.12.2027.',
    );
    // The Markdown says the same.
    const markdown = renderRenewalMarkdown(draft, DAY);
    expect(markdown).toContain(
      `- Amprenta reînnoirii (SHA-256 a fișierului atașat renewal.json): \`${once.bodySha256}\``,
    );
    expect(markdown).toContain(
      '- Document generat de xFactura la 21.12.2026; 1 parametru; perioada verificată se prelungește până la 31.12.2027.',
    );
    attests.forEach((text, index) => expect(markdown).toContain(`${index + 1}. ${text}\n`));
    expect(markdown).toContain(`- Extrasul din revizuire: SHA-256 ${reviewed}`);
    // Another day changes the dates the file carries, not the body it attests.
    const later = await renderRenewalPdf(draft, '2026-12-22');
    expect(sha256(later.bytes)).not.toBe(sha256(once.bytes));
    expect(later.bodySha256).toBe(once.bodySha256);
  }, 60_000);

  test('a changed draft prints a changed hash', async () => {
    const shown = async (body: RenewalBody) => {
      const rendered = await renderRenewalPdf({ ...draft, body }, DAY);
      expect(rendered.bodySha256).toBe(hashOf(body));
      expect(rendered.json).toBe(canonical(body));
      return /Amprenta reînnoirii \(SHA-256 a fișierului atașat renewal\.json\): ([0-9a-f]{64})/.exec(
        rendered.lines.join(' '),
      )?.[1];
    };
    const original = await shown(draft.body);
    const shorter = await shown({
      ...draft.body,
      horizons: draft.body.horizons.map((step) => ({ ...step, to: '2027-09-30' as LocalDate })),
    });
    const reworded = await shown({
      ...draft.body,
      excerpts: draft.body.excerpts.map((excerpt) =>
        excerpt.clause === CHANGED ? { ...excerpt, sha256: '9'.repeat(64) } : excerpt,
      ),
    });
    expect(original).toBe(hashOf(draft.body));
    expect(new Set([original, shorter, reworded]).size).toBe(3);
  }, 60_000);

  test('signed and imported, the file gives the record the hash it printed, and the record binds', async () => {
    const rendered = await renderRenewalPdf(draft, DAY);
    const filled = await fillReviewer(rendered.bytes, {
      name: 'Expert Test',
      ceccar: '12345',
      role: 'expert contabil',
    });
    const { record: renewal } = await importRenewal(appendFakeSignature(filled, '2026-12-30'), {
      tier: 'signed',
      directory: path.join(scratch, 'rendered-renewals'),
      today: TODAY,
    });
    expect(renewal.bodySha256).toBe(rendered.bodySha256);
    expect(renewal.body).toEqual(draft.body);
    expect(
      reviewProblems(contextOn([copy(first, FETCHED)], renewedRegister), [record], [renewal]),
    ).toEqual([]);
  }, 60_000);

  test('the files are named by the body hash: the PDF, its Markdown and the body', async () => {
    const out = path.join(scratch, 'written');
    const written = await writeRenewal(draft, { out, date: DAY as LocalDate });
    const name = `renewal-${hashOf(draft.body).slice(0, 12)}`;
    expect(written.files).toEqual({
      pdf: path.join(out, `${name}.pdf`),
      markdown: path.join(out, `${name}.md`),
      json: path.join(out, `${name}.renewal.json`),
    });
    expect(sha256(readFileSync(written.files.pdf))).toBe(
      sha256((await renderRenewalPdf(draft, DAY)).bytes),
    );
    expect(readFileSync(written.files.markdown, 'utf8')).toBe(renderRenewalMarkdown(draft, DAY));
    expect(readFileSync(written.files.json, 'utf8')).toBe(canonical(draft.body));
  }, 60_000);

  test('a draft that cannot renew is not renderable', () => {
    expect(renewable(draftOn([reviewedCopy], reviewedSources.root))).toBe(false);
    const { root, shas } = sourcesWith(reworded);
    expect(renewable(draftOn([copy(shas[0]!, FETCHED)], root))).toBe(false);
  });
});

describe('fetching the act again each year', () => {
  const URL_ = 'https://example.test/act.txt';
  const act = (copies: readonly Snapshot[]): LegalSource => ({
    id: SOURCE,
    kind: 'act',
    title: 'A synthetic act',
    issuer: 'Test',
    publication: null,
    urls: [URL_],
    fetch: true,
    snapshots: copies,
  });
  /** The register file the fetch writes to, holding the act as the review saw it. */
  async function registerFile() {
    const directory = path.join(scratch, `register-${(files += 1)}`);
    mkdirSync(directory, { recursive: true });
    const file = path.join(directory, 'sources.ts');
    writeFileSync(
      file,
      await prettier.format(`export const sources = ${JSON.stringify([act([reviewedCopy])])};`, {
        ...(await prettier.resolveConfig(path.join(registerDirectory, 'index.ts'))),
        parser: 'typescript',
      }),
    );
    return { directory, file };
  }
  /** The act's copies as the register file states them now: a fresh module each time, in a
   * folder of its own (the module resolver remembers a folder's files). */
  async function copiesIn(file: string): Promise<Snapshot[]> {
    const fresh = path.join(mkdtempSync(path.join(scratch, 'loaded-')), 'sources.ts');
    writeFileSync(fresh, readFileSync(file));
    const { sources } = (await import(fresh)) as { sources: LegalSource[] };
    return [...sources.find((source) => source.id === SOURCE)!.snapshots];
  }
  const fetchOn = async (
    day: string,
    register: { directory: string; file: string },
    root: string,
  ) => {
    const result = await fetchSources({
      sources: [act(await copiesIn(register.file))],
      root,
      fetch: async () => new Response(original),
      log: () => {},
      today: () => day,
      registerDirectory: register.directory,
    });
    expect(result.retrievals.map((entry) => entry.recorded?.kind)).toEqual(['recorded']);
    return copiesIn(register.file);
  };
  const signedOn = (draft: RenewalDraft, date: string) => {
    expect(draft.unavailable).toEqual([]);
    expect(draft.refused).toEqual([]);
    return renewalOf(draft.body, date);
  };

  test('identical bytes fetched again a year later: the second renewal passes, and the first still reads its December copy', async () => {
    const register = await registerFile();
    const { root } = sourcesWith(original);
    // December 2026: fetched, drafted, signed.
    const december = await fetchOn(FETCHED, register, root);
    expect(december).toEqual([
      { ...reviewedCopy, retrievedOn: FETCHED, retrievals: ['2026-10-29', FETCHED] },
    ]);
    const first = signedOn(
      renewalDraft([KEY], THROUGH, {
        context: contextOn(december),
        sources: root,
        records: [record],
      }),
      '2026-12-30',
    );
    expect(reviewProblems(contextOn(december, renewedRegister), [record], [first])).toEqual([]);

    // December 2027: the same bytes fetched again, a draft from last year's horizon.
    const NEXT = '2028-12-31' as LocalDate;
    const again = await fetchOn('2027-12-15', register, root);
    expect(again[0]!.retrievedOn).toBe('2027-12-15');
    expect(again[0]!.retrievals).toEqual(['2026-10-29', FETCHED, '2027-12-15']);
    const draft = renewalDraft([KEY], NEXT, {
      context: contextOn(again, renewedRegister),
      sources: root,
      records: [record],
      renewals: [first],
    });
    expect(draft.body.horizons).toEqual([
      { version: OTHER, from: THROUGH, to: NEXT },
      { version: STANDARD, from: THROUGH, to: NEXT },
    ]);
    const second = signedOn(draft, '2027-12-20');
    const twoYears = contextOn(again, registerThrough(NEXT));
    expect(reviewProblems(twoYears, [record], [first, second])).toEqual([]);
    // The first renewal's reading stays the day it was made from, not the later fetch.
    expect(retrievedBy(again[0]!, first.date)).toBe(FETCHED);
    expect(retrievedBy(again[0]!, second.date)).toBe('2027-12-15');

    // Kept without its history (retrievedOn set by hand to the latest day), the copy makes the
    // first renewal read a fetch made a year after it: the chain breaks there.
    const forgotten = [{ ...again[0]!, retrievals: undefined }];
    const [problem] = reviewProblems(
      contextOn(forgotten, registerThrough(NEXT)),
      [record],
      [first, second],
    );
    expect(problem).toContain(
      `${STANDARD} reviewedThrough "2027-06-30" → "2028-12-31": no renewal carries it there`,
    );
    expect(problem).toContain(
      `clause ${CHANGED} was read in snapshot ${first_.slice(0, 12)}, first retrieved on 2027-12-15, after the renewal of 2026-12-30`,
    );
  }, 60_000);

  test('a renewal whose copy was first fetched after its date is refused', () => {
    const renewal = renewalFrom(draftOn([copy(first_, FETCHED)], reviewedSources.root));
    const [problem] = reviewProblems(
      contextOn([copy(first_, '2027-01-05')], renewedRegister),
      [record],
      [renewal],
    );
    expect(problem).toContain(
      `${STANDARD} reviewedThrough "2027-06-30" → "2027-12-31": no renewal carries it there`,
    );
    expect(problem).toContain(
      `clause ${CHANGED} was read in snapshot ${first_.slice(0, 12)}, first retrieved on 2027-01-05, after the renewal of 2026-12-30`,
    );
    // Fetched before it as well, the copy renews.
    expect(
      reviewProblems(
        contextOn(
          [{ ...copy(first_, '2027-01-05'), retrievals: ['2026-10-29', FETCHED, '2027-01-05'] }],
          renewedRegister,
        ),
        [record],
        [renewal],
      ),
    ).toEqual([]);
  });
});

describe('drift in the inbox', () => {
  /** A sources folder with the reviewed copy, and these files in its inbox. */
  function withInbox(inbox: Record<string, string>) {
    const sources = sourcesWith(original);
    mkdirSync(path.join(sources.root, 'inbox'), { recursive: true });
    for (const [name, text] of Object.entries(inbox))
      writeFileSync(path.join(sources.root, 'inbox', name), text);
    return sources.root;
  }
  const fetched = [copy(first, FETCHED)];

  test("a file in the inbox named for the key's source blocks its draft, naming the file", () => {
    for (const name of ['TEST_act-consolidated-2027.txt', 'act.txt', 'act.txt.0123456789ab']) {
      const draft = draftOn(fetched, withInbox({ [name]: reworded }));
      expect(draft.refused).toHaveLength(clauses.length);
      expect(new Set(draft.refused.map((entry) => entry.reason))).toEqual(
        new Set([`inbox/${name}: a copy of ${SOURCE} nobody registered (drift to review)`]),
      );
      expect(renewable(draft)).toBe(false);
    }
    // A registered copy in the inbox, or a file named for another source, is no drift of this one.
    const quiet = draftOn(
      fetched,
      withInbox({
        'act.txt': original,
        'L227_2015-consolidare-2027.html': reworded,
        'TEST_actual.txt': reworded,
        'notes.txt': reworded,
      }),
    );
    expect(quiet.refused).toEqual([]);
    expect(renewable(quiet)).toBe(true);
  });

  test('an inbox name belongs to a source by its URL or its folder, the longest folder winning', () => {
    const entry = (id: string, url: string) => ({
      id,
      urls: [url],
      snapshots: [],
    });
    const register = [
      entry('L227/2015', 'https://legislatie.just.ro/Public/DetaliiDocumentAfis/171282'),
      entry('L227/2015/LJR/171282', 'https://legislatie.just.ro/Public/DetaliiDocument/171282'),
      entry('MF/api', 'https://mfinante.gov.ro/static/10/eFactura/prezentare%20api%20efactura.pdf'),
    ];
    expect(inboxOwners('L227_2015-consolidare-2024-01-01.html', register)).toEqual(['L227/2015']);
    expect(inboxOwners('L227_2015_LJR_171282-2027.html', register)).toEqual([
      'L227/2015/LJR/171282',
    ]);
    expect(inboxOwners('L227_2015', register)).toEqual(['L227/2015']);
    expect(inboxOwners('L227_20150.html', register)).toEqual([]);
    expect(inboxOwners('prezentare api efactura.pdf', register)).toEqual(['MF/api']);
    expect(inboxOwners('prezentare%20api%20efactura.pdf', register)).toEqual(['MF/api']);
    // Two sources' URLs end in 171282: a file named so may be either, and blocks both.
    expect(inboxOwners('171282.html', register)).toEqual(['L227/2015', 'L227/2015/LJR/171282']);
    expect(inboxOwners('limiteApeluriAPI.txt', register)).toEqual([]);
  });

  test('--check lists an unregistered inbox copy beside what committed renewals and reviews read', () => {
    const root = withInbox({ 'TEST_act-2027.txt': reworded });
    const context = contextOn(fetched);
    const renewal = renewalFrom(draftOn(fetched, reviewedSources.root));
    const line = `inbox/TEST_act-2027.txt: a copy of ${SOURCE} nobody registered, beside the copies committed renewals and reviews read (drift to review)`;
    expect(driftCheck([renewal], [], { context, sources: root })).toEqual([line]);
    expect(driftCheck([], [record], { context, sources: root })).toEqual([line]);
    expect(driftCheck([renewal], [record], { context, sources: reviewedSources.root })).toEqual([]);
    // With no reading, the synthetic source is known only to the register given.
    const register = [context.source(SOURCE)!, ...legalSources];
    expect(driftCheck([], [], { context, sources: root, register })).toEqual([]);
  });

  test('--check lists an inbox file no source claims; no draft is blocked by it, nor by dot files', () => {
    const root = withInbox({
      'notes.txt': reworded,
      // Registered bytes under any name are a known copy; a dot file is the system's.
      'whatever.txt': original,
      '.DS_Store': reworded,
    });
    writeFileSync(path.join(root, 'TEST_act', '.DS_Store'), reworded);
    const context = contextOn(fetched);
    const renewal = renewalFrom(draftOn(fetched, reviewedSources.root));
    const unclaimed =
      'inbox/notes.txt: belongs to no source: register it or name it after its source';
    const register = [context.source(SOURCE)!, ...legalSources];
    expect(driftCheck([], [], { context, sources: root, register })).toEqual([unclaimed]);
    expect(driftCheck([renewal], [record], { context, sources: root })).toEqual([unclaimed]);
    const draft = draftOn(fetched, root);
    expect(draft.refused).toEqual([]);
    expect(renewable(draft)).toBe(true);
    // Named after the source, the same file is the source's drift instead.
    const named = withInbox({ 'TEST_act-notes.txt': reworded });
    expect(driftCheck([renewal], [], { context, sources: named })).toEqual([
      `inbox/TEST_act-notes.txt: a copy of ${SOURCE} nobody registered, beside the copies committed renewals and reviews read (drift to review)`,
    ]);
  });
});

/** A file a reviewer could sign: the reviewer's fields, the signature field, and the body
 * attached as renewal.json (`json` replaces its canonical JSON). */
async function renewalPdf(body: unknown, json = canonical(body)) {
  const document = await PDFDocument.create();
  const page = document.addPage([595, 842]);
  const font = await document.embedFont(StandardFonts.Helvetica);
  page.drawText('Renewal test fixture', { x: 50, y: 790, size: 12, font });
  const form = document.getForm();
  const fields: [string, string][] = [
    [reviewerFields.name, 'Expert Test'],
    [reviewerFields.ceccar, '12345'],
    [reviewerFields.role, 'expert contabil'],
  ];
  fields.forEach(([name, value], index) => {
    const field = form.createTextField(name);
    field.setText(value);
    field.addToPage(page, { x: 50, y: 700 - index * 40, width: 300, height: 20 });
  });
  const signature = document.context.obj({
    Type: 'Annot',
    Subtype: 'Widget',
    FT: 'Sig',
    T: PDFString.of(SIGNATURE_FIELD),
    F: 4,
    Rect: [50, 500, 350, 560],
    P: page.ref,
  });
  const signatureRef = document.context.register(signature);
  page.node.addAnnot(signatureRef);
  form.acroForm.addField(signatureRef);
  form.updateFieldAppearances(font);
  await document.attach(new TextEncoder().encode(json), 'renewal.json', {
    mimeType: 'application/json',
    afRelationship: AFRelationship.Source,
  });
  return document.save({ useObjectStreams: false });
}

describe('importing a signed renewal', () => {
  const body: RenewalBody = {
    format: RENEWAL_BODY_FORMAT,
    horizons: [{ version: STANDARD, from: '2027-06-30' as LocalDate, to: THROUGH }],
    excerpts: record.excerpts.map((excerpt) => ({
      clause: excerpt.clause,
      snapshot: first,
      sha256: excerpt.sha256!,
    })),
  };

  test('the record binds the attached body by its hash, with the signature and its date', async () => {
    const directory = path.join(scratch, 'renewals');
    const signed = appendFakeSignature(await renewalPdf(body), '2026-12-30');
    const { record: renewal, file } = await importRenewal(signed, {
      tier: 'signed',
      directory,
      today: TODAY,
    });
    expect(renewal.bodySha256).toBe(hashOf(body));
    expect(renewal.body).toEqual(body);
    expect(renewal.date).toBe('2026-12-30' as LocalDate);
    expect(renewal.file).toEqual({
      sha256: sha256(signed),
      signature: 'present_not_verified',
      coversWholeFile: true,
    });
    expect(renewal.reviewer).toEqual({
      role: 'expert contabil',
      name: null,
      ceccar: null,
      identityPublished: false,
    });
    expect(readRenewals(directory)).toEqual([renewal]);
    expect(path.basename(file)).toBe(`2026-12-30-renewal-${hashOf(body).slice(0, 12)}-signed.json`);
    await expect(
      importRenewal(signed, { tier: 'signed', directory, today: TODAY }),
    ).rejects.toThrow('This file is already imported.');
    const published = await importRenewal(signed, {
      tier: 'signed',
      publishIdentity: true,
      directory: path.join(scratch, 'published'),
      today: TODAY,
    });
    expect(published.record.reviewer).toEqual({
      role: 'expert contabil',
      name: 'Expert Test',
      ceccar: '12345',
      identityPublished: true,
    });
  });

  test('an edited body, a missing one, or a missing or partial signature is refused', async () => {
    const directory = path.join(scratch, 'refused');
    const refused = async (bytes: Uint8Array, message: string) => {
      const error: unknown = await importRenewal(bytes, {
        tier: 'signed',
        directory,
        today: TODAY,
      }).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(ImportRefused);
      expect((error as Error).message).toContain(message);
    };
    await refused(
      appendFakeSignature(await renewalPdf(body, JSON.stringify(body, null, 2)), '2026-12-30'),
      'renewal.json is not in canonical form',
    );
    await refused(
      appendFakeSignature(await renewalPdf({ ...body, excerpts: [] }), '2026-12-30'),
      'renewal.json is not a renewal body',
    );
    await refused(await renewalPdf(body), 'The expert tier needs a signed file');
    const signed = appendFakeSignature(await renewalPdf(body), '2026-12-30');
    const appended = new Uint8Array([...signed, ...new TextEncoder().encode('\n% added\n')]);
    await refused(appended, 'does not cover the whole file');
    // Signed on 30 December 2026, a renewal reaches 31 December 2027 at the latest.
    const far = { ...body, horizons: [{ ...body.horizons[0]!, to: '2028-06-30' as LocalDate }] };
    await refused(
      appendFakeSignature(await renewalPdf(far), '2026-12-30'),
      `${STANDARD}: a renewal of 2026-12-30 extends no further than 2027-12-31`,
    );
    const partner = await importRenewal(await renewalPdf(body), {
      tier: 'interpreted',
      directory,
      date: '2026-12-29' as LocalDate,
      today: TODAY,
    });
    await expect(
      importRenewal(await renewalPdf(body), {
        tier: 'interpreted',
        directory,
        date: '2027-01-02' as LocalDate,
        today: TODAY,
      }),
    ).rejects.toThrow('The renewal is dated 2027-01-02, after today.');
    expect(partner.record.date).toBe('2026-12-29' as LocalDate);
    expect(partner.record.file.signature).toBe('absent');
  });
});

const run = (...args: string[]) =>
  Bun.spawnSync({
    cmd: [process.execPath, 'scripts/rules/renewal.ts', ...args],
    cwd: repository,
    stdout: 'pipe',
    stderr: 'pipe',
  });

test('the command checks renewals and records, and with --strict fails on what it could not read', () => {
  const empty = path.join(scratch, 'empty');
  const check = run('--check', '--sources', none, '--renewals', empty, '--records', empty);
  expect(check.exitCode).toBe(0);
  expect(check.stderr.toString()).toContain(
    '0 excerpt hashes checked (0 in renewals, 0 in review records), 0 problems, 0 unavailable.',
  );
  // A renewal of real clauses, checked where no copy can be read.
  const real = buildItem(base, KEY).sources.filter((source) => source.status !== 'pending');
  const renewals = path.join(scratch, 'cli-renewals');
  mkdirSync(renewals, { recursive: true });
  const body: RenewalBody = {
    format: RENEWAL_BODY_FORMAT,
    horizons: [],
    excerpts: real.map((source) => ({
      clause: source.clause,
      snapshot: legalSources.find((entry) => entry.id === source.source)!.snapshots[0]!.sha256,
      sha256: '6'.repeat(64),
    })),
  };
  // Dated in the past: the command checks against the machine's day.
  writeFileSync(path.join(renewals, 'renewal.json'), JSON.stringify(renewalOf(body, REVIEWED_ON)));
  const args = ['--check', '--sources', none, '--renewals', renewals, '--records', empty];
  const lenient = run(...args);
  expect(lenient.exitCode).toBe(0);
  expect(lenient.stderr.toString()).toContain(`0 problems, ${body.excerpts.length} unavailable.`);
  expect(run(...args, '--strict').exitCode).toBe(1);
  expect(run('--keys', KEY).exitCode).toBe(2);
});

test('the command reports a copy dropped in the inbox, and writes the file to sign only for a draft that renews', () => {
  const real = buildItem(base, KEY).sources.filter((source) => source.status !== 'pending');
  const empty = path.join(scratch, 'empty');
  const renewals = path.join(scratch, 'cli-drift-renewals');
  mkdirSync(renewals, { recursive: true });
  const body: RenewalBody = {
    format: RENEWAL_BODY_FORMAT,
    horizons: [],
    excerpts: real.map((source) => ({
      clause: source.clause,
      snapshot: legalSources.find((entry) => entry.id === source.source)!.snapshots[0]!.sha256,
      sha256: '6'.repeat(64),
    })),
  };
  writeFileSync(path.join(renewals, 'renewal.json'), JSON.stringify(renewalOf(body, REVIEWED_ON)));
  // A copy of a clause's act dropped in the inbox and nobody registered: drift, and exit 1.
  const inboxed = path.join(scratch, 'cli-inbox');
  const name = `${real[0]!.source.replace(/[^\w.-]+/g, '_')}-2027.html`;
  mkdirSync(path.join(inboxed, 'inbox'), { recursive: true });
  writeFileSync(path.join(inboxed, 'inbox', name), 'A consolidation nobody registered.');
  writeFileSync(path.join(inboxed, 'inbox', 'unclaimed.bin'), 'Bytes named after nothing.');
  const drifted = run('--check', '--sources', inboxed, '--renewals', renewals, '--records', empty);
  expect(drifted.exitCode).toBe(1);
  expect(drifted.stderr.toString()).toContain(
    `drift: inbox/${name}: a copy of ${real[0]!.source} nobody registered`,
  );
  expect(drifted.stderr.toString()).toContain(
    'drift: inbox/unclaimed.bin: belongs to no source: register it or name it after its source',
  );
  // The file to sign is written only for a draft that renews.
  const refused = run(
    '--keys',
    KEY,
    '--through',
    THROUGH,
    '--sources',
    none,
    '--pdf',
    '--out',
    scratch,
  );
  expect(refused.exitCode).toBe(1);
  expect(refused.stderr.toString()).toContain('No PDF written:');
}, 60_000);

const snapshots = existsSync(sourcesDirectory) ? test : test.skip;
snapshots(
  "the registered copies: every excerpt of the VAT rate's item is cut",
  () => {
    const draft = renewalDraft([KEY], THROUGH, { records: [] });
    expect(draft.unavailable).toEqual([]);
    expect(draft.body.excerpts.map((excerpt) => excerpt.clause)).toEqual(clauses);
  },
  120_000,
);
snapshots(
  'the committed renewals and review records hash as the copies they name',
  () => {
    expect(renewalCheck(readRenewals()).problems).toEqual([]);
    expect(recordCheck(readRecords()).problems).toEqual([]);
  },
  120_000,
);
