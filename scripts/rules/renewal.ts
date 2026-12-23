// bun scripts/rules/renewal.ts --keys KEY[,KEY…] --through YYYY-MM-DD [--sources DIR] [--pdf [--out DIR] [--date YYYY-MM-DD]]
// bun scripts/rules/renewal.ts --check [--strict] [--sources DIR] [--renewals DIR] [--records DIR]
// bun scripts/rules/renewal.ts --import SIGNED.pdf --tier signed|interpreted [--publish-identity] [--date YYYY-MM-DD]
//
// The tooling's part of a review renewal (docs/GOVERNANCE.md, "Renewing a review").
// --keys prints the renewal body as JSON (`renewal.json`, the file the reviewer signs carries):
// the horizons to extend (each open-ended version of the keys from today's reviewedThrough to
// --through) and the excerpt hash rechecked for every clause of each key's packet item, cut by
// today's anchors from a copy registered in .sources/: from the newest copy added since the key's
// latest review when the clause's copies changed, else from the newest copy. It compares each
// hash with that review on stderr, and exits 1 when an excerpt cannot be cut, when the copy read
// was retrieved before the key's latest review or horizon renewal, or when a copy nobody
// registered lies beside the source's copies (in its folder, or in the inbox under a name that
// belongs to it). With --pdf it also writes the file to sign (render-renewal.ts) and its
// Markdown to .reviews/renewals/, when every excerpt renews and is unchanged.
// --check cuts every committed renewal's excerpts again from the copies they name, and every
// committed review record's shown excerpts from its packet's copies and anchors, and lists the
// copies nobody registered beside the sources they read and the inbox files that belong to no
// source; it exits 1 when a hash differs, a copy is not registered or such a file is listed, and
// with --strict also when one cannot be read.
// --import reads a signed renewal: its attached renewal.json, the reviewer's fields and the
// signature, and writes the renewal record. It changes no status.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { PDFDocument, PDFTextField } from 'pdf-lib';
import * as prettier from 'prettier';
import { pdfAttachments } from '../../packages/xfactura-api/source/engine/adapters/pdf-attachments';
import { canonical } from '../../packages/xfactura-core/src/hash';
import {
  buildItem,
  newestFirst,
  RENEWAL_BODY_FORMAT,
  RENEWAL_FORMAT,
  renewalBodySchema,
  renewalRecordSchema,
  reviewContext,
  sameCopies,
  type Anchor,
  type PacketItem,
  type RenewalBody,
  type RenewalRecord,
  type ReviewContext,
  type ReviewRecord,
  type ReviewTier,
} from '../../packages/xfactura-core/src/ro/reviews';
import {
  legalSources,
  type LegalSource,
  type Snapshot,
} from '../../packages/xfactura-core/src/ro/sources';
import { isLocalDate, type LocalDate } from '../../packages/xfactura-core/src/time';
import { today } from '../review/packet';
import { readRecords } from '../review/records';
import { reviewerFields } from '../review/render';
import { renderRenewalMarkdown, renderRenewalPdf } from '../review/render-renewal';
import { ImportRefused, pdfHasSignature, signatureCoverage, signingDate } from '../review/signed';
import {
  excerptOf,
  locateSnapshot,
  repositoryRoot,
  sha256,
  snapshotText,
  sourcesDirectory,
  unclaimedInboxFiles,
  unregisteredCopies,
} from '../review/snapshots';

export const renewalsDirectory = path.join(
  repositoryRoot,
  'packages/xfactura-core/src/ro/reviews/renewals',
);

/** Where the files to sign go (not committed, as review packets are not). */
export const renewalOutput = path.join(repositoryRoot, '.reviews/renewals');

/** Every committed renewal, validated; a malformed file throws with its name. */
export function readRenewals(directory = renewalsDirectory): RenewalRecord[] {
  if (!existsSync(directory)) return [];
  return readdirSync(directory)
    .filter((name) => name.endsWith('.json'))
    .sort()
    .map((name) => {
      const result = renewalRecordSchema.safeParse(
        JSON.parse(readFileSync(path.join(directory, name), 'utf8')),
      );
      if (!result.success) throw new Error(`${name}: ${result.error.message}`);
      return result.data;
    });
}

const short = (hash: string) => hash.slice(0, 12);

/** The excerpt cut from one copy, or why it could not be. */
function cutFrom(
  sourceId: string,
  copy: Pick<Snapshot, 'url' | 'sha256'> & { mediaType?: string | undefined },
  anchors: readonly Anchor[],
  root: string,
): { sha256: string } | { unavailable: string } {
  const located = locateSnapshot(sourceId, copy, root);
  if ('unavailable' in located) return located;
  const text = snapshotText(located.path, copy.mediaType ?? 'application/octet-stream');
  if (typeof text !== 'string') return text;
  const excerpt = excerptOf(text, anchors);
  return 'text' in excerpt ? { sha256: sha256(excerpt.text) } : excerpt;
}

/** How an excerpt compares with the one the latest review record of its key showed. */
export type Comparison = 'unchanged' | 'changed' | 'not shown in the review' | 'no review record';

/** What the file the reviewer signs shows of one key: the review it renews, the horizons it
 * extends, and each clause with the copy its excerpt was cut from and both excerpt hashes. */
export interface RenewalItem {
  key: string;
  description: string;
  review: { packetId: string; date: string; tier: ReviewTier } | null;
  horizons: RenewalBody['horizons'];
  clauses: {
    clause: string;
    locator: string;
    source: string;
    title: string;
    /** The copy the body names for the clause, with its latest retrieval; null when none. */
    copy: { sha256: string; retrievedOn: string | null } | null;
    /** The excerpt hash the review recorded; null when it showed none, or there is no review. */
    recorded: string | null;
    /** The excerpt hash the body carries; null when none could be cut. */
    found: string | null;
    result: Comparison;
  }[];
}

export interface RenewalDraft {
  body: RenewalBody;
  compared: { key: string; clause: string; against: string | null; result: Comparison }[];
  /** The body by key, as the file to sign shows it (`render-renewal.ts`). */
  items: RenewalItem[];
  /** Clauses with no excerpt to offer. */
  unavailable: { clause: string; reason: string }[];
  /** Excerpts cut, but from a copy that cannot renew: retrieved before the key's latest review,
   * or beside a copy nobody registered (in the source's folder or the inbox). */
  refused: { key: string; clause: string; reason: string }[];
}

/** Whether the draft can be signed: every excerpt cut from a copy that renews, and every one
 * unchanged since the review it renews. */
export const renewable = (draft: RenewalDraft) =>
  !draft.unavailable.length &&
  !draft.refused.length &&
  draft.compared.every((entry) => entry.result === 'unchanged');

/** The renewal body for `keys` through `through`, and what keeps it from renewing. */
export function renewalDraft(
  keys: readonly string[],
  through: LocalDate,
  options: {
    context?: ReviewContext;
    sources?: string;
    records?: readonly ReviewRecord[];
    renewals?: readonly RenewalRecord[];
    /** The sources an inbox file's name is matched against (`inboxOwners`). */
    register?: readonly LegalSource[];
  } = {},
): RenewalDraft {
  const context = options.context ?? reviewContext();
  const records = options.records ?? readRecords();
  const renewals = options.renewals ?? readRenewals();
  const keyOf = new Map(context.register.versions.map((version) => [version.id, version.key]));
  const root = options.sources ?? sourcesDirectory;
  const horizons = context.register.versions
    .filter(
      (version) =>
        keys.includes(version.key) &&
        !version.withdrawn &&
        version.to === null &&
        version.reviewedThrough !== null &&
        version.reviewedThrough < through,
    )
    .map((version) => ({ version: version.id, from: version.reviewedThrough!, to: through }))
    .sort((a, b) => a.version.localeCompare(b.version));

  const excerpts: RenewalBody['excerpts'] = [];
  const unavailable: RenewalDraft['unavailable'] = [];
  const refused: RenewalDraft['refused'] = [];
  const compared: RenewalDraft['compared'] = [];
  const items: RenewalItem[] = [];
  const drift = new Map<string, string[]>();
  const driftIn = (sourceId: string) => {
    if (!drift.has(sourceId)) {
      const source = context.source(sourceId);
      drift.set(
        sourceId,
        source ? unregisteredCopies(source, root, options.register ?? legalSources) : [],
      );
    }
    return drift.get(sourceId)!;
  };

  for (const key of keys) {
    const item: PacketItem = buildItem(context, key);
    const record = [...records]
      .sort((a, b) => b.date.localeCompare(a.date))
      .find((entry) => entry.packet.items.some((reviewed) => reviewed.key === key));
    const reviewedItem = record?.packet.items.find((entry) => entry.key === key);
    // The copies read must be fetched since the key's latest review or horizon renewal: a second
    // renewal that reads the copy the first one read shows nothing about the text since.
    const renewed = [...renewals]
      .sort((a, b) => b.date.localeCompare(a.date))
      .find((renewal) => renewal.body.horizons.some((step) => keyOf.get(step.version) === key));
    const since =
      record && renewed && renewed.date > record.date
        ? { kind: 'renewal', date: renewed.date }
        : record
          ? { kind: 'review', date: record.date }
          : null;
    const entry: RenewalItem = {
      key,
      description: item.description,
      review: record ? { packetId: record.packetId, date: record.date, tier: record.tier } : null,
      horizons: horizons.filter((step) => keyOf.get(step.version) === key),
      clauses: [],
    };
    items.push(entry);
    for (const source of item.sources) {
      const registered = context.source(source.source)?.snapshots ?? [];
      const reviewedCopies = reviewedItem?.sources.find(
        (entry) => entry.clause === source.clause,
      )?.snapshots;
      const changed = reviewedCopies !== undefined && !sameCopies(reviewedCopies, source.snapshots);
      let found: { snapshot: Snapshot; sha256: string } | undefined;
      let reason: string;
      if (source.status === 'pending' || !registered.length)
        reason = 'the clause is pending: its source has no registered snapshot';
      else if (!source.anchors)
        reason = 'no anchor recorded for this clause (src/ro/reviews/anchors.ts)';
      else {
        // Where the copies changed, only the newest copy added since the review renews the
        // clause (as the binding check requires); otherwise the newest copy that can be read.
        const candidates = changed
          ? newestFirst(
              registered.filter(
                (copy) => !reviewedCopies!.some((seen) => seen.sha256 === copy.sha256),
              ),
            ).slice(0, 1)
          : newestFirst(registered);
        reason = changed
          ? 'its copies changed since the review, but none was added'
          : 'snapshot missing';
        for (const copy of candidates) {
          const cut = cutFrom(source.source, copy, source.anchors, root);
          if ('sha256' in cut) {
            found = { snapshot: copy, sha256: cut.sha256 };
            break;
          }
          reason = changed
            ? `the newest copy added since the review (${short(copy.sha256)}): ${cut.unavailable}`
            : cut.unavailable;
        }
      }
      if (!found) {
        if (!unavailable.some((entry) => entry.clause === source.clause))
          unavailable.push({ clause: source.clause, reason: `excerpt unavailable: ${reason}` });
      } else {
        if (!excerpts.some((entry) => entry.clause === source.clause))
          excerpts.push({
            clause: source.clause,
            snapshot: found.snapshot.sha256,
            sha256: found.sha256,
          });
        if (since && (found.snapshot.retrievedOn ?? '') < since.date)
          refused.push({
            key,
            clause: source.clause,
            reason: `the copy read (${short(found.snapshot.sha256)}) was retrieved ${found.snapshot.retrievedOn ? `on ${found.snapshot.retrievedOn}` : 'on no recorded day'}, before the latest ${since.kind} of ${since.date}: fetch and register the act again`,
          });
      }
      const drifted = driftIn(source.source);
      if (drifted.length)
        refused.push({
          key,
          clause: source.clause,
          reason: `${drifted.join(', ')}: a copy of ${source.source} nobody registered (drift to review)`,
        });
      const shown = record?.excerpts.find((excerpt) => excerpt.clause === source.clause);
      const recorded = shown?.shown && shown.sha256 ? shown.sha256 : null;
      const compare = (hash: string | undefined): Comparison =>
        !record
          ? 'no review record'
          : !recorded
            ? 'not shown in the review'
            : hash === recorded
              ? 'unchanged'
              : 'changed';
      compared.push({
        key,
        clause: source.clause,
        against: record ? record.packetId : null,
        result: compare(found?.sha256),
      });
      // The file shows what the body carries for the clause: one excerpt per clause, the first
      // key's when keys share it.
      const signed = excerpts.find((excerpt) => excerpt.clause === source.clause);
      entry.clauses.push({
        clause: source.clause,
        locator: source.locator,
        source: source.source,
        title: source.title,
        copy: signed
          ? {
              sha256: signed.snapshot,
              retrievedOn:
                registered.find((copy) => copy.sha256 === signed.snapshot)?.retrievedOn ?? null,
            }
          : null,
        recorded,
        found: signed?.sha256 ?? null,
        result: compare(signed?.sha256),
      });
    }
  }
  return {
    body: { format: RENEWAL_BODY_FORMAT, horizons, excerpts },
    compared,
    items,
    unavailable,
    refused,
  };
}

/**
 * Writes the file the reviewer signs (`renewal-<first 12 of the body hash>.pdf`), its Markdown and
 * the body (`.renewal.json`), dated `date`. The caller writes only a draft that is `renewable`.
 */
export async function writeRenewal(
  draft: RenewalDraft,
  options: { out?: string; date?: LocalDate } = {},
) {
  const date = options.date ?? today();
  const pdf = await renderRenewalPdf(draft, date);
  const out = options.out ?? renewalOutput;
  mkdirSync(out, { recursive: true });
  const name = `renewal-${short(pdf.bodySha256)}`;
  const files = {
    pdf: path.join(out, `${name}.pdf`),
    markdown: path.join(out, `${name}.md`),
    json: path.join(out, `${name}.renewal.json`),
  };
  writeFileSync(files.pdf, pdf.bytes);
  writeFileSync(files.markdown, renderRenewalMarkdown(draft, date));
  writeFileSync(files.json, pdf.json);
  return { bodySha256: pdf.bodySha256, files, missingGlyphs: pdf.missingGlyphs };
}

export interface CheckResult {
  checked: number;
  problems: string[];
  unavailable: string[];
}

const mediaTypeIn = (context: ReviewContext) => (sourceId: string, hash: string) => {
  const source = context.source(sourceId);
  return (
    source?.snapshots.find((snapshot) => snapshot.sha256 === hash)?.mediaType ??
    source?.snapshots[0]?.mediaType
  );
};

/**
 * Each committed renewal's excerpts cut again, by today's anchors, from the copy each names: a
 * problem where the hash differs, the copy is not registered for the clause's source, or the
 * clause is unknown; unavailable where the copy or its text is not on this machine. A renewal
 * dated after today is a problem too: the core check has no clock to see it.
 */
export function renewalCheck(
  renewals: readonly RenewalRecord[],
  options: { context?: ReviewContext; sources?: string; today?: string } = {},
): CheckResult {
  const context = options.context ?? reviewContext();
  const root = options.sources ?? sourcesDirectory;
  const now = options.today ?? today();
  const result: CheckResult = { checked: 0, problems: [], unavailable: [] };
  for (const renewal of renewals) {
    if (renewal.date > now)
      result.problems.push(`renewal of ${renewal.date}: dated after today (${now})`);
    for (const entry of renewal.body.excerpts) {
      const label = `renewal of ${renewal.date}, ${entry.clause}`;
      const item = context.clause(entry.clause);
      const source = item ? context.source(item.source) : undefined;
      const anchors = context.anchors[entry.clause];
      if (!item || !source || !anchors) {
        result.problems.push(
          `${label}: ${!item ? 'unknown clause' : !source ? 'unknown source' : 'no anchors'}`,
        );
        continue;
      }
      const copy = source.snapshots.find((snapshot) => snapshot.sha256 === entry.snapshot);
      if (!copy) {
        result.problems.push(
          `${label}: names snapshot ${short(entry.snapshot)}, not registered for ${source.id}`,
        );
        continue;
      }
      const cut = cutFrom(source.id, copy, anchors, root);
      if ('unavailable' in cut) {
        result.unavailable.push(`${label}: ${cut.unavailable}`);
        continue;
      }
      result.checked += 1;
      if (cut.sha256 !== entry.sha256)
        result.problems.push(`${label}: the excerpt hashes to ${cut.sha256}, not ${entry.sha256}`);
    }
  }
  return result;
}

/**
 * Each committed review record's shown excerpts cut again from its packet item's copies and
 * anchors (from the copy the record names, when it names one): the hashes a renewal is compared
 * with are checked against the text, not trusted.
 */
export function recordCheck(
  records: readonly ReviewRecord[],
  options: { context?: ReviewContext; sources?: string } = {},
): CheckResult {
  const mediaType = mediaTypeIn(options.context ?? reviewContext());
  const root = options.sources ?? sourcesDirectory;
  const result: CheckResult = { checked: 0, problems: [], unavailable: [] };
  for (const record of records)
    for (const excerpt of record.excerpts) {
      if (!excerpt.shown || !excerpt.sha256) continue;
      const label = `${record.packetId} (${record.date}), ${excerpt.clause}`;
      const source = record.packet.items
        .flatMap((item) => item.sources)
        .find((entry) => entry.clause === excerpt.clause);
      if (!source || !source.anchors) {
        result.problems.push(
          `${label}: ${!source ? 'not a clause of its packet' : 'its packet records no anchors'}`,
        );
        continue;
      }
      const copies = excerpt.snapshotSha256
        ? source.snapshots.filter((copy) => copy.sha256 === excerpt.snapshotSha256)
        : source.snapshots;
      if (!copies.length) {
        result.problems.push(
          `${label}: names snapshot ${short(excerpt.snapshotSha256 ?? '')}, not one of its packet's`,
        );
        continue;
      }
      // A record that does not name its copy may have been cut from any of its packet's copies:
      // it holds when one of them gives the recorded hash.
      const cuts = copies.map((copy) =>
        cutFrom(
          source.source,
          { ...copy, mediaType: mediaType(source.source, copy.sha256) },
          source.anchors!,
          root,
        ),
      );
      const hashes = cuts.flatMap((cut) => ('sha256' in cut ? [cut.sha256] : []));
      if (!hashes.length) {
        const last = cuts.at(-1);
        result.unavailable.push(
          `${label}: ${last && 'unavailable' in last ? last.unavailable : 'snapshot missing'}`,
        );
        continue;
      }
      result.checked += 1;
      if (!hashes.includes(excerpt.sha256))
        result.problems.push(
          `${label}: the excerpt hashes to ${hashes.join(' or ')}, not the recorded ${excerpt.sha256}`,
        );
    }
  return result;
}

/**
 * The copies nobody registered beside the sources that committed renewals and review records
 * read: a file in a source's folder whose bytes are none of its copies, or one in the inbox whose
 * name belongs to the source and whose bytes no source holds (`unregisteredCopies`). Those
 * readings were made without it, and it may hold a newer text: drift to review. Also every file
 * in the inbox that no source holds and whose name belongs to no source (`unclaimedInboxFiles`):
 * no draft can tell which act it is, so it is listed until it is registered or renamed.
 */
export function driftCheck(
  renewals: readonly RenewalRecord[],
  records: readonly ReviewRecord[],
  options: { context?: ReviewContext; sources?: string; register?: readonly LegalSource[] } = {},
): string[] {
  const context = options.context ?? reviewContext();
  const root = options.sources ?? sourcesDirectory;
  const read = new Set([
    ...renewals.flatMap((renewal) =>
      renewal.body.excerpts.flatMap((entry) => context.clause(entry.clause)?.source ?? []),
    ),
    ...records.flatMap((record) =>
      record.packet.items.flatMap((item) => item.sources.map((source) => source.source)),
    ),
  ]);
  // The sources those readings name (a test's context may hold sources the register lacks).
  const named = [...read].flatMap((id) => context.source(id) ?? []);
  const register = [...named, ...(options.register ?? legalSources)];
  return [
    ...[...read].sort().flatMap((id) => {
      const source = context.source(id);
      const files = source ? unregisteredCopies(source, root, register) : [];
      return files.length
        ? [
            `${files.join(', ')}: a copy of ${id} nobody registered, beside the copies committed renewals and reviews read (drift to review)`,
          ]
        : [];
    }),
    ...unclaimedInboxFiles(root, register).map(
      (file) => `${file}: belongs to no source: register it or name it after its source`,
    ),
  ];
}

/** The reviewer's fields of a signed file. */
async function reviewerFieldsOf(bytes: Uint8Array) {
  const document = await PDFDocument.load(bytes, { updateMetadata: false });
  const form = document.getForm();
  const text = (name: string) => {
    const field = form.getFields().find((item) => item.getName() === name);
    return field instanceof PDFTextField ? (field.getText() ?? '').trim() : '';
  };
  return {
    name: text(reviewerFields.name),
    ceccar: text(reviewerFields.ceccar),
    role: text(reviewerFields.role),
  };
}

/**
 * Reads a signed renewal: the attached `renewal.json`, which must be the canonical JSON of a
 * valid body (its SHA-256 becomes `bodySha256`); the reviewer's fields; and, for the expert, a
 * signature whose byte range ends at the end of the file (the certificate is not verified). The
 * date is the signature's, and not after today. Writes the record to `directory`; raises no
 * status.
 */
export async function importRenewal(
  bytes: Uint8Array,
  options: {
    tier: ReviewTier;
    publishIdentity?: boolean;
    directory?: string;
    date?: LocalDate;
    /** The day of the import; a renewal dated later is refused. */
    today?: LocalDate;
  },
) {
  const read = await pdfAttachments(bytes);
  if (!read.ok) throw new ImportRefused(`The PDF attachments could not be read (${read.reason}).`);
  const attached = read.attachments.filter((file) => file.name === 'renewal.json').at(-1);
  if (!attached) throw new ImportRefused('The PDF carries no renewal.json attachment.');
  const json = new TextDecoder().decode(attached.bytes);
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    throw new ImportRefused('renewal.json is not JSON.');
  }
  const body = renewalBodySchema.safeParse(parsed);
  if (!body.success)
    throw new ImportRefused(`renewal.json is not a renewal body: ${body.error.message}`);
  if (canonical(parsed) !== json)
    throw new ImportRefused('renewal.json is not in canonical form: it was edited.');

  const signed = pdfHasSignature(bytes);
  const coverage = signed ? signatureCoverage(bytes) : null;
  if (options.tier === 'signed') {
    if (!signed) throw new ImportRefused('The expert tier needs a signed file: no signature.');
    if (!coverage?.coversWholeFile)
      throw new ImportRefused(
        'The last signature does not cover the whole file: something was added after signing.',
      );
  }
  const reviewer = await reviewerFieldsOf(bytes);
  if (!reviewer.role) throw new ImportRefused('The reviewer did not state their role.');
  if (options.publishIdentity && !reviewer.name)
    throw new ImportRefused('The reviewer did not state their name.');
  if (options.publishIdentity && options.tier === 'signed' && !reviewer.ceccar)
    throw new ImportRefused('The expert did not state their CECCAR membership number.');

  const result = renewalRecordSchema.safeParse({
    format: RENEWAL_FORMAT,
    bodySha256: sha256(attached.bytes),
    tier: options.tier,
    reviewer: {
      role: reviewer.role,
      name: options.publishIdentity ? reviewer.name : null,
      ceccar: options.publishIdentity && reviewer.ceccar ? reviewer.ceccar : null,
      identityPublished: options.publishIdentity === true,
    },
    date: (signed && signingDate(bytes)) || options.date || today(),
    file: {
      sha256: sha256(bytes),
      signature: signed ? 'present_not_verified' : 'absent',
      coversWholeFile: coverage ? coverage.coversWholeFile : null,
    },
    body: body.data,
  });
  if (!result.success) throw new ImportRefused(`Not a renewal record: ${result.error.message}`);
  const record = result.data;
  if (record.date > (options.today ?? today()))
    throw new ImportRefused(`The renewal is dated ${record.date}, after today.`);

  const directory = options.directory ?? renewalsDirectory;
  if (
    readRenewals(directory).some(
      (existing) =>
        existing.bodySha256 === record.bodySha256 && existing.file.sha256 === record.file.sha256,
    )
  )
    throw new ImportRefused('This file is already imported.');
  mkdirSync(directory, { recursive: true });
  const name = `${record.date}-renewal-${short(record.bodySha256)}-${record.tier}`;
  let file = path.join(directory, `${name}.json`);
  for (let n = 2; existsSync(file); n += 1) file = path.join(directory, `${name}-${n}.json`);
  writeFileSync(
    file,
    await prettier.format(JSON.stringify(record), {
      ...(await prettier.resolveConfig(file)),
      parser: 'json',
    }),
  );
  return { record, file };
}

const usage = [
  'Usage: bun scripts/rules/renewal.ts --keys KEY[,KEY…] --through YYYY-MM-DD [--sources DIR] [--pdf [--out DIR] [--date YYYY-MM-DD]]',
  '       bun scripts/rules/renewal.ts --check [--strict] [--sources DIR] [--renewals DIR] [--records DIR]',
  '       bun scripts/rules/renewal.ts --import SIGNED.pdf --tier signed|interpreted [--publish-identity] [--date YYYY-MM-DD]',
  'With --keys: prints the renewal body as JSON and compares each excerpt hash with the latest review record of its key on stderr; exits 1 when an excerpt cannot be cut or its copy cannot renew (retrieved before the latest review or renewal, or beside an unregistered copy in its folder or the inbox). With --pdf, also writes the PDF to sign and its Markdown (default .reviews/renewals/), only when every excerpt renews unchanged; otherwise exits 1.',
  'With --check: cuts every committed renewal and review record excerpt again and lists unregistered copies beside the sources they read, and inbox files that belong to no source; exits 1 when a hash differs, a copy is not registered or such a file is listed, and with --strict also when one cannot be read.',
  'With --import: writes the renewal record of a signed file carrying renewal.json.',
].join('\n');

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      keys: { type: 'string' },
      through: { type: 'string' },
      check: { type: 'boolean' },
      strict: { type: 'boolean' },
      import: { type: 'string' },
      tier: { type: 'string' },
      'publish-identity': { type: 'boolean' },
      date: { type: 'string' },
      pdf: { type: 'boolean' },
      out: { type: 'string' },
      sources: { type: 'string' },
      renewals: { type: 'string' },
      records: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) {
    console.log(usage);
    process.exit(0);
  }
  const sources = values.sources ?? sourcesDirectory;
  if (values.check) {
    const committed = readRenewals(values.renewals ?? renewalsDirectory);
    const reviewed = readRecords(values.records);
    const renewals = renewalCheck(committed, { sources });
    const records = recordCheck(reviewed, { sources });
    const drift = driftCheck(committed, reviewed, { sources });
    const unavailable = [...renewals.unavailable, ...records.unavailable];
    const problems = [...renewals.problems, ...records.problems, ...drift];
    for (const line of unavailable) console.error(`unavailable: ${line}`);
    for (const line of [...renewals.problems, ...records.problems])
      console.error(`differs: ${line}`);
    for (const line of drift) console.error(`drift: ${line}`);
    console.error(
      `${renewals.checked + records.checked} excerpt hashes checked (${renewals.checked} in renewals, ${records.checked} in review records), ${problems.length} problems, ${unavailable.length} unavailable.`,
    );
    process.exit(problems.length || (values.strict && unavailable.length) ? 1 : 0);
  }
  if (values.import) {
    if (values.tier !== 'signed' && values.tier !== 'interpreted') {
      console.error(usage);
      process.exit(2);
    }
    if (values.date && !isLocalDate(values.date)) {
      console.error(`Not a date: ${values.date}`);
      process.exit(2);
    }
    try {
      const { record, file } = await importRenewal(new Uint8Array(readFileSync(values.import)), {
        tier: values.tier,
        publishIdentity: values['publish-identity'] === true,
        ...(values.date ? { date: values.date as LocalDate } : {}),
      });
      console.log(`renewal of ${record.date} (${record.tier}) → ${file}`);
      console.log(`  body sha256 ${record.bodySha256}; file sha256 ${record.file.sha256}`);
      process.exit(0);
    } catch (error) {
      if (!(error instanceof ImportRefused)) throw error;
      console.error(`Refused: ${error.message}`);
      process.exit(1);
    }
  }
  const keys = (values.keys ?? '')
    .split(',')
    .map((key) => key.trim())
    .filter(Boolean);
  if (!keys.length || !values.through || !isLocalDate(values.through)) {
    console.error(usage);
    process.exit(2);
  }
  if (values.date && !isLocalDate(values.date)) {
    console.error(`Not a date: ${values.date}`);
    process.exit(2);
  }
  const draft = renewalDraft(keys, values.through as LocalDate, { sources });
  console.log(JSON.stringify(draft.body, null, 2));
  for (const entry of draft.compared)
    console.error(
      `${entry.key} ${entry.clause}: ${entry.result}${entry.against ? ` (${entry.against})` : ''}`,
    );
  for (const entry of draft.unavailable)
    console.error(`unavailable: ${entry.clause}: ${entry.reason}`);
  for (const entry of draft.refused)
    console.error(`cannot renew: ${entry.key} ${entry.clause}: ${entry.reason}`);
  if (values.pdf) {
    if (!renewable(draft)) {
      console.error(
        'No PDF written: a renewal carries a review only over excerpts unchanged, each cut from a copy that renews.',
      );
      process.exit(1);
    }
    const written = await writeRenewal(draft, {
      ...(values.out ? { out: values.out } : {}),
      ...(values.date ? { date: values.date as LocalDate } : {}),
    });
    console.error(`body sha256 ${written.bodySha256}`);
    console.error(`  ${written.files.pdf}\n  ${written.files.markdown}`);
    if (written.missingGlyphs.length)
      console.error(
        `  characters the font lacks, printed as '?': ${written.missingGlyphs.join(' ')}`,
      );
  }
  process.exit(draft.unavailable.length || draft.refused.length ? 1 : 0);
}
