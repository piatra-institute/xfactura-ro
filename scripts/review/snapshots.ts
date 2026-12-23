// The local copies of the source register's snapshots (.sources/, never committed) and the
// clause excerpts a review packet shows from them. A missing copy, a copy whose bytes no longer
// hash as registered, or an anchor that does not resolve gives "excerpt unavailable" with the
// reason: the packet is still generated.
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import {
  newestFirst,
  type Anchor,
  type PacketItem,
} from '../../packages/xfactura-core/src/ro/reviews';
import { legalSources, type LegalSource } from '../../packages/xfactura-core/src/ro/sources';

export const repositoryRoot = path.join(import.meta.dir, '../..');
export const sourcesDirectory = path.join(repositoryRoot, '.sources');

export const sha256 = (bytes: Uint8Array | string) =>
  new Bun.CryptoHasher('sha256').update(bytes).digest('hex');

type Located = { path: string; sha256: string } | { unavailable: string };

/** Where scripts/sources/fetch.ts writes a source's snapshot. */
export const directoryOf = (sourceId: string, root: string) =>
  path.join(root, sourceId.replace(/[^\w.-]+/g, '_'));

const hashes = new Map<string, string>();
const hashOfFile = (file: string) => {
  let hash = hashes.get(file);
  if (!hash) hashes.set(file, (hash = sha256(readFileSync(file))));
  return hash;
};

/** The local file holding a registered snapshot: at its fetched place, else any file in the
 * source's directory or the inbox with the registered hash. */
export function locateSnapshot(
  sourceId: string,
  snapshot: { url: string; sha256: string },
  root = sourcesDirectory,
): Located {
  if (!existsSync(root)) return { unavailable: 'snapshot missing (no .sources/ directory)' };
  const directory = directoryOf(sourceId, root);
  const expected = path.join(directory, path.basename(new URL(snapshot.url).pathname));
  const candidates = [
    expected,
    ...[directory, path.join(root, 'inbox')].flatMap((folder) =>
      existsSync(folder)
        ? readdirSync(folder)
            .map((name) => path.join(folder, name))
            .filter((file) => statSync(file).isFile())
        : [],
    ),
  ];
  for (const file of candidates)
    if (existsSync(file) && hashOfFile(file) === snapshot.sha256)
      return { path: file, sha256: snapshot.sha256 };
  return existsSync(expected)
    ? { unavailable: 'snapshot differs from its registered hash (drift to review)' }
    : { unavailable: 'snapshot missing' };
}

type Registered = Pick<LegalSource, 'id' | 'urls' | 'snapshots'>;

/** The names a copy fetched from one of the source's URLs is kept under: the URL's last path
 * segment, as written and decoded (`prezentare%20api%20efactura.pdf` is saved with spaces). */
const urlNames = (source: Registered) =>
  new Set(
    [...source.urls, ...source.snapshots.map((copy) => copy.url)].flatMap((url) => {
      let name: string;
      try {
        name = path.basename(new URL(url).pathname);
      } catch {
        return [];
      }
      if (!name) return [];
      try {
        return [name, decodeURIComponent(name)];
      } catch {
        return [name];
      }
    }),
  );

/**
 * The sources a file dropped in the inbox belongs to, by its name, as files land there: the
 * name a source's URL gives a download (alone, or with an extension or the fetch's hash suffix
 * after it), or the source's folder name (`directoryOf`) followed by a separator, where the
 * longest folder name of the register wins (`L227_2015_LJR_171282-…` is not `L227/2015`'s).
 */
export function inboxOwners(name: string, register: readonly Registered[]): string[] {
  const byUrl = register.filter((source) =>
    [...urlNames(source)].some((base) => name === base || name.startsWith(`${base}.`)),
  );
  const folder = (source: Registered) => path.basename(directoryOf(source.id, '.'));
  const [byFolder] = register
    .filter((source) => {
      const prefix = folder(source);
      return (
        name === prefix ||
        (name.startsWith(prefix) && /[^A-Za-z0-9]/.test(name.charAt(prefix.length)))
      );
    })
    .sort((a, b) => folder(b).length - folder(a).length);
  return [...new Set([...byUrl, ...(byFolder ? [byFolder] : [])].map((source) => source.id))];
}

/** The files in a folder, by name; a name starting with a dot (`.DS_Store`) is the system's, not
 * a copy. */
const filesIn = (folder: string) =>
  existsSync(folder)
    ? readdirSync(folder)
        .filter((name) => !name.startsWith('.'))
        .sort()
        .map((name) => path.join(folder, name))
        .filter((file) => statSync(file).isFile())
    : [];

/**
 * The files beside a source's copies that nobody registered, relative to `root`: in the source's
 * folder, a file whose bytes are none of its copies; in the inbox, a file whose bytes no source of
 * the register holds and whose name belongs to this source (`inboxOwners`). Either may hold a
 * newer text than the copies read: drift to review before a renewal reads around it.
 */
export function unregisteredCopies(
  source: Registered,
  root = sourcesDirectory,
  register: readonly Registered[] = legalSources,
): string[] {
  const sources = [source, ...register.filter((entry) => entry.id !== source.id)];
  const own = new Set(source.snapshots.map((copy) => copy.sha256));
  const anywhere = new Set(sources.flatMap((entry) => entry.snapshots.map((copy) => copy.sha256)));
  return [
    ...filesIn(directoryOf(source.id, root)).filter((file) => !own.has(sha256(readFileSync(file)))),
    ...filesIn(path.join(root, 'inbox')).filter(
      (file) =>
        inboxOwners(path.basename(file), sources).includes(source.id) &&
        !anywhere.has(sha256(readFileSync(file))),
    ),
  ].map((file) => path.relative(root, file));
}

/**
 * The files in the inbox, relative to `root`, whose bytes no source of the register holds and
 * whose name belongs to none (`inboxOwners`): no draft can tell they concern it, so `--check`
 * lists them until they are registered or named after their source.
 */
export function unclaimedInboxFiles(
  root = sourcesDirectory,
  register: readonly Registered[] = legalSources,
): string[] {
  const anywhere = new Set(register.flatMap((entry) => entry.snapshots.map((copy) => copy.sha256)));
  return filesIn(path.join(root, 'inbox'))
    .filter(
      (file) =>
        !inboxOwners(path.basename(file), register).length &&
        !anywhere.has(sha256(readFileSync(file))),
    )
    .map((file) => path.relative(root, file));
}

const entities: Record<string, string> = {
  nbsp: ' ',
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  laquo: '«',
  raquo: '»',
  bdquo: '„',
  rdquo: '”',
  ldquo: '“',
  ndash: '–',
  mdash: '—',
};

/** One line per block, whitespace collapsed within lines, empty lines dropped. */
const tidy = (text: string) =>
  text
    .split('\n')
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join('\n');

export function htmlText(html: string) {
  return tidy(
    html
      .replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, '')
      .replace(/<!--[\s\S]*?-->/g, '')
      .replace(/<br\s*\/?>|<\/(p|div|li|tr|h[1-6]|table|button|title)>/gi, '\n')
      .replace(/<[^>]+>/g, '')
      .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, name: string) =>
        name[0] === '#'
          ? String.fromCodePoint(
              name[1] === 'x' || name[1] === 'X'
                ? parseInt(name.slice(2), 16)
                : parseInt(name.slice(1), 10),
            )
          : (entities[name.toLowerCase()] ?? match),
      ),
  );
}

const texts = new Map<string, string | { unavailable: string }>();

/** A snapshot's plain text, by its media type. PDFs need poppler's `pdftotext`. */
export function snapshotText(file: string, mediaType: string): string | { unavailable: string } {
  const cached = texts.get(file);
  if (cached) return cached;
  let text: string | { unavailable: string };
  if (mediaType === 'text/html') text = htmlText(readFileSync(file, 'utf8'));
  else if (mediaType.startsWith('text/') || mediaType === 'application/xml')
    text = tidy(readFileSync(file, 'utf8'));
  else if (mediaType === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet') {
    // A workbook's text: its shared strings, one per line, in the workbook's order.
    const result = spawnSync('unzip', ['-p', file, 'xl/sharedStrings.xml'], {
      maxBuffer: 256 * 1024 * 1024,
    });
    text =
      result.error || result.status !== 0
        ? {
            unavailable: result.error
              ? 'no unzip to read the workbook'
              : `unzip failed (${result.status})`,
          }
        : tidy(
            [...result.stdout.toString('utf8').matchAll(/<si>([\s\S]*?)<\/si>/g)]
              .map((item) => htmlText(item[1]!.replace(/<[^>]+>/g, '')))
              .join('\n'),
          );
  } else if (mediaType === 'application/pdf') {
    const result = spawnSync('pdftotext', ['-enc', 'UTF-8', file, '-'], {
      maxBuffer: 256 * 1024 * 1024,
    });
    text =
      result.error || result.status !== 0
        ? {
            unavailable: result.error
              ? 'no PDF text extractor (install poppler for pdftotext)'
              : `pdftotext failed (${result.status})`,
          }
        : tidy(result.stdout.toString('utf8'));
  } else text = { unavailable: `no text extraction for ${mediaType}` };
  texts.set(file, text);
  return text;
}

/** The excerpt between the anchors, with the text's line breaks; or why there is none. */
export function excerptOf(
  text: string,
  anchors: readonly Anchor[],
): { text: string } | { unavailable: string } {
  const flat = text.replaceAll('\n', ' ');
  const pieces: string[] = [];
  for (const anchor of anchors) {
    const start = flat.indexOf(anchor.from);
    if (start < 0) return { unavailable: `anchor not found: «${anchor.from.slice(0, 60)}»` };
    if (flat.indexOf(anchor.from, start + 1) >= 0)
      return { unavailable: `anchor not unique: «${anchor.from.slice(0, 60)}»` };
    const end = flat.indexOf(anchor.to, start);
    if (end < 0) return { unavailable: `end anchor not found: «${anchor.to.slice(0, 60)}»` };
    if (end + anchor.to.length - start > 20_000)
      return { unavailable: `anchor range too long: «${anchor.from.slice(0, 60)}»` };
    pieces.push(text.slice(start, end + anchor.to.length));
  }
  return { text: pieces.join('\n[…]\n') };
}

export interface Excerpt {
  clause: string;
  shown: boolean;
  /** The excerpt, or why it is unavailable. */
  text: string;
  /** SHA-256 of the excerpt text; null when none. */
  sha256: string | null;
  /** SHA-256 of the snapshot file read; null when none was. */
  snapshotSha256: string | null;
}

/**
 * The excerpt of every source of the items, from the local snapshots: from the newest copy whose
 * anchors resolve (core's `newestFirst`, by `retrievedOnOf`; without it, the copy registered
 * last), so a reviewer reads the text a superseded copy no longer holds, as a renewal does.
 */
export function excerptsFor(
  items: readonly PacketItem[],
  mediaTypeOf: (sourceId: string, sha: string) => string | undefined,
  root = sourcesDirectory,
  retrievedOnOf: (sourceId: string, sha: string) => string | null | undefined = () => null,
): Excerpt[] {
  const seen = new Set<string>();
  const result: Excerpt[] = [];
  for (const item of items)
    for (const source of item.sources) {
      if (seen.has(source.clause)) continue;
      seen.add(source.clause);
      const unavailable = (reason: string, snapshotSha256: string | null = null): Excerpt => ({
        clause: source.clause,
        shown: false,
        text: `excerpt unavailable: ${reason}`,
        sha256: null,
        snapshotSha256,
      });
      if (source.status === 'pending' || !source.snapshots.length) {
        result.push(unavailable('the clause is pending: its source has no registered snapshot'));
        continue;
      }
      if (!source.anchors) {
        result.push(unavailable('no anchor recorded for this clause (src/ro/reviews/anchors.ts)'));
        continue;
      }
      let outcome: Excerpt | undefined;
      let reason = 'snapshot missing';
      const copies = newestFirst(
        source.snapshots.map((snapshot) => ({
          ...snapshot,
          retrievedOn: retrievedOnOf(source.source, snapshot.sha256) ?? null,
        })),
      );
      for (const snapshot of copies) {
        const located = locateSnapshot(source.source, snapshot, root);
        if ('unavailable' in located) {
          reason = located.unavailable;
          continue;
        }
        const text = snapshotText(
          located.path,
          mediaTypeOf(source.source, snapshot.sha256) ?? 'application/octet-stream',
        );
        if (typeof text !== 'string') {
          outcome = unavailable(text.unavailable, located.sha256);
          continue;
        }
        const excerpt = excerptOf(text, source.anchors);
        const found: Excerpt =
          'text' in excerpt
            ? {
                clause: source.clause,
                shown: true,
                text: excerpt.text,
                sha256: sha256(excerpt.text),
                snapshotSha256: located.sha256,
              }
            : unavailable(excerpt.unavailable, located.sha256);
        outcome = found;
        if (found.shown) break;
      }
      result.push(outcome ?? unavailable(reason));
    }
  return result;
}
