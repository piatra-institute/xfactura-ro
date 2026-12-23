// Records in the source register (packages/xfactura-core/src/ro/sources/*.ts) the day a
// registered copy was retrieved: `retrievedOn` becomes that day, and `retrievals` keeps every day
// once there is more than one, so fetching the same bytes next year leaves the day this year's
// renewal read them as it was. A day before the copy's last recorded one is not recorded: the
// history only grows forward. The files are edited where the copy's entry stands and formatted
// with the repository's Prettier settings; nothing else in them changes.
//   bun scripts/sources/register.ts <source id> <sha256> [--day YYYY-MM-DD]
// records a copy downloaded by hand (by default on today's date in Bucharest).
import { existsSync, readdirSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import * as prettier from 'prettier';
import ts from 'typescript';
import { bucharestDate, isLocalDate } from '../../packages/xfactura-core/src/time';

export const registerDirectory = path.join(
  import.meta.dir,
  '../..',
  'packages/xfactura-core/src/ro/sources',
);

/** The calendar day in Bucharest at `now`: the day a retrieval is recorded on. */
export const bucharestDay = (now = Date.now()): string => bucharestDate(now);

export type RetrievalOutcome =
  | {
      kind: 'recorded' | 'already';
      /** The register file holding the copy's entry. */
      file: string;
      retrievedOn: string;
      retrievals: string[];
    }
  /** The day is before the copy's last recorded retrieval (`latest`): nothing is written. */
  | { kind: 'earlier'; file: string; latest: string }
  /** No register file holds an entry with this source id and copy hash. */
  | { kind: 'not registered' }
  /** The entry's days are not written as literals, so the script cannot rewrite them. */
  | { kind: 'unreadable'; file: string; reason: string };

const nameOf = (property: ts.ObjectLiteralElementLike) =>
  ts.isPropertyAssignment(property) &&
  (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name))
    ? property.name.text
    : undefined;

const propertyOf = (node: ts.ObjectLiteralExpression, name: string) =>
  node.properties.find((property): property is ts.PropertyAssignment => nameOf(property) === name);

const textOf = (node: ts.Expression | undefined) =>
  node && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node))
    ? node.text
    : undefined;

/** The snapshot entries of `sourceId` with the hash `sha256`, in one file. */
function entriesIn(file: ts.SourceFile, sourceId: string, sha256: string) {
  const found: ts.ObjectLiteralExpression[] = [];
  const visit = (node: ts.Node) => {
    if (
      ts.isObjectLiteralExpression(node) &&
      textOf(propertyOf(node, 'id')?.initializer) === sourceId
    ) {
      const snapshots = propertyOf(node, 'snapshots')?.initializer;
      if (snapshots && ts.isArrayLiteralExpression(snapshots))
        for (const element of snapshots.elements)
          if (
            ts.isObjectLiteralExpression(element) &&
            textOf(propertyOf(element, 'sha256')?.initializer) === sha256
          )
            found.push(element);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

/** The days an entry states: `retrievedOn` (a literal day or null) and `retrievals` (a list of
 * literal days, or absent); or why they cannot be read. */
function daysOf(entry: ts.ObjectLiteralExpression):
  | { unreadable: string }
  | {
      retrievedOn: ts.PropertyAssignment;
      retrievals: ts.PropertyAssignment | undefined;
      day: string | null;
      history: string[] | undefined;
    } {
  const retrievedOn = propertyOf(entry, 'retrievedOn');
  if (!retrievedOn) return { unreadable: 'it has no retrievedOn' };
  const day = textOf(retrievedOn.initializer);
  if (day === undefined && retrievedOn.initializer.kind !== ts.SyntaxKind.NullKeyword)
    return { unreadable: 'its retrievedOn is not a literal day or null' };
  const retrievals = propertyOf(entry, 'retrievals');
  let history: string[] | undefined;
  if (retrievals) {
    const list = retrievals.initializer;
    const days = ts.isArrayLiteralExpression(list) ? list.elements.map(textOf) : [undefined];
    if (days.some((item) => item === undefined))
      return { unreadable: 'its retrievals are not a list of literal days' };
    history = days as string[];
  }
  return { retrievedOn, retrievals, day: day ?? null, history };
}

const quote = (day: string) => `'${day}'`;

/**
 * Records that the copy `sha256` of `sourceId` was retrieved on `day`: its entry's `retrievedOn`
 * becomes `day`, and `retrievals` lists every day, oldest first, once there is more than one
 * (absent, the history is `retrievedOn` alone). A day already recorded changes nothing, and a day
 * before the last recorded one is refused (`earlier`), so a renewal's reading is never moved by a
 * late entry. The same copy registered twice for the source (under two URLs) gets the day in both.
 */
export async function recordRetrieval(
  sourceId: string,
  sha256: string,
  day: string,
  directory = registerDirectory,
): Promise<RetrievalOutcome> {
  const files = existsSync(directory)
    ? readdirSync(directory)
        .filter((name) => name.endsWith('.ts'))
        .sort()
        .map((name) => path.join(directory, name))
    : [];
  for (const file of files) {
    const text = await readFile(file, 'utf8');
    if (!text.includes(sha256)) continue;
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    const entries = entriesIn(source, sourceId, sha256);
    if (!entries.length) continue;
    const edits: { start: number; end: number; text: string }[] = [];
    let result: { retrievedOn: string; retrievals: string[] } | undefined;
    for (const entry of entries) {
      const days = daysOf(entry);
      if ('unreadable' in days) return { kind: 'unreadable', file, reason: days.unreadable };
      const known = days.history ?? (days.day === null ? [] : [days.day]);
      const last = [...known].sort().at(-1);
      if (last !== undefined && day < last) return { kind: 'earlier', file, latest: last };
      const all = [...new Set([...known, day])].sort();
      const latest = all.at(-1)!;
      result = { retrievedOn: latest, retrievals: all };
      if (latest !== days.day)
        edits.push({
          start: days.retrievedOn.initializer.getStart(source),
          end: days.retrievedOn.initializer.getEnd(),
          text: quote(latest),
        });
      if (all.length < 2 || all.join() === days.history?.join()) continue;
      const list = `[${all.map(quote).join(', ')}]`;
      if (days.retrievals)
        edits.push({
          start: days.retrievals.initializer.getStart(source),
          end: days.retrievals.initializer.getEnd(),
          text: list,
        });
      else {
        // After `retrievedOn` and its comma (written when it was the last property), on a line
        // of its own.
        const end = days.retrievedOn.getEnd();
        const comma = /^\s*,/.exec(text.slice(end));
        const line = text.lastIndexOf('\n', days.retrievedOn.getStart(source)) + 1;
        const indent = text.slice(line, days.retrievedOn.getStart(source));
        const at = comma ? end + comma[0].length : end;
        edits.push({
          start: at,
          end: at,
          text: `${comma ? '' : ','}\n${indent}retrievals: ${list},`,
        });
      }
    }
    if (!edits.length) return { kind: 'already', file, ...result! };
    let edited = text;
    for (const edit of edits.sort((a, b) => b.start - a.start))
      edited = edited.slice(0, edit.start) + edit.text + edited.slice(edit.end);
    // The repository's settings, wherever the file is (a test's register is outside it).
    const formatted = await prettier.format(edited, {
      ...(await prettier.resolveConfig(path.join(registerDirectory, 'index.ts'))),
      filepath: file,
    });
    await writeFile(file, formatted);
    return { kind: 'recorded', file, ...result! };
  }
  return { kind: 'not registered' };
}

const usage = [
  'Usage: bun scripts/sources/register.ts <source id> <sha256> [--day YYYY-MM-DD]',
  'Records in the source register that the copy <sha256> of <source id> was retrieved on --day (by default today in Bucharest): for a copy downloaded by hand into .sources/inbox/. Exits 1 when no entry holds the copy, its days cannot be rewritten, or the day is before its last recorded retrieval.',
].join('\n');

/**
 * The command: records the day a copy was retrieved, by default today in Bucharest at `now`.
 * Returns the exit code: 0 recorded or already there, 1 not recorded, 2 a malformed argument.
 */
export async function runCli(
  argv: readonly string[],
  options: {
    now?: () => number;
    log?: (line: string) => void;
    error?: (line: string) => void;
  } = {},
): Promise<0 | 1 | 2> {
  const log = options.log ?? console.log;
  const error = options.error ?? console.error;
  const { values, positionals } = parseArgs({
    args: [...argv],
    options: {
      day: { type: 'string' },
      // The folder of register files to write (a test's copy); by default the repository's.
      register: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
    allowPositionals: true,
  });
  if (values.help || positionals.length !== 2) {
    error(usage);
    return 2;
  }
  const [sourceId, hash] = positionals as [string, string];
  const day = values.day ?? bucharestDay((options.now ?? Date.now)());
  if (!/^[0-9a-f]{64}$/.test(hash)) {
    error(`Not a SHA-256: ${hash}`);
    return 2;
  }
  if (!isLocalDate(day)) {
    error(`Not a date: ${day}`);
    return 2;
  }
  const directory = values.register ?? registerDirectory;
  const outcome = await recordRetrieval(sourceId, hash, day, directory);
  const copy = `${sourceId}: copy ${hash.slice(0, 12)} retrieved on ${day}`;
  switch (outcome.kind) {
    case 'recorded':
      log(`${copy}, recorded in ${path.relative(directory, outcome.file)}`);
      return 0;
    case 'already':
      log(`${copy}, already recorded`);
      return 0;
    case 'earlier':
      error(
        `${copy}; not recorded: its last recorded retrieval is ${outcome.latest}, and the history only grows forward`,
      );
      return 1;
    case 'unreadable':
      error(
        `${copy}; not recorded: its entry in ${path.relative(directory, outcome.file)} is not written as the script reads it (${outcome.reason}), set retrievedOn by hand`,
      );
      return 1;
    case 'not registered':
      error(
        `${copy}; not recorded: no register file in ${directory} holds the copy for the source, register it first`,
      );
      return 1;
  }
}

if (import.meta.main) process.exit(await runCli(Bun.argv.slice(2)));
