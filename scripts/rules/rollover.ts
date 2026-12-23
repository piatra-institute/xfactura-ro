// bun scripts/rules/rollover.ts [--date YYYY-MM-DD] [--mode preview|shadow|posting] [--keys FILE [--tier exact|table|always]] [--require-covered] [--markdown] [--check FILE | --write FILE]
import { readFile, writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { canonical } from '../../packages/xfactura-core/src/hash';
import { roRegister } from '../../packages/xfactura-core/src/ro/register';
import type {
  GapReason,
  ParameterRegister,
  ParameterVersion,
} from '../../packages/xfactura-core/src/rules';
import {
  bucharestDate,
  parseLocalDate,
  type LocalDate,
} from '../../packages/xfactura-core/src/time';
import { ruleFamilies } from './families';
import { keyTiers, type KeyTier } from './keys-used';

export const startMarker = '<!-- rollover:start -->';
export const endMarker = '<!-- rollover:end -->';

/**
 * The use the check is for: what the engine resolves in, after `books.assurance` (preview for
 * `preview`, shadow for `shadow`, posting for `live`). Each needs a review status: `extracted`,
 * `interpreted` and `signed`, so a version renewed as `extracted` covers only preview use.
 */
export const rolloverModes = ['preview', 'shadow', 'posting'] as const;
export type RolloverMode = (typeof rolloverModes)[number];
export type RolloverState = 'COVERED' | GapReason;
export interface RolloverRow {
  key: string;
  family: string;
  scope: Record<string, string> | null;
  state: RolloverState;
  versions: readonly ParameterVersion[];
  context: 'covering' | 'expired' | 'future' | 'none';
}

export function nextJanuary(today: LocalDate = bucharestDate(Date.now())): LocalDate {
  return parseLocalDate(`${String(Number(today.slice(0, 4)) + 1).padStart(4, '0')}-01-01`);
}

const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Parse keys from either `keys-used.ts` JSON (`{ keys: [...] }`), a JSON array, or a plain line list.
 * With a tier, only the report's keys in that tier or an earlier one: `exact` keeps what the books
 * recorded, `table` adds what operation-keys.json infers, `always` is the whole report.
 */
export function parseKeyList(
  content: string,
  register: ParameterRegister = roRegister(),
  tier?: KeyTier,
): string[] {
  const known = new Set(register.keys());
  const trimmed = content.trim();
  let raw: string[] = [];
  const reportOnly = '--tier reads the JSON report of keys-used.ts.';
  if (tier !== undefined && !keyTiers.includes(tier))
    throw new Error(`Unknown tier: ${String(tier)}. Use ${keyTiers.join(', ')}.`);
  if (tier !== undefined && !trimmed.startsWith('{')) throw new Error(reportOnly);
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    const parsed = JSON.parse(trimmed) as unknown;
    const list = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === 'object' && Array.isArray((parsed as { keys?: unknown }).keys)
        ? (parsed as { keys: unknown[] }).keys
        : null;
    if (!list) throw new Error('Expected a JSON array or an object with a "keys" array.');
    for (const item of list) {
      if (tier !== undefined) {
        const entry = item as { key?: unknown; tier?: unknown } | null;
        if (typeof entry?.key !== 'string' || typeof entry.tier !== 'string')
          throw new Error(reportOnly);
        const rank = keyTiers.indexOf(entry.tier as KeyTier);
        if (rank < 0) throw new Error(`Unknown tier in key list: ${entry.tier}`);
        if (rank <= keyTiers.indexOf(tier)) raw.push(entry.key.trim());
        continue;
      }
      if (typeof item === 'string') raw.push(item.trim());
      else if (
        item &&
        typeof item === 'object' &&
        typeof (item as { key?: unknown }).key === 'string'
      )
        raw.push((item as { key: string }).key.trim());
      else throw new Error('Invalid key entry in JSON key list.');
    }
  } else {
    for (const line of content.split(/\r?\n/)) {
      const clean = line.replace(/#.*$/, '').trim();
      if (!clean) continue;
      for (const token of clean.split(/[\s,]+/)) {
        if (token) raw.push(token);
      }
    }
  }
  raw = raw.filter(Boolean);
  const unique = [...new Set(raw)].sort(compare);
  const unknown = unique.filter((key) => !known.has(key));
  if (unknown.length) throw new Error(`Unknown parameter key(s): ${unknown.join(', ')}`);
  return unique;
}

/**
 * The use a `keys-used.ts` report's keys must be checked in: the strictest of the modes its
 * proposals were made in (`modes`) and of those its companies' `books.assurance` gives now
 * (`assurance`). `filing` needs what `posting` needs, and so does `live`, the `books.assurance`
 * value a hand-written report may give in place of its mode; `(none)`, a proposal version recorded
 * without a mode, says nothing. Undefined for a plain key list (text, an array, or an object with
 * `keys` alone); null for a report (it has `tiers`, `modes` or `assurance`) that records no mode
 * or whose counts are not a record of modes and numbers: the caller asks for `--mode`.
 */
export function reportMode(content: string): RolloverMode | null | undefined {
  const trimmed = content.trim();
  if (!trimmed.startsWith('{')) return undefined;
  const report = JSON.parse(trimmed) as Record<string, unknown>;
  if (!['tiers', 'modes', 'assurance'].some((field) => field in report)) return undefined;
  let strictest: RolloverMode | undefined;
  for (const field of ['modes', 'assurance']) {
    const counts = report[field];
    if (counts === undefined) continue;
    if (!counts || typeof counts !== 'object' || Array.isArray(counts)) return null;
    for (const [name, count] of Object.entries(counts)) {
      if (typeof count !== 'number') return null;
      if (name === '(none)' || !count) continue;
      const mode = (name === 'filing' || name === 'live' ? 'posting' : name) as RolloverMode;
      if (!rolloverModes.includes(mode)) throw new Error(`Unknown mode in key list: ${name}`);
      if (strictest === undefined || rolloverModes.indexOf(mode) > rolloverModes.indexOf(strictest))
        strictest = mode;
    }
  }
  return strictest ?? null;
}

/** Resolve every recorded scope without attestations, in one use mode. Non-covering versions are
 * context only. */
export function rolloverRows(
  date: LocalDate,
  register: ParameterRegister = roRegister(),
  families: ReadonlyMap<string, string> = ruleFamilies,
  onlyKeys?: readonly string[] | ReadonlySet<string>,
  mode: RolloverMode = 'preview',
): RolloverRow[] {
  let keyFilter: ReadonlySet<string> | undefined;
  if (onlyKeys !== undefined) {
    const known = new Set(register.keys());
    const list = [...onlyKeys];
    const unknown = list.filter((key) => !known.has(key)).sort(compare);
    if (unknown.length) throw new Error(`Unknown parameter key(s): ${unknown.join(', ')}`);
    keyFilter = new Set(list);
  }
  return register
    .keys()
    .filter((key) => (keyFilter ? keyFilter.has(key) : true))
    .sort(compare)
    .flatMap((key): RolloverRow[] => {
      const definition = register.definition(key);
      const family = families.get(key);
      if (!family) throw new Error(`No rule family for ${key}. Update scripts/rules/families.ts.`);
      const versions = register.versions.filter((version) => version.key === key);
      // Include scopes known only from withdrawn versions: they now resolve to NO_VERSION.
      const scopes = new Map(versions.map((version) => [canonical(version.scope), version.scope]));
      if (!definition.scope.length) scopes.set(canonical({}), {});
      if (!scopes.size) {
        return [{ key, family, scope: null, state: 'NO_VERSION', versions: [], context: 'none' }];
      }
      return [...scopes.entries()]
        .sort(([a], [b]) => compare(a, b))
        .map(([scopeKey, scope]) => {
          const resolution = register.resolve(key, {
            axis: definition.axis,
            date,
            scope,
            mode,
          });
          const active = versions.filter(
            (version) => !version.withdrawn && canonical(version.scope) === scopeKey,
          );
          const covering = active.filter(
            (version) => version.from <= date && (version.to === null || date <= version.to),
          );
          const base = {
            key,
            family,
            scope,
            state: resolution.ok ? ('COVERED' as const) : resolution.gap.reason,
          };
          if (covering.length) return { ...base, versions: covering, context: 'covering' as const };

          // Show the last ended interval, or the first future one if nothing has started. Neither
          // supplies a value: the state above is always the resolver's answer for the requested date.
          const expired = active
            .filter((version) => version.to !== null && version.to < date)
            .sort((a, b) => compare(b.to!, a.to!));
          const future = active
            .filter((version) => version.from > date)
            .sort((a, b) => compare(a.from, b.from));
          const context = expired.length ? 'expired' : future.length ? 'future' : 'none';
          return { ...base, versions: (expired.length ? expired : future).slice(0, 1), context };
        });
    });
}

/** Count keys once per state, even when a parameter has several scopes in that state. */
export function stateCounts(rows: readonly RolloverRow[]): Record<RolloverState, number> {
  const states: RolloverState[] = [
    'COVERED',
    'NO_VERSION',
    'BEYOND_HORIZON',
    'INSUFFICIENT_REVIEW',
    'AMBIGUOUS',
  ];
  return Object.fromEntries(
    states.map((state) => [
      state,
      new Set(rows.filter((row) => row.state === state).map((row) => row.key)).size,
    ]),
  ) as Record<RolloverState, number>;
}

/** A row's cells; an empty cell is `·`, as in the formats table. */
function cells(row: RolloverRow): string[] {
  return [
    row.key,
    row.family,
    row.scope === null
      ? 'no recorded scope'
      : Object.entries(row.scope)
          .sort(([a], [b]) => compare(a, b))
          .map(([key, value]) => `${key}=${value}`)
          .join(', ') || '·',
    row.state,
    row.versions.map((version) => `${row.context}: ${version.id}`).join('; ') || '·',
    row.versions
      .map((version) =>
        version.to === null ? `reviewedThrough=${version.reviewedThrough}` : `to=${version.to}`,
      )
      .join('; ') || '·',
    row.versions.map((version) => version.status).join('; ') || '·',
    row.versions.map((version) => version.clauses.join('; ')).join(' / ') || '·',
  ];
}

export function renderTable(
  date: LocalDate,
  rows: readonly RolloverRow[],
  markdown = false,
  mode: RolloverMode = 'preview',
): string {
  const header = [
    'Key',
    'Family',
    'Scope',
    `State at ${date} (${mode})`,
    'Version context',
    'Review horizon / end (inclusive)',
    'Review status',
    'Cited clauses',
  ];
  const records = [header, ...rows.map(cells)];
  if (!markdown) return records.map((record) => record.join('\t')).join('\n') + '\n';
  const escape = (value: string) =>
    value
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;')
      .replaceAll('\\', '\\\\')
      .replaceAll('|', '\\|')
      .replace(/\r?\n/g, '<br>');
  records.splice(
    1,
    0,
    header.map(() => '---'),
  );
  return records.map((record) => `| ${record.map(escape).join(' | ')} |`).join('\n') + '\n';
}

/** Replace only the generated region between a pair of markers (the rollover table's by
 * default); missing or duplicate markers must never erase prose. */
export function replaceTable(
  document: string,
  table: string,
  markers: { start: string; end: string } = { start: startMarker, end: endMarker },
): string {
  const start = document.indexOf(markers.start);
  const end = document.indexOf(markers.end);
  if (
    start < 0 ||
    end < start ||
    document.indexOf(markers.start, start + markers.start.length) !== -1 ||
    document.indexOf(markers.end, end + markers.end.length) !== -1
  ) {
    throw new Error(`Expected exactly one ordered pair of ${markers.start} and ${markers.end}.`);
  }
  return (
    document.slice(0, start + markers.start.length) +
    '\n\n' +
    table.trimEnd() +
    '\n\n' +
    document.slice(end)
  );
}

async function main() {
  const { values } = parseArgs({
    options: {
      date: { type: 'string' },
      keys: { type: 'string' },
      tier: { type: 'string' },
      mode: { type: 'string' },
      'require-covered': { type: 'boolean' },
      markdown: { type: 'boolean' },
      check: { type: 'string' },
      write: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) {
    console.log(
      'Usage: bun scripts/rules/rollover.ts [--date YYYY-MM-DD] [--mode preview|shadow|posting] [--keys FILE [--tier exact|table|always]] [--require-covered] [--markdown] [--check FILE | --write FILE]\nThe date defaults to the next 1 January in Europe/Bucharest. --check and --write use the marked Markdown table, in preview mode. --mode is the use the keys must cover: preview needs extracted versions, shadow interpreted ones and posting signed ones. It defaults to preview, or with a keys-used report to the strictest of the modes its proposals were made in and the books.assurance of its companies (live is posting); a lower --mode exits 1, and a report that records neither exits 2 unless --mode is given. --tier keeps the keys of a keys-used.ts report up to that tier: exact (what the books recorded), then table (what operation-keys.json adds), then always.',
    );
    return;
  }
  if (values.check !== undefined && values.write !== undefined)
    throw new Error('Use either --check or --write.');
  if (values.keys !== undefined && (values.check !== undefined || values.write !== undefined))
    throw new Error('Use --keys without --check or --write.');
  if (values.tier !== undefined && values.keys === undefined)
    throw new Error('Use --tier with --keys.');
  const list = values.keys === undefined ? undefined : await readFile(values.keys, 'utf8');
  const recorded = list === undefined ? undefined : reportMode(list);
  if (recorded === null && values.mode === undefined) {
    console.error(
      `The key list records no use mode (no proposal mode and no company assurance; a report from before them?): give --mode ${rolloverModes.join(', ')}.`,
    );
    process.exitCode = 2;
    return;
  }
  const mode = (values.mode ?? recorded ?? 'preview') as RolloverMode;
  if (!rolloverModes.includes(mode))
    throw new Error(`Unknown mode: ${mode}. Use ${rolloverModes.join(', ')}.`);
  if (mode !== 'preview' && (values.check !== undefined || values.write !== undefined))
    throw new Error(
      'The documented table is in preview mode: use --mode without --check or --write.',
    );
  if (recorded && rolloverModes.indexOf(mode) < rolloverModes.indexOf(recorded)) {
    console.error(
      `The key list's proposals or company assurance need ${recorded} mode, which --mode ${mode} does not check: use --mode ${recorded}.`,
    );
    process.exitCode = 1;
    return;
  }
  const date = values.date === undefined ? nextJanuary() : parseLocalDate(values.date);
  const keyFilter =
    list !== undefined ? parseKeyList(list, roRegister(), values.tier as KeyTier) : undefined;
  const rows = rolloverRows(date, roRegister(), ruleFamilies, keyFilter, mode);
  const markdown = renderTable(date, rows, true, mode);
  const file = values.check ?? values.write;
  if (file !== undefined) {
    const document = await readFile(file, 'utf8');
    const updated = replaceTable(document, markdown);
    if (values.check !== undefined) {
      if (updated !== document) {
        console.error(
          `Rollover table differs in ${file}. Regenerate with --date ${date} --markdown --write ${file}.`,
        );
        process.exitCode = 1;
        return;
      }
      console.error(`Rollover table matches ${file} for ${date}.`);
    } else if (updated !== document) await writeFile(file, updated);
  }
  if (values.check === undefined)
    process.stdout.write(values.markdown ? markdown : renderTable(date, rows, false, mode));
  const counts = Object.entries(stateCounts(rows))
    .map(([state, count]) => `${state}=${count}`)
    .join(', ');
  console.error(
    `${date} (${mode}): ${new Set(rows.map((row) => row.key)).size} keys; ${counts}. Keys with mixed scopes count in each applicable state.`,
  );
  if (values['require-covered']) {
    if (!rows.length) {
      const tier = values.tier === undefined ? '' : ` (tier ${values.tier})`;
      console.error(`Empty key list: ${values.keys ?? '(register)'}${tier}`);
      process.exitCode = 1;
      return;
    }
    const uncovered = new Map<string, Set<RolloverState>>();
    for (const row of rows) {
      if (row.state === 'COVERED') continue;
      let states = uncovered.get(row.key);
      if (!states) uncovered.set(row.key, (states = new Set()));
      states.add(row.state);
    }
    if (uncovered.size) {
      const details = [...uncovered.entries()]
        .sort(([a], [b]) => compare(a, b))
        .map(([key, states]) => `${key} (${[...states].sort(compare).join(', ')})`)
        .join('; ');
      console.error(`Uncovered keys at ${date} (${mode}): ${details}`);
      process.exitCode = 1;
    }
  }
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 2;
  });
}
