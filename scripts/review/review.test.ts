// The review tooling end to end: a packet's PDF answered, signed (with a fake signature
// dictionary: no cryptography), imported into a temporary records directory, and bound by the
// core check until the value changes. Excerpts are checked against the local snapshots when
// .sources/ is present; without it those tests are skipped, never passed.
//   bun test scripts/review
import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { defaultRegister } from '../../packages/xfactura-api/source/engine/engine';
import { roRegister } from '../../packages/xfactura-core/src/ro/register';
import {
  buildPacket,
  packetJson,
  reviewContext,
  reviewProblems,
  reviewSpecs,
} from '../../packages/xfactura-core/src/ro/reviews';
import { legalSources } from '../../packages/xfactura-core/src/ro/sources';
import type { LocalDate } from '../../packages/xfactura-core/src/time';
import { appendFakeSignature, fillAnswers } from './fixtures';
import { importAnswered } from './import';
import { generatePacket } from './packet';
import { readRecords } from './records';
import { CONTEXT_FORMAT, renderPdf, type PacketContext } from './render';
import { checkedContext, ImportRefused } from './signed';
import { excerptsFor, sha256, sourcesDirectory } from './snapshots';

const scratch = mkdtempSync(path.join(tmpdir(), 'xfactura-review-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
const expert = { name: 'Expert Test', ceccar: '12345', role: 'expert contabil' };
const date = '2026-10-30' as LocalDate;

test("the core register is the engine's default register", () => {
  expect(roRegister().hash).toBe(defaultRegister().hash);
  expect(roRegister().keys()).toEqual(defaultRegister().keys());
});

const snapshots = existsSync(sourcesDirectory) ? test : test.skip;
snapshots(
  'every located clause of the seed specs shows its excerpt from the snapshots',
  () => {
    const mediaType = (id: string, sha: string) =>
      legalSources.find((source) => source.id === id)?.snapshots.find((s) => s.sha256 === sha)
        ?.mediaType;
    const items = buildPacket(
      reviewContext(),
      reviewSpecs.map((spec) => spec.key),
    ).items;
    const excerpts = excerptsFor(items, mediaType);
    const located = items
      .flatMap((item) => item.sources)
      .filter((source) => source.status === 'located');
    const unavailable = excerpts.filter(
      (excerpt) => !excerpt.shown && located.some((source) => source.clause === excerpt.clause),
    );
    expect(unavailable).toEqual([]);
    // Pending clauses say why, without failing the packet. No seed spec cites one, so one item's
    // source is made pending, its act without a snapshot.
    const [first] = items;
    const pending = {
      ...first!,
      sources: [{ ...first!.sources[0]!, status: 'pending' as const, snapshots: [] }],
    };
    expect(excerptsFor([pending], mediaType)[0]?.text).toBe(
      'excerpt unavailable: the clause is pending: its source has no registered snapshot',
    );
    // A located clause shows its excerpt from the stored copy: Legea nr. 141/2025 sets both rates.
    const rates = excerpts.find((excerpt) => excerpt.clause === 'L141/2025:rates')?.text;
    expect(rates).toContain('iar nivelul acesteia este 21%.');
    expect(rates).toContain('(2) Cota redusă de 11% se aplică');
    // Art. VII alin. (1) to its last letter, none of which concerns pct. 42.
    expect(rates).toMatch(/h\) prevederile art\. II pct\. 41 [^]*completările ulterioare\.$/);
    // Every spec's excerpts are extracted from the stored PDFs, which takes longer than Bun's
    // default five seconds.
  },
  120_000,
);

test('a missing snapshot gives "excerpt unavailable", and the packet is still generated', async () => {
  const result = await generatePacket(['ro.micro.rate'], {
    out: path.join(scratch, 'nosources'),
    date,
    sources: path.join(scratch, 'no-such-directory'),
  });
  expect(result.context.excerpts.every((excerpt) => !excerpt.shown)).toBe(true);
  expect(result.context.excerpts[0]!.text).toStartWith('excerpt unavailable: snapshot missing');
  expect(readFileSync(result.files.markdown, 'utf8')).toContain(
    'Extras indisponibil: snapshot lipsă',
  );
});

describe('round trip', () => {
  test('answer, sign, import: the record binds a signed version until its value changes', async () => {
    const generated = await generatePacket(['ro.vat.rate'], { out: scratch, date });
    expect(generated.missingGlyphs).toEqual([]);
    const answered = await fillAnswers(
      new Uint8Array(readFileSync(generated.files.pdf)),
      ['A'],
      expert,
    );
    const signed = appendFakeSignature(answered, '2026-11-05');
    const records = path.join(scratch, 'records');

    const imported = await importAnswered(signed, {
      tier: 'signed',
      records,
      publishIdentity: true,
    });
    expect(imported.record).toMatchObject({
      packetId: generated.packet.id,
      packetSha256: generated.packetSha256,
      tier: 'signed',
      date: '2026-11-05',
      reviewer: { name: 'Expert Test', ceccar: '12345', identityPublished: true },
      decisions: [{ key: 'ro.vat.rate', field: 'q1', choice: 'A' }],
      file: { signature: 'present_not_verified', coversWholeFile: true },
    });
    expect(imported.binding[0]!.changes).toEqual([]);
    expect(readRecords(records)).toHaveLength(1);

    const base = reviewContext();
    const withStatus = (value: string) =>
      reviewContext({
        register: base.register.withVersions(
          base.register.versions.map((version) =>
            version.id === 'ro.vat.rate/S/2025-08-01'
              ? { ...version, status: 'signed' as const, value }
              : version,
          ),
        ),
      });
    expect(reviewProblems(withStatus('21'), readRecords(records))).toEqual([]);
    const [problem] = reviewProblems(withStatus('22'), readRecords(records));
    expect(problem).toContain('ro.vat.rate/S/2025-08-01 value "21" → "22"');

    await expect(importAnswered(signed, { tier: 'signed', records })).rejects.toThrow(
      'already imported',
    );
  });

  test('the expert tier refuses an unsigned file, or one changed after signing', async () => {
    const generated = await generatePacket(['ro.micro.rate'], { out: scratch, date });
    const answered = await fillAnswers(
      new Uint8Array(readFileSync(generated.files.pdf)),
      ['B'],
      expert,
    );
    const records = path.join(scratch, 'refused');
    await expect(importAnswered(answered, { tier: 'signed', records })).rejects.toThrow(
      ImportRefused,
    );
    const signed = appendFakeSignature(answered, '2026-11-05');
    const appended = new Uint8Array([...signed, ...new TextEncoder().encode('% later\n')]);
    await expect(importAnswered(appended, { tier: 'signed', records })).rejects.toThrow(
      'does not cover the whole file',
    );
    // A partner accountant's answers need no signature; B is recorded and binds nothing.
    const partner = await importAnswered(answered, { tier: 'interpreted', records });
    expect(partner.record.file).toEqual({
      sha256: partner.record.file.sha256,
      signature: 'absent',
      coversWholeFile: null,
    });
    expect(partner.record.reviewer).toEqual({
      role: 'expert contabil',
      name: null,
      ceccar: null,
      identityPublished: false,
    });
    expect(partner.record.decisions[0]!.choice).toBe('B');
  });

  test('an unanswered question or a C without its text is refused', async () => {
    const generated = await generatePacket(['ro.vat.rate.reduced'], { out: scratch, date });
    const bytes = new Uint8Array(readFileSync(generated.files.pdf));
    await expect(importAnswered(bytes, { tier: 'interpreted' })).rejects.toThrow('Unanswered');
    const textless = await fillAnswers(bytes, ['C'], expert);
    await expect(importAnswered(textless, { tier: 'interpreted' })).rejects.toThrow(
      'Answer C without its text',
    );
    const written = await fillAnswers(bytes, ['C'], expert, { 0: 'Cota de 9% e un caz separat.' });
    const imported = await importAnswered(written, {
      tier: 'interpreted',
      records: path.join(scratch, 'free-text'),
    });
    expect(imported.record.decisions[0]).toEqual({
      key: 'ro.vat.rate.reduced',
      field: 'q1',
      choice: 'C',
      text: 'Cota de 9% e un caz separat.',
    });
  });
});

describe('the context beside the packet', () => {
  // A packet over one synthetic copy, and its context as generatePacket writes it.
  const packet = buildPacket(reviewContext(), ['ro.micro.rate']);
  const packetSha256 = sha256(packetJson(packet));
  const [source] = packet.items[0]!.sources;
  const text = 'the excerpt as the reviewer read it';
  const shown = {
    clause: source!.clause,
    shown: true,
    text,
    sha256: sha256(text),
    snapshotSha256: source!.snapshots[0]!.sha256,
  };
  const context = (excerpts: unknown[], extra: object = {}) => ({
    format: CONTEXT_FORMAT,
    packetId: packet.id,
    packetSha256,
    generatedOn: date,
    excerpts,
    deadlines: [],
    minutes: 5,
    ...extra,
  });
  const refused = (raw: unknown) => () => checkedContext(raw, packet, packetSha256);

  test('a shown excerpt hashes to its text and comes from a copy in the packet', () => {
    expect(checkedContext(context([shown]), packet, packetSha256).excerpts).toEqual([shown]);
    expect(refused(context([{ ...shown, text: `${text}, edited` }]))).toThrow(
      `context.json shows clause ${source!.clause} with a text that does not hash to its SHA-256`,
    );
    expect(refused(context([{ ...shown, snapshotSha256: '7'.repeat(64) }]))).toThrow(
      `context.json cuts clause ${source!.clause} from a copy that is not in the packet.`,
    );
    expect(refused(context([shown, shown]))).toThrow(
      `context.json shows clause ${source!.clause} twice.`,
    );
    expect(refused(context([{ ...shown, clause: 'L0/0:art.1' }]))).toThrow(
      'context.json shows clause L0/0:art.1, which is not in the packet.',
    );
    expect(
      refused(context([{ ...shown, shown: false, text: 'excerpt unavailable: snapshot missing' }])),
    ).toThrow(`context.json gives a hash for clause ${source!.clause}, which it does not show.`);
    expect(refused(context([shown], { packetSha256: '8'.repeat(64) }))).toThrow(
      'context.json belongs to another packet: it was edited.',
    );
    expect(refused(context([{ clause: source!.clause, shown: true }]))).toThrow(
      'context.json holds an excerpt that is not one.',
    );
  });

  test('the importer refuses a file whose context was edited, and keeps the copy of each excerpt', async () => {
    const answered = async (excerpts: unknown[]) => {
      const rendered = await renderPdf(
        packet,
        packetSha256,
        context(excerpts) as PacketContext,
        packetJson(packet),
      );
      return fillAnswers(rendered.bytes, ['A'], expert);
    };
    const edited = await answered([{ ...shown, text: `${text}, edited` }]);
    await expect(
      importAnswered(edited, { tier: 'interpreted', records: path.join(scratch, 'edited') }),
    ).rejects.toThrow('with a text that does not hash to its SHA-256');
    const imported = await importAnswered(await answered([shown]), {
      tier: 'interpreted',
      records: path.join(scratch, 'context'),
    });
    expect(imported.record.excerpts).toEqual([
      {
        clause: shown.clause,
        shown: true,
        sha256: shown.sha256,
        snapshotSha256: shown.snapshotSha256,
      },
    ]);
  });
});

test('a packet over appended copies shows the newest copy, as a renewal reads it', () => {
  const root = path.join(scratch, 'appended');
  const folder = path.join(root, 'TEST_act');
  mkdirSync(folder, { recursive: true });
  const old = 'Start: the rate is 19%. End.';
  const now = 'Start: the rate is 21%. End.';
  writeFileSync(path.join(folder, 's1.txt'), old);
  writeFileSync(path.join(folder, 's2.txt'), now);
  const item = (order: string[]) => {
    const [first] = buildPacket(reviewContext(), ['ro.micro.rate']).items;
    return {
      ...first!,
      sources: [
        {
          ...first!.sources[0]!,
          clause: 'TEST/act:x',
          source: 'TEST/act',
          status: 'located' as const,
          anchors: [{ from: 'Start:', to: 'End.' }],
          snapshots: order.map((text, index) => ({
            url: `https://example.test/s${index + 1}.txt`,
            sha256: sha256(text),
          })),
        },
      ],
    };
  };
  const retrieved: Record<string, string> = {
    [sha256(old)]: '2026-10-29',
    [sha256(now)]: '2026-12-20',
  };
  const shown = (order: string[], byDay = true) =>
    excerptsFor(
      [item(order)],
      () => 'text/plain',
      root,
      (_, sha) => (byDay ? retrieved[sha] : null),
    )[0]!;
  // S1 (19%) registered first, S2 (21%) appended: the reviewer reads S2.
  expect(shown([old, now])).toMatchObject({ shown: true, text: 'Start: the rate is 21%. End.' });
  expect(shown([old, now]).snapshotSha256).toBe(sha256(now));
  // The retrieval day decides, not the order of registration; without it, the copy registered last.
  expect(shown([now, old]).snapshotSha256).toBe(sha256(now));
  expect(shown([now, old], false).snapshotSha256).toBe(sha256(old));
});
