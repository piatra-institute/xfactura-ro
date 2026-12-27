import { describe, expect, test } from 'bun:test';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import {
  buildPacket,
  keyAnnotations,
  newestFirst,
  packetHash,
  packetJson,
  RECORD_FORMAT,
  RENEWAL_BODY_FORMAT,
  RENEWAL_FORMAT,
  renewalRecordSchema,
  reviewContext,
  reviewProblems,
  reviewQueue,
  reviewRecordSchema,
  reviewSpecs,
  type PacketItem,
  type RenewalRecord,
  type ReviewContext,
  type ReviewPacket,
  type ReviewRecord,
  type ReviewTier,
} from '../src/ro/reviews';
import { roRegister } from '../src/ro/register';
import { clause, legalSources } from '../src/ro/sources';
import { hashOf, sha256Hex } from '../src/hash';
import type { ParameterVersion, ReviewStatus } from '../src/rules';
import type { LocalDate } from '../src/time';

const recordsDirectory = path.join(import.meta.dir, '../src/ro/reviews/records');
const renewalsDirectory = path.join(import.meta.dir, '../src/ro/reviews/renewals');

/** The committed JSON files of a directory, parsed as the binding check reads them. */
function committed<T>(directory: string, parse: (value: unknown) => T): T[] {
  if (!existsSync(directory)) return [];
  return readdirSync(directory)
    .filter((name) => name.endsWith('.json'))
    .map((name) => parse(JSON.parse(readFileSync(path.join(directory, name), 'utf8'))));
}
const committedRecords = () =>
  committed(recordsDirectory, (value) => reviewRecordSchema.parse(value));
const committedRenewals = () =>
  committed(renewalsDirectory, (value) => renewalRecordSchema.parse(value));

const base = reviewContext();

/** The default register with some versions changed (status, value, clauses…). */
function changed(edits: Record<string, Partial<ParameterVersion>>) {
  const register = base.register.withVersions(
    base.register.versions.map((version) =>
      edits[version.id] ? { ...version, ...edits[version.id] } : version,
    ),
  );
  return reviewContext({ register });
}

function recordOf(
  packet: ReviewPacket,
  tier: ReviewTier,
  choices: ('A' | 'B' | 'C')[] = [],
  date = '2026-11-05',
  excerpts: ReviewRecord['excerpts'] = [],
): ReviewRecord {
  return reviewRecordSchema.parse({
    format: RECORD_FORMAT,
    packetId: packet.id,
    packetSha256: packetHash(packet),
    tier,
    reviewer: { role: 'expert contabil', name: null, ceccar: null, identityPublished: false },
    date,
    decisions: packet.items.map((item, index) => ({
      key: item.key,
      field: `q${index + 1}`,
      choice: choices[index] ?? 'A',
      ...(choices[index] === 'C' ? { text: 'altă lectură' } : {}),
    })),
    file: {
      sha256: '0'.repeat(64),
      signature: tier === 'signed' ? 'present_not_verified' : 'absent',
      coversWholeFile: tier === 'signed' ? true : null,
    },
    excerpts,
    packet,
  });
}

const STANDARD = 'ro.vat.rate/S/2025-08-01';
const signedStandard = (extra: Partial<ParameterVersion> = {}) =>
  changed({ [STANDARD]: { status: 'signed' as ReviewStatus, ...extra } });

describe('rule review binding', () => {
  test('the default register: every reviewed version is bound to a record of its tier', () => {
    // Today every version is `extracted`, so this passes without any record; it is the gate a
    // status change must pass.
    const records = committedRecords();
    expect(reviewProblems(reviewContext(), records, committedRenewals())).toEqual([]);
    expect(roRegister().versions.filter((version) => version.status !== 'extracted')).toEqual([]);
  });

  test('a signed version needs a record, and a matching record binds it', () => {
    const context = signedStandard();
    expect(reviewProblems(context, [])).toEqual([
      `${STANDARD}: signed without a signed review record`,
    ]);
    const packet = buildPacket(base, ['ro.vat.rate']);
    expect(reviewProblems(context, [recordOf(packet, 'signed')])).toEqual([]);
  });

  test('changing the value after signing voids the record and names the change', () => {
    const record = recordOf(buildPacket(base, ['ro.vat.rate']), 'signed');
    const [problem] = reviewProblems(signedStandard({ value: '22' }), [record]);
    expect(problem).toStartWith(`${STANDARD}: signed, but no review binds it:`);
    expect(problem).toContain(`${STANDARD} value "21" → "22"`);
    // The worked cases are computed again with the new value: their outcomes change too.
    expect(problem).toContain(
      'case 3 («Prestare în iulie, factură în august fără BT-72, cu 21%») engine outcome',
    );
  });

  test('changing the dates, the clauses or the spec voids it too', () => {
    const record = recordOf(buildPacket(base, ['ro.vat.rate']), 'signed');
    // A horizon moves only with a renewal (below); without one it voids the record.
    expect(
      reviewProblems(signedStandard({ reviewedThrough: '2027-12-31' as LocalDate }), [record])[0],
    ).toContain(`${STANDARD} reviewedThrough "2027-06-30" → "2027-12-31"`);
    expect(
      reviewProblems(signedStandard({ from: '2025-08-02' as LocalDate }), [record])[0],
    ).toContain(`${STANDARD} from "2025-08-01" → "2025-08-02"`);
    const fewer = signedStandard({ clauses: ['ANAF/Cod-fiscal-consolidat:art.291(1)'] });
    const clauses = reviewProblems(fewer, [record])[0]!;
    expect(clauses).toContain(`${STANDARD} clauses`);
    expect(clauses).toContain('clause ANAF/D300-12.0.0:rd.9 no longer cited');

    const spec = reviewSpecs.find((item) => item.key === 'ro.vat.rate')!;
    const rewritten = reviewContext({
      register: signedStandard().register,
      specs: new Map(
        reviewSpecs.map((item) =>
          item === spec
            ? [item.key, { ...spec, readings: { ...spec.readings, engine: 'Altă formulare.' } }]
            : [item.key, item],
        ),
      ),
    });
    expect(reviewProblems(rewritten, [record])[0]).toContain("engine's reading changed");
    const anchors = reviewContext({
      register: signedStandard().register,
      anchors: {
        ...base.anchors,
        'ANAF/Cod-fiscal-consolidat:art.291(1)': [{ from: 'x', to: 'y' }],
      },
    });
    expect(reviewProblems(anchors, [record])[0]).toContain(
      'clause ANAF/Cod-fiscal-consolidat:art.291(1) anchors changed',
    );
  });

  test('only the engine reading (A) binds; B and C do not', () => {
    const packet = buildPacket(base, ['ro.vat.rate']);
    expect(reviewProblems(signedStandard(), [recordOf(packet, 'signed', ['B'])])[0]).toContain(
      "the reviewer chose B, not the engine's reading",
    );
    expect(reviewProblems(signedStandard(), [recordOf(packet, 'signed', ['C'])])[0]).toContain(
      "the reviewer chose C («altă lectură»), not the engine's reading",
    );
  });

  test('a partner accountant raises a version to interpreted, not to signed', () => {
    const packet = buildPacket(base, ['ro.vat.rate']);
    const partner = recordOf(packet, 'interpreted');
    expect(reviewProblems(signedStandard(), [partner])).toEqual([
      `${STANDARD}: signed without a signed review record`,
    ]);
    for (const status of ['interpreted', 'cases_approved'] as const)
      expect(reviewProblems(changed({ [STANDARD]: { status } }), [partner])).toEqual([]);
    // The expert's record also covers the lower tier.
    expect(
      reviewProblems(changed({ [STANDARD]: { status: 'interpreted' } }), [
        recordOf(packet, 'signed'),
      ]),
    ).toEqual([]);
  });

  test('a record whose packet was edited is refused', () => {
    const packet = buildPacket(base, ['ro.vat.rate']);
    const record = recordOf(packet, 'signed');
    const edited = structuredClone(record);
    edited.packet.items[0]!.readings.engine = 'Altceva.';
    expect(reviewProblems(signedStandard(), [edited])).toEqual([
      `${packet.id}: the packet the record holds hashes to ${packetHash(edited.packet)}, not ${record.packetSha256}`,
      `${STANDARD}: signed without a signed review record`,
    ]);
  });

  test('in a batch, a change voids only the answer whose item changed', () => {
    const packet = buildPacket(base, ['ro.vat.rate.reduced', 'ro.micro.rate']);
    const record = recordOf(packet, 'signed');
    const reduced = 'ro.vat.rate.reduced/2025-08-01';
    const micro = 'ro.micro.rate/2026-01-01';
    const context = changed({
      [reduced]: { status: 'signed' },
      [micro]: { status: 'signed', value: '3' },
    });
    const problems = reviewProblems(context, [record]);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toStartWith(`${micro}: signed, but no review binds it:`);
    expect(problems[0]).toContain(`${micro} value "1" → "3"`);
  });

  test('the latest binding record wins over an older, voided one', () => {
    const old = recordOf(buildPacket(base, ['ro.vat.rate']), 'signed', ['A'], '2026-11-01');
    const context = signedStandard({ value: '22' });
    const fresh = recordOf(buildPacket(context, ['ro.vat.rate']), 'signed', ['A'], '2026-12-01');
    expect(reviewProblems(context, [old, fresh])).toEqual([]);
  });
});

describe('renewing a review', () => {
  // The excerpts stand in for the text cut from each copy by its anchors: the hash is what the
  // review recorded, and what a renewal finds again (scripts/rules/renewal.ts cuts them).
  const packet = buildPacket(base, ['ro.vat.rate']);
  const [item] = packet.items;
  const excerptOf = (id: string) => `excerpt of ${id}: the standard rate is 21%`;
  const hash = (id: string) => sha256Hex(excerptOf(id));
  const shownIn = (entry: PacketItem) =>
    entry.sources.map((source) => ({
      clause: source.clause,
      shown: true,
      sha256: hash(source.clause),
    }));
  const reviewed = recordOf(packet, 'signed', ['A'], '2026-11-05', shownIn(item!));
  /** The copy the review saw, still registered. */
  const seen = (entry: PacketItem, id: string) =>
    entry.sources.find((source) => source.clause === id)!.snapshots[0]!.sha256;
  const CODE = 'ANAF/Cod-fiscal-consolidat';
  const ART = `${CODE}:art.291(1)`;
  const newCopy = sha256Hex('the consolidated code, as fetched in December');
  const laterCopy = sha256Hex('the consolidated code, as fetched in June');
  const FETCHED = '2026-12-20';
  const short = (sha: string) => sha.slice(0, 12);

  /** Today's copies: each registered copy fetched again with the same bytes (unless `fetched` is
   * `'as registered'` or null; a list of days is the copy's history, the last day its
   * `retrievedOn`), and for the consolidated code a new copy that replaces the old one or is
   * appended after it, optionally with the title naming the new consolidation. */
  function copies(
    context: ReviewContext,
    options: {
      fetched?: string | null | 'as registered' | readonly string[];
      code?: 'replace' | 'append' | 'append twice';
      title?: string;
      /** Every copy registered again under another URL, its bytes unchanged. */
      moved?: boolean;
      /** The day the code's new copy was retrieved (by default FETCHED). */
      addedOn?: string;
    } = {},
  ) {
    return reviewContext({
      ...context,
      source: (id) => {
        const source = legalSources.find((entry) => entry.id === id);
        if (!source) return source;
        const again = (
          options.fetched === 'as registered'
            ? source.snapshots
            : source.snapshots.map((copy) =>
                Array.isArray(options.fetched)
                  ? { ...copy, retrievedOn: options.fetched.at(-1)!, retrievals: options.fetched }
                  : {
                      ...copy,
                      retrievedOn:
                        options.fetched === undefined
                          ? FETCHED
                          : (options.fetched as string | null),
                    },
              )
        ).map((copy) => (options.moved ? { ...copy, url: `${copy.url}?moved` } : copy));
        if (id !== CODE || !options.code) return { ...source, snapshots: again };
        const added = {
          ...source.snapshots[0]!,
          sha256: newCopy,
          retrievedOn: options.addedOn ?? FETCHED,
        };
        const later = { ...source.snapshots[0]!, sha256: laterCopy, retrievedOn: '2027-06-15' };
        return {
          ...source,
          ...(options.title ? { title: options.title } : {}),
          snapshots:
            options.code === 'replace'
              ? [added]
              : options.code === 'append'
                ? [...source.snapshots, added]
                : [...source.snapshots, added, later],
        };
      },
    });
  }
  /** Reads the code's clauses in the new copy, the others in the copy the review saw. */
  const inNewCopy = (id: string, source: string) => (source === CODE ? newCopy : seen(item!, id));

  function renewalOf(
    horizons: { version: string; from: string; to: string }[],
    options: {
      tier?: ReviewTier;
      date?: string;
      of?: PacketItem;
      excerpt?: (id: string) => string;
      snapshot?: (id: string, source: string) => string;
      skip?: string;
    } = {},
  ): RenewalRecord {
    const tier = options.tier ?? 'signed';
    const of = options.of ?? item!;
    const body = {
      format: RENEWAL_BODY_FORMAT,
      horizons,
      excerpts: of.sources
        .filter((source) => source.clause !== options.skip)
        .map((source) => ({
          clause: source.clause,
          snapshot: options.snapshot?.(source.clause, source.source) ?? seen(of, source.clause),
          sha256: sha256Hex((options.excerpt ?? excerptOf)(source.clause)),
        })),
    };
    return renewalRecordSchema.parse({
      format: RENEWAL_FORMAT,
      bodySha256: hashOf(body),
      tier,
      reviewer: { role: 'expert contabil', name: null, ceccar: null, identityPublished: false },
      date: options.date ?? '2026-12-30',
      file: {
        sha256: '1'.repeat(64),
        signature: tier === 'signed' ? 'present_not_verified' : 'absent',
        coversWholeFile: tier === 'signed' ? true : null,
      },
      body,
    });
  }
  const toDecember = {
    version: STANDARD,
    from: '2027-06-30' as LocalDate,
    to: '2027-12-31' as LocalDate,
  };
  const extended = (extra: Partial<ParameterVersion> = {}) =>
    signedStandard({ reviewedThrough: '2027-12-31' as LocalDate, ...extra });

  test('extending a horizon over unchanged text keeps the status', () => {
    expect(reviewProblems(copies(extended()), [reviewed], [renewalOf([toDecember])])).toEqual([]);
    // Without the renewal, the extension voids the record, as before.
    const [problem] = reviewProblems(copies(extended()), [reviewed]);
    expect(problem).toStartWith(`${STANDARD}: signed, but no review binds it:`);
    expect(problem).toContain(
      `${STANDARD} reviewedThrough "2027-06-30" → "2027-12-31": no renewal carries it there`,
    );
  });

  test('a horizon renewal reads copies registered today and fetched since the review', () => {
    const renewal = [renewalOf([toDecember])];
    // As registered, the copies were retrieved before the review: reading them again proves
    // nothing about the text since.
    const [old] = reviewProblems(
      copies(extended(), { fetched: 'as registered' }),
      [reviewed],
      renewal,
    );
    expect(old).toContain(`${STANDARD} reviewedThrough "2027-06-30" → "2027-12-31"`);
    expect(old).toContain(
      `clause ${ART} was read in snapshot ${short(seen(item!, ART))}, retrieved on 2026-10-29, before the review of 2026-11-05`,
    );
    const [unknown] = reviewProblems(copies(extended(), { fetched: null }), [reviewed], renewal);
    expect(unknown).toContain(`retrieved on no recorded day, before the review of 2026-11-05`);
    // A copy nobody registered is no evidence at all.
    const [nowhere] = reviewProblems(
      copies(extended()),
      [reviewed],
      [renewalOf([toDecember], { snapshot: () => 'f'.repeat(64) })],
    );
    expect(nowhere).toContain(
      `clause ${ART} was read in snapshot ${'f'.repeat(12)}, not registered today`,
    );
  });

  test('a copy added since the review, with the excerpt unchanged, keeps it', () => {
    for (const code of ['replace', 'append'] as const) {
      const context = copies(extended(), { code });
      expect(
        reviewProblems(context, [reviewed], [renewalOf([toDecember], { snapshot: inNewCopy })]),
      ).toEqual([]);
      // A new copy alone (no horizon moved) needs a renewal that read it.
      const pinned = copies(signedStandard(), { code });
      expect(reviewProblems(pinned, [reviewed], [renewalOf([], { snapshot: inNewCopy })])).toEqual(
        [],
      );
      const [unread] = reviewProblems(pinned, [reviewed]);
      expect(unread).toContain(
        `clause ${ART} snapshots changed: no renewal found its excerpt unchanged in the newest copy added since the review (${short(newCopy)})`,
      );
    }
    // The consolidated code's title names its consolidation: it changes with the new copy.
    const retitled = copies(extended(), { code: 'replace', title: 'Codul fiscal, 2027' });
    expect(
      reviewProblems(retitled, [reviewed], [renewalOf([toDecember], { snapshot: inNewCopy })]),
    ).toEqual([]);
    // Without a new copy, a changed title is a change to what the reviewer saw.
    const titleOnly = reviewContext({
      ...copies(extended()),
      source: (id) => {
        const source = copies(extended()).source(id);
        return source && id === CODE ? { ...source, title: 'Codul fiscal, 2027' } : source;
      },
    });
    expect(reviewProblems(titleOnly, [reviewed], [renewalOf([toDecember])])[0]).toContain(
      `clause ${ART} title changed`,
    );
  });

  test('appending a copy: a renewal that read the old copy proves nothing about the new one', () => {
    const appended = copies(signedStandard(), { code: 'append' });
    const [old] = reviewProblems(appended, [reviewed], [renewalOf([])]);
    expect(old).toContain(`clause ${ART} snapshots changed`);
    expect(old).toContain(
      `renewal of 2026-12-30: clause ${ART} was read in snapshot ${short(seen(item!, ART))}, not the newest copy added since the review`,
    );
    // The appended copy changed a word: read where it should be, the excerpt differs.
    const reworded = (id: string) =>
      id === ART ? excerptOf(id).replace('standard', 'reduced') : excerptOf(id);
    const [changedWord] = reviewProblems(
      appended,
      [reviewed],
      [renewalOf([], { snapshot: inNewCopy, excerpt: reworded })],
    );
    expect(changedWord).toContain(`clause ${ART} excerpt`);
    expect(changedWord).toContain('is not the reviewed');
    // A copy removed adds nothing to recheck in.
    const removed = reviewContext({
      ...signedStandard(),
      source: (id) => {
        const source = legalSources.find((entry) => entry.id === id);
        return source && id === CODE ? { ...source, snapshots: [] } : source;
      },
    });
    expect(reviewProblems(removed, [reviewed], [renewalOf([])])[0]).toContain(
      `clause ${ART} snapshots changed: no copy was added since the review to recheck it in`,
    );
  });

  test('a renewal that only follows a new copy read it by its own date', () => {
    // Dated 2026-12-30, the renewal names a copy first retrieved on 2027-01-05: it cannot have
    // read it, and nothing else covers the new copy.
    const renewal = renewalOf([], { snapshot: inNewCopy });
    const late = copies(signedStandard(), { code: 'append', addedOn: '2027-01-05' });
    const [problem] = reviewProblems(late, [reviewed], [renewal]);
    expect(problem).toContain(
      `clause ${ART} snapshots changed: no renewal found its excerpt unchanged in the newest copy added since the review (${short(newCopy)})`,
    );
    expect(problem).toContain(
      `renewal of 2026-12-30: clause ${ART} was read in snapshot ${short(newCopy)}, first retrieved on 2027-01-05, after the renewal of 2026-12-30`,
    );
    // A copy retrieved before the review shows nothing since it.
    const [early] = reviewProblems(
      copies(signedStandard(), { code: 'append', addedOn: '2026-10-01' }),
      [reviewed],
      [renewal],
    );
    expect(early).toContain(
      `renewal of 2026-12-30: clause ${ART} was read in snapshot ${short(newCopy)}, retrieved on 2026-10-01, before the review of 2026-11-05`,
    );
    // Retrieved by the renewal's day, or renewed after the retrieval: covered.
    expect(
      reviewProblems(
        copies(signedStandard(), { code: 'append', addedOn: '2026-12-30' }),
        [reviewed],
        [renewal],
      ),
    ).toEqual([]);
    expect(
      reviewProblems(
        late,
        [reviewed],
        [renewalOf([], { snapshot: inNewCopy, date: '2027-01-05' })],
      ),
    ).toEqual([]);
  });

  test('appending twice: the renewal that read the first new copy says nothing about the second', () => {
    const once = copies(signedStandard(), { code: 'append' });
    const first = renewalOf([], { snapshot: inNewCopy });
    expect(reviewProblems(once, [reviewed], [first])).toEqual([]);
    // A second copy, fetched in June, may carry a changed word: only a renewal that read it counts.
    const twice = copies(signedStandard(), { code: 'append twice' });
    const [problem] = reviewProblems(twice, [reviewed], [first]);
    expect(problem).toContain(
      `clause ${ART} snapshots changed: no renewal found its excerpt unchanged in the newest copy added since the review (${short(laterCopy)})`,
    );
    expect(problem).toContain(
      `renewal of 2026-12-30: clause ${ART} was read in snapshot ${short(newCopy)}, not the newest copy added since the review`,
    );
    const inJune = (id: string, source: string) => (source === CODE ? laterCopy : seen(item!, id));
    expect(
      reviewProblems(
        twice,
        [reviewed],
        [first, renewalOf([], { snapshot: inJune, date: '2027-06-20' })],
      ),
    ).toEqual([]);
  });

  test('copies newest first: the latest retrieval, then the later registration, none last', () => {
    const order = newestFirst([
      { name: 'a', retrievedOn: '2026-12-20' },
      { name: 'b', retrievedOn: null },
      { name: 'c', retrievedOn: '2026-12-20' },
      { name: 'd', retrievedOn: '2027-01-04' },
    ]);
    expect(order.map((copy) => copy.name)).toEqual(['d', 'c', 'a', 'b']);
  });

  test('the same bytes registered under a moved URL are the same copy', () => {
    expect(reviewProblems(copies(signedStandard(), { moved: true }), [reviewed])).toEqual([]);
    expect(
      reviewProblems(copies(extended(), { moved: true }), [reviewed], [renewalOf([toDecember])]),
    ).toEqual([]);
    // With another change beside it, the moved URL is not named among the differences.
    const [value] = reviewProblems(copies(extended({ value: '22' }), { moved: true }), [reviewed]);
    expect(value).toContain(`${STANDARD} value "21" → "22"`);
    expect(value).not.toContain('snapshots changed');
  });

  test('one changed word in the excerpt changes its hash and voids it', () => {
    const changedWord = (id: string) =>
      id === ART ? excerptOf(id).replace('standard', 'reduced') : excerptOf(id);
    const renewal = renewalOf([toDecember], { excerpt: changedWord });
    const [problem] = reviewProblems(copies(extended()), [reviewed], [renewal]);
    expect(problem).toContain(`${STANDARD} reviewedThrough "2027-06-30" → "2027-12-31"`);
    expect(problem).toContain(
      `renewal of 2026-12-30: clause ${ART} excerpt ${short(sha256Hex(changedWord(ART)))} is not the reviewed ${short(hash(ART))}`,
    );
  });

  test('a renewal that leaves out one clause the review showed renews nothing', () => {
    const [problem] = reviewProblems(
      copies(extended()),
      [reviewed],
      [renewalOf([toDecember], { skip: ART })],
    );
    expect(problem).toContain(`renewal of 2026-12-30: it does not recheck clause ${ART}`);
  });

  test('a changed value, scope, interval or reading voids it, renewed or not', () => {
    const renewal = [renewalOf([toDecember])];
    const value = reviewProblems(copies(extended({ value: '22' })), [reviewed], renewal)[0]!;
    expect(value).toContain(`${STANDARD} value "21" → "22"`);
    // Moved out of scope S, the version no longer serves the worked cases at all.
    const scope = reviewProblems(
      copies(extended({ scope: { category: 'Z' } })),
      [reviewed],
      renewal,
    )[0]!;
    expect(scope).toStartWith(`${STANDARD}: signed, but no review binds it:`);
    expect(scope).toContain('cannot regenerate ro.vat.rate');
    // Another version of the reviewed item, moved to another scope, is named.
    const other = 'ro.vat.rate/O/2024-01-01';
    const withOther = (edit: Partial<ParameterVersion>) =>
      copies(
        reviewContext({
          register: extended().register.withVersions(
            extended().register.versions.map((version) =>
              version.id === other ? { ...version, ...edit } : version,
            ),
          ),
        }),
      );
    expect(
      reviewProblems(withOther({ scope: { category: 'Z' } }), [reviewed], renewal)[0],
    ).toContain(`${other} scope {"category":"O"} → {"category":"Z"}`);
    // A value no worked case reads is still judged: its change alone voids the review.
    const [quiet] = reviewProblems(withOther({ value: '5' }), [reviewed], renewal);
    expect(quiet).toContain(`${other} value "0" → "5"`);
    expect(quiet).not.toContain('case ');
    const interval = reviewProblems(
      copies(extended({ from: '2025-08-02' as LocalDate })),
      [reviewed],
      renewal,
    )[0]!;
    expect(interval).toContain(`${STANDARD} from "2025-08-01" → "2025-08-02"`);
    const spec = reviewSpecs.find((entry) => entry.key === 'ro.vat.rate')!;
    const reading = reviewContext({
      ...copies(extended()),
      specs: new Map(
        reviewSpecs.map((entry) =>
          entry === spec
            ? [entry.key, { ...spec, readings: { ...spec.readings, engine: 'Altă formulare.' } }]
            : [entry.key, entry],
        ),
      ),
    });
    expect(reviewProblems(reading, [reviewed], renewal)[0]).toContain("engine's reading changed");
    // Anchors decide what the excerpt is: they are not renewed either.
    const anchors = reviewContext({
      ...copies(extended()),
      anchors: { ...base.anchors, [ART]: [{ from: 'x', to: 'y' }] },
    });
    expect(reviewProblems(anchors, [reviewed], renewal)[0]).toContain(
      `clause ${ART} anchors changed`,
    );
  });

  test('horizons chain from renewal to renewal, in order, and stop where the last one stopped', () => {
    const next = { version: STANDARD, from: '2027-12-31', to: '2028-06-30' };
    const both = [renewalOf([toDecember]), renewalOf([next], { date: '2027-06-20' })];
    // Each step reads copies fetched since the step before: here, fetched in December for the
    // first, and again in June for the second.
    const june = copies(signedStandard({ reviewedThrough: '2028-06-30' as LocalDate }), {
      fetched: [FETCHED, '2027-06-01'],
    });
    expect(reviewProblems(june, [reviewed], both)).toEqual([]);
    // Each step reads a copy at its last retrieval by the step's own date: kept without its
    // history, the June fetch alone makes the December renewal read a copy it could not have.
    const forgotten = copies(signedStandard({ reviewedThrough: '2028-06-30' as LocalDate }), {
      fetched: '2027-06-01',
    });
    const [lost] = reviewProblems(forgotten, [reviewed], both);
    expect(lost).toContain(
      `${STANDARD} reviewedThrough "2027-06-30" → "2028-06-30": no renewal carries it there`,
    );
    expect(lost).toContain('renewal of 2026-12-30: clause ');
    expect(lost).toContain(
      `clause ${ART} was read in snapshot ${short(seen(item!, ART))}, first retrieved on 2027-06-01, after the renewal of 2026-12-30`,
    );
    // The second renewal reading the copies the first one read, fetched before it, renews nothing.
    const reread = copies(signedStandard({ reviewedThrough: '2028-06-30' as LocalDate }));
    const [same] = reviewProblems(reread, [reviewed], both);
    expect(same).toContain(
      `${STANDARD} reviewedThrough "2027-06-30" → "2028-06-30": no renewal carries it there`,
    );
    expect(same).toContain(
      `renewal of 2027-06-20: it read a copy retrieved on ${FETCHED}, before the renewal of 2026-12-30 it extends`,
    );
    // Fetched again for one act only: the copies of the others are still last year's.
    const partly = reviewContext({
      ...june,
      source: (id) => {
        const source = june.source(id);
        return source && id !== CODE
          ? {
              ...source,
              snapshots: source.snapshots.map((c) => ({
                ...c,
                retrievedOn: FETCHED,
                retrievals: [FETCHED],
              })),
            }
          : source;
      },
    });
    expect(reviewProblems(partly, [reviewed], both)[0]).toContain(
      `renewal of 2027-06-20: it read a copy retrieved on ${FETCHED}, before the renewal of 2026-12-30 it extends`,
    );
    expect(reviewProblems(june, [reviewed], [both[1]!])[0]).toContain(
      `${STANDARD} reviewedThrough "2027-06-30" → "2028-06-30": no renewal carries it there`,
    );
    // The second step cannot be older than the step that made its start, even over copies
    // fetched again after both.
    const backwards = [
      renewalOf([toDecember], { date: '2027-06-20' }),
      renewalOf([next], { date: '2027-01-10' }),
    ];
    const july = copies(signedStandard({ reviewedThrough: '2028-06-30' as LocalDate }), {
      fetched: '2027-07-01',
    });
    expect(reviewProblems(july, [reviewed], backwards)[0]).toContain(
      `${STANDARD} reviewedThrough "2027-06-30" → "2028-06-30": no renewal carries it there`,
    );
    // The register states the horizon a reviewer renewed to, not a day in between.
    const september = copies(signedStandard({ reviewedThrough: '2027-09-30' as LocalDate }), {
      fetched: '2027-06-01',
    });
    expect(reviewProblems(september, [reviewed], both)[0]).toContain(
      `${STANDARD} reviewedThrough "2027-06-30" → "2027-09-30": no renewal carries it there`,
    );
    const earlier = copies(signedStandard({ reviewedThrough: '2027-03-31' as LocalDate }));
    expect(reviewProblems(earlier, [reviewed], both)[0]).toContain(
      `${STANDARD} reviewedThrough "2027-06-30" → "2027-03-31": a shorter horizon is a change no renewal makes`,
    );
  });

  test('a version with a fixed end, or with no horizon, is not renewed by a horizon', () => {
    // A fixed interval that also records a horizon: the draft never offers it, and the check agrees.
    const FIXED = 'ro.deadline.S1003/2025-01-01';
    const fixedPacket = buildPacket(base, ['ro.deadline.S1003']);
    const [fixedItem] = fixedPacket.items;
    expect(fixedItem!.versions.find((version) => version.id === FIXED)).toMatchObject({
      to: '2025-12-31',
      reviewedThrough: '2026-12-31',
    });
    const fixedRecord = recordOf(fixedPacket, 'signed', ['A'], '2026-11-05', shownIn(fixedItem!));
    const [fixed] = reviewProblems(
      copies(
        changed({ [FIXED]: { status: 'signed', reviewedThrough: '2027-12-31' as LocalDate } }),
      ),
      [fixedRecord],
      [renewalOf([{ version: FIXED, from: '2026-12-31', to: '2027-12-31' }], { of: fixedItem! })],
    );
    expect(fixed).toContain(
      `${FIXED} reviewedThrough "2026-12-31" → "2027-12-31": a version with a fixed end changes through a new version, not a renewal`,
    );
    // A version that had no horizon has none to extend.
    const CLOSED = 'ro.vat.rate/S/2024-01-01';
    const [none] = reviewProblems(
      copies(
        changed({ [CLOSED]: { status: 'signed', reviewedThrough: '2025-07-31' as LocalDate } }),
      ),
      [reviewed],
      [renewalOf([])],
    );
    expect(none).toContain(
      `${CLOSED} reviewedThrough null → "2025-07-31": no reviewed horizon to extend`,
    );
  });

  test("a renewal below the status's tier, or older than the review, renews nothing", () => {
    const [partner] = reviewProblems(
      copies(extended()),
      [reviewed],
      [renewalOf([toDecember], { tier: 'interpreted' })],
    );
    expect(partner).toContain('renewal of 2026-12-30 is interpreted, below a signed review');
    // A partner's renewal does keep an interpreted status.
    expect(
      reviewProblems(
        copies(
          changed({
            [STANDARD]: { status: 'interpreted', reviewedThrough: '2027-12-31' as LocalDate },
          }),
        ),
        [recordOf(packet, 'interpreted', ['A'], '2026-11-05', shownIn(item!))],
        [renewalOf([toDecember], { tier: 'interpreted' })],
      ),
    ).toEqual([]);
    const [older] = reviewProblems(
      copies(extended()),
      [reviewed],
      [renewalOf([toDecember], { date: '2026-11-01' })],
    );
    expect(older).toContain('renewal of 2026-11-01 is older than the review');
  });

  test('a review that showed no excerpt cannot be renewed: there is no hash to compare', () => {
    const unseen = recordOf(packet, 'signed');
    const [problem] = reviewProblems(copies(extended()), [unseen], [renewalOf([toDecember])]);
    expect(problem).toContain('the review showed no excerpt of');
    expect(problem).toContain(`${STANDARD} reviewedThrough "2027-06-30" → "2027-12-31"`);
    // Nor can it follow a new copy, whatever the renewal read there.
    const [repin] = reviewProblems(
      copies(signedStandard(), { code: 'replace' }),
      [unseen],
      [renewalOf([], { snapshot: inNewCopy })],
    );
    expect(repin).toContain(`clause ${ART} snapshots changed: the review showed no excerpt of it`);
  });

  test('a renewal raises nothing: a status still needs a record, and extracted needs none', () => {
    expect(reviewProblems(copies(extended()), [], [renewalOf([toDecember])])).toEqual([
      `${STANDARD}: signed without a signed review record`,
    ]);
    const plain = changed({ [STANDARD]: { reviewedThrough: '2027-12-31' as LocalDate } });
    expect(reviewProblems(plain, [], [renewalOf([toDecember])])).toEqual([]);
  });

  test('a renewal whose body was edited after signing is refused', () => {
    const renewal = renewalOf([toDecember]);
    const edited = {
      ...renewal,
      body: { ...renewal.body, horizons: [{ ...toDecember, to: '2027-11-30' as LocalDate }] },
    };
    const problems = reviewProblems(
      copies(signedStandard({ reviewedThrough: '2027-11-30' as LocalDate })),
      [reviewed],
      [edited],
    );
    expect(problems[0]).toBe(
      `renewal of 2026-12-30: the body it holds hashes to ${hashOf(edited.body)}, not ${renewal.bodySha256}`,
    );
    expect(problems[1]).toStartWith(`${STANDARD}: signed, but no review binds it:`);
  });

  test('a renewal record: a later horizon within a year of its date, one excerpt per clause, the evidence of its tier', () => {
    const renewal = renewalOf([toDecember]);
    const parse = (value: unknown) => renewalRecordSchema.safeParse(value).success;
    const withBody = (body: Partial<RenewalRecord['body']>) => ({
      ...renewal,
      body: { ...renewal.body, ...body },
    });
    expect(parse(renewal)).toBe(true);
    expect(parse(withBody({ horizons: [{ ...toDecember, to: '2027-06-30' as LocalDate }] }))).toBe(
      false,
    );
    expect(parse(withBody({ horizons: [toDecember, toDecember] }))).toBe(false);
    expect(
      parse(withBody({ excerpts: [...renewal.body.excerpts, renewal.body.excerpts[0]!] })),
    ).toBe(false);
    expect(parse(withBody({ excerpts: [] }))).toBe(false);
    expect(parse({ ...renewal, file: { ...renewal.file, signature: 'absent' } })).toBe(false);
    expect(
      parse({
        ...renewal,
        reviewer: { role: 'expert contabil', name: 'Nume', ceccar: null, identityPublished: true },
      }),
    ).toBe(false);
    // Signed on 30 December 2026, a renewal reaches 31 December 2027 at the latest.
    const far = renewalRecordSchema.safeParse(
      withBody({ horizons: [{ ...toDecember, to: '2028-01-31' as LocalDate }] }),
    );
    expect(far.success).toBe(false);
    expect(far.error?.issues.map((issue) => issue.message)).toContain(
      `${STANDARD}: a renewal of 2026-12-30 extends no further than 2027-12-31`,
    );
  });

  test('a review record shows each clause once, and may name the copy each excerpt came from', () => {
    const duplicate = { ...reviewed, excerpts: [...reviewed.excerpts, reviewed.excerpts[0]!] };
    expect(reviewRecordSchema.safeParse(duplicate).error?.issues[0]?.message).toBe(
      'a clause appears twice in the excerpts',
    );
    const named = {
      ...reviewed,
      excerpts: reviewed.excerpts.map((excerpt) => ({
        ...excerpt,
        snapshotSha256: seen(item!, excerpt.clause),
      })),
    };
    expect(reviewRecordSchema.safeParse(named).success).toBe(true);
  });
});

describe('review packets', () => {
  test('the packet hash is the SHA-256 of its canonical JSON, and depends on nothing else', () => {
    const first = buildPacket(base, ['ro.vat.rate', 'ro.micro.rate']);
    const again = buildPacket(reviewContext(), ['ro.vat.rate', 'ro.micro.rate']);
    expect(packetHash(again)).toBe(packetHash(first));
    expect(sha256Hex(packetJson(first))).toBe(packetHash(first));
    expect(first.id).toMatch(/^RP-[a-f0-9]{12}$/);
    // Status is not part of a packet: raising it after the review must not change the hash.
    const raised = buildPacket(signedStandard(), ['ro.vat.rate', 'ro.micro.rate']);
    expect(packetHash(raised)).toBe(packetHash(first));
  });

  test('a key without a spec is refused, never invented', () => {
    expect(() => buildPacket(base, ['ro.vat.cash.ceiling'])).toThrow(
      'No review spec for ro.vat.cash.ceiling',
    );
  });

  test('every spec: a defined key, three to five cases, readings and anchored located clauses', () => {
    for (const spec of reviewSpecs) {
      expect(base.register.keys()).toContain(spec.key);
      expect(spec.cases.length).toBeGreaterThanOrEqual(3);
      expect(spec.cases.length).toBeLessThanOrEqual(5);
      const [item] = buildPacket(base, [spec.key]).items;
      expect(item!.readings.engine).not.toBe(item!.readings.alternative);
      // At least one case where the readings give different outcomes: otherwise the question
      // has no consequence the reviewer can see.
      expect(
        item!.cases.some(
          (entry) => JSON.stringify(entry.engine) !== JSON.stringify(entry.alternative),
        ),
      ).toBe(true);
      const unanchored = item!.sources
        .filter((source) => clause(source.clause)?.status === 'located' && !source.anchors)
        .map((source) => source.clause);
      expect(unanchored).toEqual([]);
    }
  });

  test('worked cases come from the engine: the VAT rate cases', () => {
    const [item] = buildPacket(base, ['ro.vat.rate']).items;
    expect(item!.cases.map((entry) => [entry.engine.summary, entry.alternative.summary])).toEqual([
      // BT-72 gives the supply's date: July's rate and July's VAT period.
      [
        'Propus: TVA colectată 190,00 lei (S-19), perioada TVA 2025-07',
        'Propus: TVA colectată 190,00 lei (S-19), perioada TVA 2025-07',
      ],
      ['Blocat: VAT_RATE', 'Blocat: VAT_RATE'],
      [
        'Propus: TVA colectată 210,00 lei (S-21), perioada TVA 2025-08',
        'Propus: TVA colectată 210,00 lei (S-21), perioada TVA 2025-08',
      ],
      // Only the invoiced period (BG-14): the readings differ.
      ['Blocat: VAT_RATE', 'Propus: TVA colectată 190,00 lei (S-19), perioada TVA 2025-07'],
      [
        'Propus: TVA colectată 190,00 lei (S-19), perioada TVA 2025-07',
        'Propus: TVA colectată 190,00 lei (S-19), perioada TVA 2025-07',
      ],
    ]);
    const codes = (lines: string[]) =>
      lines.flatMap((line) => line.match(/^(?:Blocare|De confirmat) (\w+):/)?.[1] ?? []);
    expect(item!.cases.map((entry) => codes(entry.engine.lines))).toEqual([
      [],
      ['VAT_RATE', 'SUPPLY_DATE_ASSUMED'],
      ['SUPPLY_DATE_ASSUMED'],
      ['VAT_RATE', 'SUPPLY_DATE_ASSUMED'],
      ['RATE_REGULARIZATION'],
    ]);
  });

  test('worked cases come from the engine: the vehicle cases', () => {
    const [item] = buildPacket(base, ['ro.vat.deduction.limited']).items;
    expect(item!.cases.map((entry) => [entry.engine.summary, entry.alternative.summary])).toEqual([
      // Mixed use: half of 315,00 lei.
      [
        'Propus: TVA dedusă 157,50 lei din 315,00 lei (S-21)',
        'Propus: TVA dedusă 157,50 lei din 315,00 lei (S-21)',
      ],
      [
        'Propus: TVA dedusă 105,00 lei din 105,00 lei (S-21)',
        'Propus: TVA dedusă 105,00 lei din 105,00 lei (S-21)',
      ],
      // A fuel card for several cars, not split: the readings differ.
      [
        'Propus: TVA dedusă 126,00 lei din 252,00 lei (S-21)',
        'Propus: TVA dedusă 252,00 lei din 252,00 lei (S-21)',
      ],
      [
        'Propus: TVA dedusă 21.000,00 lei din 21.000,00 lei (S-21)',
        'Propus: TVA dedusă 21.000,00 lei din 21.000,00 lei (S-21)',
      ],
      [
        'Propus: TVA dedusă 168,00 lei din 168,00 lei (S-21)',
        'Propus: TVA dedusă 168,00 lei din 168,00 lei (S-21)',
      ],
    ]);
    const codes = (lines: string[]) =>
      lines.flatMap((line) => line.match(/^(?:Blocare|De confirmat) (\w+):/)?.[1] ?? []);
    expect(item!.cases.map((entry) => codes(entry.engine.lines))).toEqual([
      [],
      [],
      ['VEHICLE_UNNAMED'],
      [],
      [],
    ]);
    expect(item!.cases[0]!.engine.lines).toContain(
      'Parametru ro.vat.deduction.limited/2016-01-01 = "50"',
    );
  });

  test('worked cases come from the engine: the micro limit and rate cases', () => {
    const [limit, rate] = buildPacket(base, ['ro.micro.revenue_limit_eur', 'ro.micro.rate']).items;
    expect(limit!.cases[2]!.engine.summary).toBe(
      'Propus: impozit 2.000,00 lei pe baza de 200.000,00 lei (cota 1%)',
    );
    expect(limit!.cases[2]!.alternative.summary).toBe('Blocat: MICRO_LIMIT');
    expect(limit!.cases[4]!.engine.summary).toStartWith('Propus:');
    expect(limit!.cases[2]!.engine.lines[0]).toStartWith('De confirmat MICRO_LIMIT_READING:');
    expect(limit!.cases[1]!.engine.summary).toBe('Blocat: MICRO_LIMIT');
    expect(limit!.cases[3]!.engine.summary).toBe(limit!.cases[3]!.alternative.summary);
    // Only the tax is rounded to whole lei (OUG nr. 59/2005 art. 1 alin. (1)).
    expect(rate!.cases[1]!.engine.summary).toBe(
      'Propus: impozit 249,00 lei pe baza de 24.949,60 lei (cota 1%)',
    );
    expect(rate!.cases[1]!.alternative.summary).toBe(
      'Calculat: impozit 250,00 lei pe baza de 24.950,00 lei (cota 1%)',
    );
    expect(rate!.cases[1]!.engine.lines).toContain(
      'Parametru ro.declaration.rounding/2016-01-01 = "half_up_leu"',
    );
    expect(rate!.cases[3]!.engine.summary).toBe('Blocat: RULE_GAP');
  });
});

describe('review queue', () => {
  test('ranks the annotated parameters and batches mechanical rows by act', () => {
    const { packets, missing, rows } = reviewQueue(base, '2026-10-30' as LocalDate);
    expect(rows).toHaveLength(base.register.keys().length);
    expect(packets.map((packet) => [packet.kind, packet.keys])).toEqual([
      ['mechanical', ['ro.vat.rate.reduced', 'ro.fx.adjustment.vat', 'ro.micro.rate']],
      ['interpretation', ['ro.dividend.tax_rate']],
      ['interpretation', ['ro.taxaccount.distribution']],
      ['interpretation', ['ro.vat.simplified_invoice.limit_eur']],
      ['interpretation', ['ro.rent.tax_rate']],
      ['interpretation', ['ro.efactura.b2c']],
      ['interpretation', ['ro.nonresident.tax_rate']],
      ['interpretation', ['ro.payroll.mandate.deduction']],
      ['interpretation', ['ro.payroll.voucher.limits']],
      ['interpretation', ['ro.sick.codes']],
      ['interpretation', ['ro.vat.deduction.limited']],
      ['interpretation', ['ro.vat.exemption.threshold']],
      ['interpretation', ['ro.nonresident.certificate_days']],
      ['interpretation', ['ro.vat.rate']],
      ['interpretation', ['ro.ip.tax_rate']],
      ['interpretation', ['ro.production.coefficient']],
      ['interpretation', ['ro.stock.methods']],
      ['interpretation', ['ro.stock.returns']],
      ['interpretation', ['ro.vat.capital_goods.minimum']],
      ['interpretation', ['ro.vat.distance.threshold']],
      ['interpretation', ['ro.vat.intra_eu.vies']],
      ['interpretation', ['ro.vat.prorata']],
      ['interpretation', ['ro.deadline.D112.quarterly']],
      ['interpretation', ['ro.profit.legal_reserve']],
      ['interpretation', ['ro.d406.late_purchases']],
      ['interpretation', ['ro.payroll.quarterly']],
      ['interpretation', ['ro.production.accounts']],
      ['interpretation', ['ro.production.costing']],
      ['interpretation', ['ro.retail.zreport']],
      ['interpretation', ['ro.sick.accident']],
      ['interpretation', ['ro.stock.retail.coefficient']],
      ['interpretation', ['ro.taxaccount.advance']],
      ['interpretation', ['ro.vat.capital_goods']],
      ['interpretation', ['ro.vat.flat_rate.agriculture']],
      ['interpretation', ['ro.vat.intra_eu.transport']],
      ['interpretation', ['ro.vat.registration.annualized']],
      ['interpretation', ['ro.vat.reverse_charge.domestic']],
      ['interpretation', ['ro.vat.special.payable_account']],
      ['interpretation', ['ro.vat.stock_adjustment']],
      ['interpretation', ['ro.micro.revenue_limit_eur']],
      ['interpretation', ['ro.garnishment.limits']],
      ['interpretation', ['ro.payroll.correction.retroactive']],
      ['interpretation', ['ro.vat.late_registration']],
      ['interpretation', ['ro.vat.margin.goods']],
      ['interpretation', ['ro.vat.margin.travel']],
      ['interpretation', ['ro.d406.start']],
      ['interpretation', ['ro.deadline.S1003']],
      ['interpretation', ['ro.impairment.accounts']],
      ['interpretation', ['ro.profit.sponsorship']],
      ['interpretation', ['ro.vat.oss.return']],
      ['interpretation', ['ro.micro.linked']],
      ['interpretation', ['ro.profit.loss_carryforward']],
      ['interpretation', ['ro.provisions.accounts']],
      ['interpretation', ['ro.vat.oss.declarations']],
      ['interpretation', ['ro.vat.oss.payable_account']],
      ['interpretation', ['ro.deadline.D406.assets']],
      ['interpretation', ['ro.profit.social_limit']],
      ['interpretation', ['ro.size.thresholds']],
      ['interpretation', ['ro.d406.oss']],
      ['interpretation', ['ro.fx.adjustment.books']],
      ['interpretation', ['ro.stock.accounts']],
      ['interpretation', ['ro.taxaccount.accounts']],
      ['interpretation', ['ro.vat.import']],
      ['interpretation', ['ro.d406.conversion']],
      ['interpretation', ['ro.pit.norma']],
      ['interpretation', ['ro.pit.sources']],
      ['interpretation', ['ro.inventory.accounts']],
      ['interpretation', ['ro.d406.assets.presentation']],
    ]);
    const vat = rows.find((row) => row.key === 'ro.vat.rate')!;
    // reach 3 × risk 3 (tax amount) × urgency 3 (D394 due on 30.10.2026) ÷ 25 minutes.
    expect(vat.deadline).toMatchObject({ obligation: 'D394', due: '2026-10-30', days: 0 });
    expect(vat.score).toBeCloseTo((3 * 3 * 3) / 25);
    const micro = rows.find((row) => row.key === 'ro.micro.revenue_limit_eur')!;
    expect(micro.deadline).toMatchObject({ obligation: 'D100.micro', due: '2027-01-25' });
    expect(micro.urgency).toBe(2);
    // Every key with a spec is annotated, but the half-year report and REGES-ONLINE have no tax
    // return whose deadline ranks them (the engine does not prepare the report; the register is
    // the Labour Inspectorate's).
    expect(missing).toHaveLength(base.register.keys().length - reviewSpecs.length + 2);
    for (const key of ['ro.halfyear.report', 'ro.deadline.reges.change'])
      expect(missing.find((row) => row.key === key)!.missing).toEqual(['obligations (urgency)']);
    expect(missing.find((row) => row.key === 'ro.deadline.D300')!.missing).toEqual([
      'spec (readings, cases, minutes)',
      'reach',
      'risk',
      'obligations (urgency)',
    ]);
  });

  test('lists a missing annotation instead of guessing it', () => {
    const { reach: _reach, ...rest } = keyAnnotations['ro.vat.rate']!;
    const context = reviewContext({ annotations: { ...keyAnnotations, 'ro.vat.rate': rest } });
    const { rows, packets } = reviewQueue(context, '2026-10-30' as LocalDate);
    const vat = rows.find((row) => row.key === 'ro.vat.rate')!;
    expect(vat.score).toBeUndefined();
    expect(vat.missing).toEqual(['reach']);
    expect(packets.flatMap((packet) => packet.keys)).not.toContain('ro.vat.rate');
  });
});

describe('review records', () => {
  test('the expert tier needs a whole-file signature; C needs its text', () => {
    const packet = buildPacket(base, ['ro.vat.rate']);
    const record = recordOf(packet, 'signed');
    expect(
      reviewRecordSchema.safeParse({ ...record, file: { ...record.file, signature: 'absent' } })
        .success,
    ).toBe(false);
    expect(
      reviewRecordSchema.safeParse({ ...record, file: { ...record.file, coversWholeFile: false } })
        .success,
    ).toBe(false);
    expect(
      reviewRecordSchema.safeParse({
        ...record,
        decisions: [{ ...record.decisions[0]!, choice: 'C' }],
      }).success,
    ).toBe(false);
    expect(
      reviewRecordSchema.safeParse({
        ...record,
        reviewer: { role: 'expert contabil', name: 'Nume', ceccar: null, identityPublished: true },
      }).success,
    ).toBe(false);
  });
});

describe('the cases of the review specs', () => {
  test('none has its engine side stopped by a missing exchange rate', () => {
    const register = roRegister();
    const cases = reviewSpecs.flatMap((spec) =>
      spec.cases.map((item) => ({
        name: `${spec.key}: ${item.title}`,
        engine: JSON.stringify(item.run(register).engine),
      })),
    );
    expect(cases.length).toBeGreaterThan(200);
    expect(
      cases
        .filter((item) => /FX_RATE|Lipsește cursul BNR/.test(item.engine))
        .map((item) => item.name),
    ).toEqual([]);
  });
});

describe('the end dates a review packet names', () => {
  const months = [
    'ianuarie',
    'februarie',
    'martie',
    'aprilie',
    'mai',
    'iunie',
    'iulie',
    'august',
    'septembrie',
    'octombrie',
    'noiembrie',
    'decembrie',
  ];
  /** The full dates a text gives as an end („până la 31.12.2030”, „se încheie la 31 decembrie
   * 2030”), as ISO days. */
  const endDates = (text: string) =>
    [
      ...text.matchAll(
        new RegExp(
          `(?:până la|se încheie la)(?: data de)? (\\d{1,2})(?:\\.(\\d{2})\\.| (${months.join('|')}) )(\\d{4})`,
          'g',
        ),
      ),
    ].map(
      ([, day, number, name, year]) =>
        `${year}-${number ?? String(months.indexOf(name!) + 1).padStart(2, '0')}-${day!.padStart(2, '0')}`,
    );
  /** The last days of a parameter's versions after which the next version of the scope goes on with
   * the same value: a limit that was extended. */
  const extended = (key: string) => {
    const versions = base.register.versions.filter((item) => item.key === key && !item.withdrawn);
    const same = (item: ParameterVersion) => hashOf({ scope: item.scope, value: item.value });
    return versions
      .filter((item) => versions.some((next) => next.from > item.from && same(next) === same(item)))
      .map((item) => String(item.to));
  };

  // A packet also gives the end dates of acts and of transitions, which no version holds: only a
  // day the parameter itself was extended past is known to be out of date. The holiday vouchers'
  // is right as written: on 1 January 2027 the act behind the limit changes, not the limit.
  const actChanges = [{ key: 'ro.payroll.voucher.limits', day: '2026-12-31' }];
  test('none is a limit its parameter was extended past', () => {
    const read = reviewSpecs.flatMap((spec) =>
      [spec.readings.engine, spec.readings.alternative, spec.question, ...spec.gaps].flatMap(
        (text) => endDates(text).map((day) => ({ key: spec.key, day })),
      ),
    );
    expect(read.filter(({ key, day }) => extended(key).includes(day))).toEqual(actChanges);
  });

  test('the domestic reverse charge names the last day of its latest version', () => {
    const last = base.register.versions
      .filter((item) => item.key === 'ro.vat.reverse_charge.domestic')
      .map((item) => String(item.to))
      .sort()
      .at(-1);
    const spec = reviewSpecs.find((item) => item.key === 'ro.vat.reverse_charge.domestic')!;
    expect(endDates(spec.readings.engine)).toEqual([last!]);
  });
});
