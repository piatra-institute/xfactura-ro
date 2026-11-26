// Fetches the official sources the rule register cites (src/ro/sources) into .sources/, and
// checks them: a registered snapshot must hash the same (a difference is drift to review, written
// beside the registered snapshot and never over it), and a source without a snapshot prints the
// hash to register. Files the owner downloads by hand (sites that refuse automated access) go in
// .sources/inbox/, where they are matched to sources by hash.
//   bun scripts/sources/fetch.ts [--root <dir>] [--dry-run]
import { existsSync, readdirSync, statSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { legalSources, type LegalSource } from '../../packages/xfactura-core/src/ro/sources';

export const defaultSourcesRoot = path.join(import.meta.dir, '../..', '.sources');

export const sha256 = (bytes: Uint8Array | string) =>
  new Bun.CryptoHasher('sha256').update(bytes).digest('hex');

export const sourceDirectory = (root: string, sourceId: string) =>
  path.join(root, sourceId.replace(/[^\w.-]+/g, '_'));

export type FetchLike = (url: string) => Promise<Response>;

export type FetchUrlOutcome =
  | {
      kind: 'unavailable';
      sourceId: string;
      url: string;
      status: number;
    }
  | {
      kind: 'verified' | 'restored' | 'new';
      sourceId: string;
      url: string;
      sha256: string;
      path: string;
      written: boolean;
    }
  | {
      kind: 'drift' | 'missing_and_drifted';
      sourceId: string;
      url: string;
      registeredSha256: readonly string[];
      sha256: string;
      path: string;
      written: boolean;
    };

export interface InboxMatch {
  name: string;
  sha256: string;
  sourceId: string | null;
}

export interface FetchSourcesOptions {
  sources?: readonly LegalSource[];
  root?: string;
  fetch?: FetchLike;
  dryRun?: boolean;
  log?: (line: string) => void;
}

export interface FetchSourcesResult {
  drift: number;
  exitCode: 0 | 1;
  outcomes: FetchUrlOutcome[];
  inbox: InboxMatch[];
  lines: string[];
}

async function hashesInDirectory(folder: string): Promise<Map<string, string>> {
  const result = new Map<string, string>();
  if (!existsSync(folder)) return result;
  for (const name of readdirSync(folder).sort()) {
    const file = path.join(folder, name);
    if (statSync(file).isFile()) result.set(file, sha256(await readFile(file)));
  }
  return result;
}

function existingPathForHash(
  files: ReadonlyMap<string, string>,
  preferred: string,
  hash: string,
): string | undefined {
  if (files.get(preferred) === hash) return preferred;
  for (const [file, fileHash] of files) if (fileHash === hash) return file;
  return undefined;
}

function hashedTargetPath(
  directory: string,
  basename: string,
  hash: string,
  files: ReadonlyMap<string, string>,
): string {
  const short = path.join(directory, `${basename}.${hash.slice(0, 12)}`);
  const existing = files.get(short);
  if (existing !== undefined && existing !== hash)
    return path.join(directory, `${basename}.${hash}`);
  return short;
}

/**
 * Fetches every `fetch: true` source into `root` without overwriting existing bytes of a different
 * hash. Canonical `<basename>` holds the initial or registered snapshot; any divergent bytes (a
 * newer version or upstream drift) live beside it as `<basename>.<first 12 hex of sha256>`.
 */
export async function fetchSources(options: FetchSourcesOptions = {}): Promise<FetchSourcesResult> {
  const sources = options.sources ?? legalSources;
  const root = options.root ?? defaultSourcesRoot;
  const fetchFn = options.fetch ?? globalThis.fetch;
  const dryRun = options.dryRun === true;
  const log = options.log ?? console.log;

  const lines: string[] = [];
  const emit = (line: string) => {
    lines.push(line);
    log(line);
  };

  const inbox = path.join(root, 'inbox');
  const inboxFiles = await hashesInDirectory(inbox);
  const inboxHashes = new Set(inboxFiles.values());

  let drift = 0;
  const outcomes: FetchUrlOutcome[] = [];

  for (const source of sources.filter((item) => item.fetch)) {
    const directory = sourceDirectory(root, source.id);
    const localFiles = await hashesInDirectory(directory);

    for (const url of source.urls) {
      const response = await fetchFn(url);
      if (!response.ok) {
        emit(`unavailable ${source.id}: HTTP ${response.status} ${url}`);
        outcomes.push({ kind: 'unavailable', sourceId: source.id, url, status: response.status });
        continue;
      }

      const bytes = new Uint8Array(await response.arrayBuffer());
      const hash = sha256(bytes);
      const basename = path.basename(new URL(url).pathname);
      const canonicalPath = path.join(directory, basename);
      const registered = source.snapshots.filter((snapshot) => snapshot.url === url);
      const matchesRegistered = registered.some((snapshot) => snapshot.sha256 === hash);
      const isDrift = registered.length > 0 && !matchesRegistered;

      const existingPath = existingPathForHash(localFiles, canonicalPath, hash);
      let targetPath: string;
      let written = false;

      if (existingPath !== undefined) {
        targetPath = existingPath;
      } else {
        targetPath =
          !isDrift && !localFiles.has(canonicalPath) && !existsSync(canonicalPath)
            ? canonicalPath
            : hashedTargetPath(directory, basename, hash, localFiles);
        if (!dryRun) {
          await mkdir(directory, { recursive: true });
          await writeFile(targetPath, bytes);
          localFiles.set(targetPath, hash);
          written = true;
        }
      }

      if (!registered.length) {
        const where =
          existingPath !== undefined
            ? `at ${targetPath}`
            : dryRun
              ? `dry-run: would write ${targetPath}`
              : `kept at ${targetPath}`;
        emit(
          `new ${source.id}: sha256 ${hash} (${response.headers.get('content-type')}) ${url} (${where})`,
        );
        outcomes.push({
          kind: 'new',
          sourceId: source.id,
          url,
          sha256: hash,
          path: targetPath,
          written,
        });
      } else if (matchesRegistered) {
        if (existingPath !== undefined) {
          emit(`verified ${source.id}`);
          outcomes.push({
            kind: 'verified',
            sourceId: source.id,
            url,
            sha256: hash,
            path: targetPath,
            written: false,
          });
        } else {
          emit(
            dryRun
              ? `restored ${source.id}: dry-run, would write ${targetPath} (sha256 ${hash})`
              : `restored ${source.id}: ${targetPath} (sha256 ${hash})`,
          );
          outcomes.push({
            kind: 'restored',
            sourceId: source.id,
            url,
            sha256: hash,
            path: targetPath,
            written,
          });
        }
      } else {
        drift += 1;
        const presentHashes = new Set([...localFiles.values(), ...inboxHashes]);
        const registeredSha256 = registered.map((snapshot) => snapshot.sha256);
        const missingLocally = registeredSha256.some((expected) => !presentHashes.has(expected));
        const where =
          existingPath !== undefined
            ? `already kept at ${targetPath}`
            : dryRun
              ? `dry-run: would write ${targetPath}`
              : `kept at ${targetPath}`;
        if (missingLocally) {
          emit(
            `DRIFT ${source.id} (missing and drifted): ${url} registered ${registeredSha256.join(', ')} (missing locally), now hashes ${hash}; ${where}; review before re-pinning.`,
          );
          outcomes.push({
            kind: 'missing_and_drifted',
            sourceId: source.id,
            url,
            registeredSha256,
            sha256: hash,
            path: targetPath,
            written,
          });
        } else {
          emit(
            `DRIFT ${source.id}: ${url} registered ${registeredSha256.join(', ')}, now hashes ${hash}; ${where}; review before re-pinning.`,
          );
          outcomes.push({
            kind: 'drift',
            sourceId: source.id,
            url,
            registeredSha256,
            sha256: hash,
            path: targetPath,
            written,
          });
        }
      }
    }
  }

  const inboxMatches: InboxMatch[] = [];
  for (const [file, hash] of inboxFiles) {
    const name = path.basename(file);
    const match = sources.find((source) =>
      source.snapshots.some((snapshot) => snapshot.sha256 === hash),
    );
    emit(
      match ? `inbox ${name}: ${match.id}` : `inbox ${name}: sha256 ${hash}, not yet registered`,
    );
    inboxMatches.push({ name, sha256: hash, sourceId: match?.id ?? null });
  }

  return {
    drift,
    exitCode: drift ? 1 : 0,
    outcomes,
    inbox: inboxMatches,
    lines,
  };
}

export async function runCli(
  argv: readonly string[],
  overrides: Omit<FetchSourcesOptions, 'root' | 'dryRun'> = {},
): Promise<number> {
  const { values, positionals } = parseArgs({
    args: [...argv],
    allowPositionals: true,
    options: {
      root: { type: 'string' },
      'dry-run': { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) {
    (overrides.log ?? console.log)(
      'Usage: bun scripts/sources/fetch.ts [--root <dir>] [--dry-run]',
    );
    return 0;
  }
  if (positionals.length) {
    console.error(`Unexpected arguments: ${positionals.join(' ')}`);
    return 2;
  }
  const result = await fetchSources({
    ...overrides,
    root: values.root !== undefined ? path.resolve(values.root) : defaultSourcesRoot,
    dryRun: values['dry-run'] === true,
  });
  return result.exitCode;
}

if (import.meta.main) {
  runCli(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error: unknown) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exit(2);
    },
  );
}
