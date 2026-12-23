import { canonical, hashOf } from '../../hash';
import { retrievalsOf, retrievedBy, type Snapshot } from '../sources';
import { buildItem, packetIdOf, type ReviewContext } from './packet';
import {
  tierFor,
  tierRank,
  type PacketItem,
  type RenewalRecord,
  type ReviewRecord,
  type ReviewTier,
} from './types';

const show = (value: unknown) => {
  const text = canonical(value ?? null);
  return text.length > 80 ? `${text.slice(0, 77)}...` : text;
};
const same = (a: unknown, b: unknown) => canonical(a ?? null) === canonical(b ?? null);

/** Whether two lists of copies hold the same bytes: the hashes, in any order. A copy registered
 * again under a moved URL is the same copy. */
export const sameCopies = (
  a: readonly Pick<Snapshot, 'sha256'>[],
  b: readonly Pick<Snapshot, 'sha256'>[],
) =>
  same(
    [...new Set(a.map((copy) => copy.sha256))].sort(),
    [...new Set(b.map((copy) => copy.sha256))].sort(),
  );

/** Copies newest first: the latest `retrievedOn`, a copy with none last, and among copies
 * retrieved the same day the one registered later. The renewal draft reads in this order, and a
 * re-pinned clause is renewed only in the first copy added since the review. */
export const newestFirst = <T extends Pick<Snapshot, 'retrievedOn'>>(copies: readonly T[]): T[] =>
  copies
    .map((copy, index) => ({ copy, index }))
    .sort(
      (a, b) =>
        (b.copy.retrievedOn ?? '').localeCompare(a.copy.retrievedOn ?? '') || b.index - a.index,
    )
    .map(({ copy }) => copy);

/** What differs between the item a reviewer saw and the item the register builds now. */
export function itemChanges(before: PacketItem, after: PacketItem): string[] {
  const changes: string[] = [];
  if (before.description !== after.description) changes.push('description changed');
  if (before.axis !== after.axis) changes.push(`axis ${before.axis} → ${after.axis}`);
  for (const old of before.versions) {
    const now = after.versions.find((version) => version.id === old.id);
    if (!now) {
      changes.push(`version ${old.id} withdrawn or removed`);
      continue;
    }
    for (const field of [
      'value',
      'scope',
      'from',
      'to',
      'reviewedThrough',
      'knowledgeDate',
      'clauses',
    ] as const)
      if (!same(old[field], now[field]))
        changes.push(`${old.id} ${field} ${show(old[field])} → ${show(now[field])}`);
  }
  const clauses = new Set([...before.sources, ...after.sources].map((item) => item.clause));
  for (const id of clauses) {
    const old = before.sources.find((item) => item.clause === id);
    const now = after.sources.find((item) => item.clause === id);
    if (!old) changes.push(`clause ${id} added`);
    else if (!now) changes.push(`clause ${id} no longer cited`);
    else
      for (const field of [
        'role',
        'source',
        'title',
        'locator',
        'status',
        'summary',
        'snapshots',
        'anchors',
      ] as const)
        if (
          field === 'snapshots'
            ? !sameCopies(old.snapshots, now.snapshots)
            : !same(old[field], now[field])
        )
          changes.push(`clause ${id} ${field} changed`);
  }
  if (before.readings.engine !== after.readings.engine) changes.push("engine's reading changed");
  if (before.readings.alternative !== after.readings.alternative)
    changes.push('alternative reading changed');
  if (before.cases.length !== after.cases.length)
    changes.push(`cases ${before.cases.length} → ${after.cases.length}`);
  before.cases.forEach((old, index) => {
    const now = after.cases[index];
    if (!now) return;
    const label = `case ${index + 1} («${old.title}»)`;
    if (old.title !== now.title || old.facts !== now.facts) changes.push(`${label} facts changed`);
    for (const reading of ['engine', 'alternative'] as const)
      if (!same(old[reading], now[reading]))
        changes.push(
          old[reading].summary === now[reading].summary
            ? `${label} ${reading} outcome details changed`
            : `${label} ${reading} outcome «${old[reading].summary}» → «${now[reading].summary}»`,
        );
  });
  if (!same(before.question, after.question)) changes.push('question changed');
  if (!same(before.scope, after.scope)) changes.push('scope changed');
  if (!same(before.gaps, after.gaps)) changes.push('stated gaps changed');
  if (!changes.length && !same(before, after)) changes.push('item changed');
  return changes;
}

/** The clauses whose copies (snapshots) hold other bytes in the reviewed item than today. */
const repinnedClauses = (item: PacketItem, current: PacketItem) =>
  new Set(
    current.sources
      .filter((now) => {
        const old = item.sources.find((entry) => entry.clause === now.clause);
        return old !== undefined && !sameCopies(old.snapshots, now.snapshots);
      })
      .map((source) => source.clause),
  );

/**
 * The item without what a renewal may extend: each version's review horizon (`reviewedThrough`),
 * each clause's copies, and the title of a source whose copies changed (a consolidated act's
 * title names its consolidation). Whatever else differs voids a review, renewed or not; a title
 * that changes with no new copy among them.
 */
const judged = (item: PacketItem, repinned: ReadonlySet<string>): PacketItem => ({
  ...item,
  versions: item.versions.map((version) => ({ ...version, reviewedThrough: null })),
  sources: item.sources.map((source) => ({
    ...source,
    snapshots: [],
    ...(repinned.has(source.clause) ? { title: '' } : {}),
  })),
});

const short = (hash: string) => hash.slice(0, 12);

/**
 * Whether horizon steps lead from `start` to exactly `target`. Each step starts where the last
 * ended (a renewal's `from` is the horizon it found); its renewal is not older than the last
 * step's, and read copies retrieved on or after that renewal's day (`read`, the earliest of the
 * copies' last retrievals by the step's own date), so a second renewal cannot read again the copy
 * the first one read. The first step measures both against `since`, the review. Steps refused
 * only for their copies come back in `stale`.
 */
function reaches(
  steps: readonly { from: string; to: string; date: string; read: string }[],
  start: string,
  target: string,
  since: string,
) {
  const seen = new Set<string>();
  const stale: string[] = [];
  const stack = [{ at: start, date: since }];
  while (stack.length) {
    const { at, date } = stack.pop()!;
    if (at === target) return { reached: true, stale };
    if (seen.has(`${at} ${date}`)) continue;
    seen.add(`${at} ${date}`);
    for (const step of steps) {
      if (step.from !== at || step.date < date) continue;
      if (step.read >= date) stack.push({ at: step.to, date: step.date });
      else
        stale.push(
          `renewal of ${step.date}: it read a copy retrieved on ${step.read}, before the renewal of ${date} it extends`,
        );
    }
  }
  return { reached: false, stale };
}

/**
 * What renewals leave unmet when today's item differs from the reviewed one only in review
 * horizons and copies; empty when they cover every difference. A renewal counts when its body
 * hashes as it says (checked by the caller), its tier is at least the status needs, and it is not
 * older than the review.
 * - A horizon of an open-ended version moves from what the reviewer saw to exactly today's
 *   through a chain of renewals, each dated no earlier than the step before and reading copies
 *   retrieved on or after that step's day (the review's, for the first). A copy counts at its
 *   last retrieval on or before the renewal's own date (`retrievedBy`), and a renewal whose copy
 *   had none by then is refused. Every renewal in the chain found every excerpt of the item with
 *   the hash the review recorded, each in a copy registered today.
 * - A clause whose copies changed needs a renewal that found its excerpt with the reviewed hash in
 *   the newest copy added since the review, retrieved by the renewal's date as above: an older
 *   copy, still registered, proves nothing about the text a later one brought.
 * An excerpt the review did not show has no hash to compare, so nothing renews over it.
 */
function unrenewed(
  context: ReviewContext,
  record: ReviewRecord,
  item: PacketItem,
  current: PacketItem,
  need: ReviewTier,
  renewals: readonly RenewalRecord[],
): string[] {
  const moved = item.versions.flatMap((old) => {
    const now = current.versions.find((version) => version.id === old.id)!;
    return old.reviewedThrough === now.reviewedThrough
      ? []
      : [
          {
            id: old.id,
            from: old.reviewedThrough,
            to: now.reviewedThrough,
            fixed: now.to !== null,
          },
        ];
  });
  const changedCopies = repinnedClauses(item, current);
  const repinned = current.sources.filter((now) => changedCopies.has(now.clause));
  const reviewed = new Map(
    record.excerpts.flatMap((excerpt) =>
      excerpt.shown && excerpt.sha256 ? [[excerpt.clause, excerpt.sha256] as const] : [],
    ),
  );
  const unmet: string[] = [];
  const notes = new Set<string>();

  const relevant = renewals.filter(
    (renewal) =>
      renewal.body.horizons.some((step) => moved.some((change) => change.id === step.version)) ||
      renewal.body.excerpts.some((excerpt) =>
        repinned.some((source) => source.clause === excerpt.clause),
      ),
  );
  const usable = relevant.filter((renewal) => {
    if (tierRank[renewal.tier] < tierRank[need])
      notes.add(`renewal of ${renewal.date} is ${renewal.tier}, below a ${need} review`);
    else if (renewal.date < record.date)
      notes.add(`renewal of ${renewal.date} is older than the review`);
    else return true;
    return false;
  });

  const copyOf = (sourceId: string, snapshot: string) =>
    context.source(sourceId)?.snapshots.find((entry) => entry.sha256 === snapshot);
  /**
   * The day a renewal dated `date` read a clause's copy: the copy's last retrieval on or before
   * that day, so fetching the same bytes again later leaves an earlier renewal's reading where it
   * was. Or why the copy shows nothing since the review: not registered today, first retrieved
   * after the renewal, or retrieved before the review.
   */
  const readIn = (
    clause: string,
    sourceId: string,
    snapshot: string,
    date: string,
  ): { day: string } | { stale: string } => {
    const copy = copyOf(sourceId, snapshot);
    const read = `clause ${clause} was read in snapshot ${short(snapshot)}`;
    if (!copy) return { stale: `${read}, not registered today` };
    const day = retrievedBy(copy, date);
    if (day === null) {
      const [first] = retrievalsOf(copy);
      return {
        stale:
          first === undefined
            ? `${read}, retrieved on no recorded day, before the review of ${record.date}`
            : `${read}, first retrieved on ${first}, after the renewal of ${date}`,
      };
    }
    if (day < record.date)
      return { stale: `${read}, retrieved on ${day}, before the review of ${record.date}` };
    return { day };
  };

  if (moved.length) {
    const unshown = current.sources
      .map((source) => source.clause)
      .filter((clause) => !reviewed.has(clause));
    // Said once a renewal is tried: without one, the horizon line below is the whole story.
    if (unshown.length && relevant.length)
      notes.add(`the review showed no excerpt of ${unshown.join(', ')} to recheck`);
    /** The earliest day a copy the renewal read for this item was retrieved, by its date. */
    const readOn = new Map<RenewalRecord, string>();
    const agreeing = usable.filter((renewal) => {
      const days: string[] = [];
      const off = current.sources.flatMap((source) => {
        const want = reviewed.get(source.clause);
        if (!want) return [];
        const found = renewal.body.excerpts.find((excerpt) => excerpt.clause === source.clause);
        if (!found) return [`it does not recheck clause ${source.clause}`];
        if (found.sha256 !== want)
          return [
            `clause ${source.clause} excerpt ${short(found.sha256)} is not the reviewed ${short(want)}`,
          ];
        const read = readIn(source.clause, source.source, found.snapshot, renewal.date);
        if ('stale' in read) return [read.stale];
        days.push(read.day);
        return [];
      });
      readOn.set(renewal, days.sort()[0] ?? record.date);
      if (
        off.length &&
        renewal.body.horizons.some((step) => moved.some((change) => change.id === step.version))
      )
        notes.add(`renewal of ${renewal.date}: ${off.join(', ')}`);
      return !off.length && !unshown.length;
    });
    for (const change of moved) {
      const steps = agreeing.flatMap((renewal) =>
        renewal.body.horizons
          .filter((step) => step.version === change.id)
          .map((step) => ({ ...step, date: renewal.date, read: readOn.get(renewal)! })),
      );
      const chain =
        change.from === null || change.to === null || change.fixed || change.to < change.from
          ? null
          : reaches(steps, change.from, change.to, record.date);
      chain?.stale.forEach((line) => notes.add(line));
      const why =
        change.from === null || change.to === null
          ? 'no reviewed horizon to extend'
          : change.fixed
            ? 'a version with a fixed end changes through a new version, not a renewal'
            : change.to < change.from
              ? 'a shorter horizon is a change no renewal makes'
              : chain?.reached
                ? null
                : 'no renewal carries it there with every excerpt unchanged';
      if (why)
        unmet.push(
          `${change.id} reviewedThrough ${show(change.from)} → ${show(change.to)}: ${why}`,
        );
    }
  }

  for (const source of repinned) {
    const want = reviewed.get(source.clause);
    if (!want) {
      unmet.push(`clause ${source.clause} snapshots changed: the review showed no excerpt of it`);
      continue;
    }
    const before = new Set(
      item.sources
        .find((entry) => entry.clause === source.clause)!
        .snapshots.map((snapshot) => snapshot.sha256),
    );
    // The newest copy added since the review: a renewal that read an older one says nothing about
    // the text a later copy brought.
    const [newest] = newestFirst(
      (context.source(source.source)?.snapshots ?? []).filter(
        (copy) =>
          source.snapshots.some((now) => now.sha256 === copy.sha256) && !before.has(copy.sha256),
      ),
    );
    // Each renewal's reading of the clause; one that found the reviewed excerpt in the newest copy
    // also read that copy by its own date, as a horizon step does (`readIn`).
    const rechecks = usable.flatMap((renewal) =>
      renewal.body.excerpts
        .filter((excerpt) => excerpt.clause === source.clause)
        .map((excerpt) => ({
          renewal,
          excerpt,
          read:
            newest && excerpt.sha256 === want && excerpt.snapshot === newest.sha256
              ? readIn(source.clause, source.source, newest.sha256, renewal.date)
              : null,
        })),
    );
    if (rechecks.some(({ read }) => read && 'day' in read)) continue;
    unmet.push(
      newest
        ? `clause ${source.clause} snapshots changed: no renewal found its excerpt unchanged in the newest copy added since the review (${short(newest.sha256)})`
        : `clause ${source.clause} snapshots changed: no copy was added since the review to recheck it in`,
    );
    for (const { renewal, excerpt, read } of rechecks)
      notes.add(
        read && 'stale' in read
          ? `renewal of ${renewal.date}: ${read.stale}`
          : excerpt.sha256 !== want
            ? `renewal of ${renewal.date}: clause ${source.clause} excerpt ${short(excerpt.sha256)} is not the reviewed ${short(want)}`
            : `renewal of ${renewal.date}: clause ${source.clause} was read in snapshot ${short(excerpt.snapshot)}, not the newest copy added since the review`,
      );
  }
  return unmet.length ? [...unmet, ...notes] : [];
}

/**
 * What keeps a review status honest: a version marked `interpreted` or `cases_approved` needs a
 * partner accountant's (or the expert's) record, and one marked `signed` the expert's; the
 * record's packet must hash to its packet hash, the reviewer must have chosen the engine's
 * reading (A), and the packet regenerated for that version (its item rebuilt from today's
 * register, spec and sources) must hash the same, or differ only in review horizons and copies
 * that renewals of the needed tier cover with every excerpt hash unchanged (`unrenewed`). A
 * renewal whose body does not hash to its `bodySha256` is refused. Anything else names what
 * changed.
 */
export function reviewProblems(
  context: ReviewContext,
  records: readonly ReviewRecord[],
  renewals: readonly RenewalRecord[] = [],
): string[] {
  const problems: string[] = [];
  const intact: ReviewRecord[] = [];
  for (const record of records) {
    const hash = hashOf(record.packet);
    if (hash !== record.packetSha256)
      problems.push(
        `${record.packetId}: the packet the record holds hashes to ${hash}, not ${record.packetSha256}`,
      );
    else if (packetIdOf(record.packet.items) !== record.packetId)
      problems.push(`${record.packetId}: the packet's content does not match its id`);
    else intact.push(record);
  }
  const latestFirst = [...intact].sort((a, b) => b.date.localeCompare(a.date));
  const attested = renewals.filter((renewal) => {
    const hash = hashOf(renewal.body);
    if (hash === renewal.bodySha256) return true;
    problems.push(
      `renewal of ${renewal.date}: the body it holds hashes to ${hash}, not ${renewal.bodySha256}`,
    );
    return false;
  });

  for (const version of context.register.versions) {
    const need = tierFor(version.status);
    if (!need) continue;
    const candidates = latestFirst.filter(
      (record) =>
        tierRank[record.tier] >= tierRank[need] &&
        record.packet.items.some((item) => item.versions.some((entry) => entry.id === version.id)),
    );
    if (!candidates.length) {
      problems.push(`${version.id}: ${version.status} without a ${need} review record`);
      continue;
    }
    const reasons: string[] = [];
    let bound = false;
    for (const record of candidates) {
      const item = record.packet.items.find((entry) =>
        entry.versions.some((reviewed) => reviewed.id === version.id),
      )!;
      const decision = record.decisions.find((entry) => entry.key === item.key);
      const why: string[] = [];
      if (decision?.choice !== 'A')
        why.push(
          decision
            ? `the reviewer chose ${decision.choice}${decision.text ? ` («${decision.text}»)` : ''}, not the engine's reading`
            : `no answer for ${item.key}`,
        );
      let current: PacketItem | undefined;
      try {
        current = buildItem(
          context,
          item.key,
          item.versions.map((entry) => entry.id),
        );
      } catch (error) {
        why.push(`cannot regenerate ${item.key}: ${(error as Error).message}`);
      }
      if (current) {
        const regenerated = {
          ...record.packet,
          items: record.packet.items.map((entry) => (entry === item ? current : entry)),
        };
        if (hashOf(regenerated) !== record.packetSha256) {
          const repinned = repinnedClauses(item, current);
          why.push(
            ...(itemChanges(judged(item, repinned), judged(current, repinned)).length
              ? itemChanges(item, current)
              : unrenewed(context, record, item, current, need, attested)),
          );
        }
      }
      if (!why.length) {
        bound = true;
        break;
      }
      reasons.push(`${record.packetId} (${record.tier}, ${record.date}): ${why.join('; ')}`);
    }
    if (!bound)
      problems.push(
        `${version.id}: ${version.status}, but no review binds it: ${reasons.join(' | ')}`,
      );
  }
  return problems;
}
