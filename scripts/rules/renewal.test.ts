// A renewal end to end on a synthetic act: the review records the excerpt hashes cut from one
// copy; the act is fetched again, replaced by a copy with a paragraph added elsewhere, or given a
// second copy, and the horizon extended; the renewal keeps the review only when it read every
// excerpt unchanged in a copy fetched since the review (a copy added since, where the copies
// changed). One changed word voids it. The real copies are used only when .sources/ is present;
// without it those tests are skipped, never passed.
import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AFRelationship, PDFDocument, PDFString, StandardFonts } from 'pdf-lib';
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
  type Snapshot,
} from '../../packages/xfactura-core/src/ro/sources';
import type { ParameterRegister } from '../../packages/xfactura-core/src/rules';
import type { LocalDate } from '../../packages/xfactura-core/src/time';
import { appendFakeSignature } from '../review/fixtures';
import { generatePacket } from '../review/packet';
import { readRecords } from '../review/records';
import { reviewerFields, SIGNATURE_FIELD } from '../review/render';
import { ImportRefused } from '../review/signed';
import { excerptsFor, sha256, sourcesDirectory } from '../review/snapshots';
import {
  importRenewal,
  readRenewals,
  recordCheck,
  renewalCheck,
  renewalDraft,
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
/** The register after the person renews: both open-ended horizons extended, the standard rate
 * signed (the record must bind it). */
const renewedRegister = base.register.withVersions(
  base.register.versions.map((version) =>
    version.id === STANDARD
      ? { ...version, status: 'signed' as const, reviewedThrough: THROUGH }
      : version.id === OTHER
        ? { ...version, reviewedThrough: THROUGH }
        : version,
  ),
);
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
