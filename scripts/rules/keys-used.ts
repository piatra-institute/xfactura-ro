// Reads an engine database read-only and summarizes the rule parameter keys its books read, in
// three tiers: `exact`, the versions proposals and posted entries record and the rule gaps any
// record keeps (also apart, in `gaps`); `table`, what operation-keys.json says the returns
// prepared, payroll runs and recorded operations in range can read; `always`, the keys only
// operations that leave no record can read. Dates are Europe/Bucharest calendar days.
//   bun scripts/rules/keys-used.ts --db <file> [--from YYYY-MM-DD] [--to YYYY-MM-DD] [--out <file>]
import { Database as SqliteDatabase } from 'bun:sqlite';
import { existsSync, statSync, realpathSync, readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { roRegister } from '../../packages/xfactura-core/src/ro/register';
import type { ParameterRegister } from '../../packages/xfactura-core/src/rules';
import {
  bucharestDate,
  isLocalDate,
  monthEnd,
  parseLocalDate,
  type LocalDate,
  type Month,
} from '../../packages/xfactura-core/src/time';
import { ruleFamilies } from './families';
import tableJson from './operation-keys.json';
import type { OperationKeys } from './derive-operation-keys';
// A JSON import types `evidence` as a string; operation-keys.test.ts checks it against the code.
const table = tableJson as OperationKeys;

/**
 * Where a key's evidence comes from; a key is in the first tier its evidence reaches.
 * - `exact`: this company's records in range hold it, as a version a proposal used or a read
 *   that failed (a rule gap).
 * - `table`: only operation-keys.json adds it, for a return prepared, a payroll run or a recorded
 *   operation in range: what those can read, a superset of what they did read.
 * - `always`: every other key of the register. `alwaysIncluded` names the operations that leave no
 *   record and can read it, or `(register)` when no table row reaches it here: the report holds
 *   every key, whatever the table misses.
 */
export const registerOnly = '(register)';
export const keyTiers = ['exact', 'table', 'always'] as const;
export type KeyTier = (typeof keyTiers)[number];
export interface Attributed {
  count: number;
  byTreatment: Record<string, number>;
  byForm: Record<string, number>;
  byOperation: Record<string, number>;
  byPeriod: Record<string, number>;
}
export interface KeyUsedSummary {
  key: string;
  family: string;
  tier: KeyTier;
  /** The versions proposals recorded. */
  versions: string[];
  /** What the table's keys resolve to at the period's start, in every scope: candidates only. */
  inferredVersions: string[];
  /** Recorded reads: a proposal's version (posted when its entry was), or a failed read. */
  exact: Attributed & { proposals: number; posted: number; gaps: number };
  /** Reads the table adds for returns, payroll runs and recorded operations in range. */
  table: Attributed & { declarations: number; payroll: number; operations: number };
  /** The operations without a record whose table row holds the key, whatever the range; for a
   * key no row of this report reaches, `(register)`. */
  alwaysIncluded: string[];
}
export type GapSummary = {
  key: string;
  family: string;
  proposals: number;
  posted: number;
} & Attributed;
export interface KeysUsedReport {
  from: LocalDate | null;
  to: LocalDate | null;
  /** How many keys each tier holds; they add up to the number of `keys`, every register key. */
  tiers: Record<KeyTier, number>;
  /** The use modes (`rules_json.mode`) of the proposal versions in range, with their counts:
   * `preview` needs `extracted` versions, `shadow` `interpreted`, `posting` `signed`. */
  modes: Record<string, number>;
  /** The use mode each company's `books.assurance` gives the rules it reads now, with the count of
   * companies: its latest fact, `live` as `posting`, and `preview` without one, as the engine
   * reads it (`ProposalService.mode`). */
  assurance: Record<string, number>;
  /** Every key, by tier and then by key: what `rollover.ts --keys` reads (`--tier` keeps the
   * first tiers). */
  keys: KeyUsedSummary[];
  /** The failed reads alone, counted as in `exact`. */
  gaps: GapSummary[];
}
export interface KeysUsedOptions {
  dbPath: string;
  from?: LocalDate;
  to?: LocalDate;
  register?: ParameterRegister;
  families?: ReadonlyMap<string, string>;
}
const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
/** `books.assurance` to the use mode, as `packages/xfactura-api/source/engine/kernel/proposals.ts`. */
const assuranceModes: Record<string, string> = {
  preview: 'preview',
  shadow: 'shadow',
  live: 'posting',
};
const safeId = (id: string) => /^[a-zA-Z0-9_.]+(?:[/-][a-zA-Z0-9_.=-]+)*$/.test(id);
const bump = (counts: Record<string, number>, key: string) => {
  if (safeId(key)) counts[key] = (counts[key] ?? 0) + 1;
};

interface Gap {
  key: string;
  date?: LocalDate;
}
/** Only typed rule gaps or the register's own error text, never arbitrary document text. */
export function recordedGaps(value: unknown): Gap[] {
  const found: Gap[] = [];
  function visit(item: unknown) {
    if (typeof item === 'string') {
      for (const match of item.matchAll(
        /Parametru legal indisponibil: ([a-z0-9_.]+) la (\d{4}-\d{2}-\d{2}) \(/g,
      ))
        if (isLocalDate(match[2]!)) found.push({ key: match[1]!, date: match[2] });
      return;
    }
    if (!item || typeof item !== 'object') return;
    if (Array.isArray(item)) {
      item.forEach(visit);
      return;
    }
    const row = item as Record<string, unknown>;
    if (row.code === 'RULE_GAP') {
      const details = row.details as Record<string, unknown> | undefined;
      if (details && typeof details.key === 'string' && safeId(details.key))
        found.push({
          key: details.key,
          ...(typeof details.date === 'string' && isLocalDate(details.date)
            ? { date: details.date }
            : {}),
        });
    }
    if (
      typeof row.key === 'string' &&
      safeId(row.key) &&
      typeof row.date === 'string' &&
      isLocalDate(row.date) &&
      ['NO_VERSION', 'BEYOND_HORIZON', 'INSUFFICIENT_REVIEW', 'AMBIGUOUS'].includes(
        String(row.reason),
      )
    )
      found.push({ key: row.key, date: row.date });
    Object.values(row).forEach(visit);
  }
  visit(value);
  return [...new Map(found.map((gap) => [`${gap.key}|${gap.date ?? ''}`, gap])).values()];
}
function json(text: string | null): unknown {
  return text ? JSON.parse(text) : null;
}
/**
 * The Europe/Bucharest date of a stored time. The engine writes instants in UTC
 * (`strftime('%Y-%m-%dT%H:%M:%fZ')`, SQLite's own `YYYY-MM-DD HH:MM:SS` is UTC too); a bare date (a
 * document's own date, a payroll month's first day) is already a calendar date.
 */
export function localDateOf(stamp: string): LocalDate {
  if (isLocalDate(stamp)) return stamp;
  const zoned = /(?:z|[+-]\d{2}:?\d{2})$/i.test(stamp) ? stamp : `${stamp.replace(' ', 'T')}Z`;
  const instant = Date.parse(zoned);
  if (Number.isNaN(instant)) throw new Error('A record holds a time that cannot be read.');
  return bucharestDate(instant);
}
function recordedDate(createdAt: string, engineAt?: number | bigint | null): LocalDate {
  if (engineAt !== null && engineAt !== undefined) return bucharestDate(Number(engineAt));
  return localDateOf(createdAt);
}
function periodBounds(
  period: string,
  createdAt: string,
): { start: LocalDate; end: LocalDate; bucket: string } {
  period = period.replace(/-C$/, '');
  if (isLocalDate(period)) return { start: period, end: period, bucket: period.slice(0, 7) };
  if (/^\d{4}-(0[1-9]|1[0-2])$/.test(period)) {
    return {
      start: `${period}-01` as LocalDate,
      end: monthEnd(period as Month),
      bucket: period,
    };
  }
  const quarter = /^(\d{4})-Q([1-4])$/.exec(period);
  if (quarter) {
    const year = Number(quarter[1]);
    const endMonth = Number(quarter[2]) * 3;
    const startMonth = endMonth - 2;
    const pad = (n: number) => String(n).padStart(2, '0');
    return {
      start: `${year}-${pad(startMonth)}-01` as LocalDate,
      end: monthEnd(`${year}-${pad(endMonth)}` as Month),
      bucket: period,
    };
  }
  if (/^\d{4}$/.test(period)) {
    return {
      start: `${period}-01-01` as LocalDate,
      end: `${period}-12-31` as LocalDate,
      bucket: period,
    };
  }
  const date = localDateOf(createdAt);
  return { start: date, end: date, bucket: date.slice(0, 7) };
}

/** Exported so the test can attack the very connection factory the collector uses. */
export function openBooksReadOnly(dbPath: string) {
  return new SqliteDatabase(dbPath, { readonly: true });
}

export function collectKeysUsed(options: KeysUsedOptions): KeysUsedReport {
  const { dbPath, from, to } = options;
  if (from && to && from > to) throw new Error(`Invalid date range: ${from} > ${to}.`);
  if (!existsSync(dbPath) || !statSync(dbPath).isFile())
    throw new Error(`Database file not found: ${dbPath}`);
  const register = options.register ?? roRegister();
  const versionToKey = new Map(register.versions.map((v) => [v.id, v.key]));
  const families = options.families ?? ruleFamilies;
  const family = (key: string) => families.get(key) ?? 'unknown';
  const blank = (): Attributed => ({
    count: 0,
    byTreatment: {},
    byForm: {},
    byOperation: {},
    byPeriod: {},
  });
  const keys = new Map<string, KeyUsedSummary>();
  const modes: Record<string, number> = {};
  const assurance: Record<string, number> = {};
  const gaps = new Map<string, GapSummary>();
  const ensure = (key: string) => {
    let row = keys.get(key);
    if (!row)
      keys.set(
        key,
        (row = {
          key,
          family: family(key),
          tier: 'always',
          versions: [],
          inferredVersions: [],
          exact: { ...blank(), proposals: 0, posted: 0, gaps: 0 },
          table: { ...blank(), declarations: 0, payroll: 0, operations: 0 },
          alwaysIncluded: [],
        }),
      );
    return row;
  };
  const inRange = (date: LocalDate) => (!from || date >= from) && (!to || date <= to);
  type Attribution = { treatment?: string; form?: string; operation?: string };
  const attribute = (counts: Attributed, bucket: string, attr: Attribution) => {
    counts.count++;
    bump(counts.byPeriod, bucket);
    if (attr.treatment) bump(counts.byTreatment, attr.treatment);
    if (attr.form) bump(counts.byForm, attr.form);
    if (attr.operation) bump(counts.byOperation, attr.operation);
  };
  /** Counts each key a record's failed reads hold once, in range; returns the keys counted. */
  const addGaps = (items: Gap[], fallback: LocalDate, attr: Attribution, posted = false) => {
    const counted = new Set<string>();
    for (const gap of items) {
      const date = gap.date ?? fallback;
      if (!inRange(date) || counted.has(gap.key)) continue;
      counted.add(gap.key);
      const bucket = date.slice(0, 7);
      const exact = ensure(gap.key).exact;
      attribute(exact, bucket, attr);
      exact.gaps++;
      let row = gaps.get(gap.key);
      if (!row)
        gaps.set(
          gap.key,
          (row = { key: gap.key, family: family(gap.key), proposals: 0, posted: 0, ...blank() }),
        );
      attribute(row, bucket, attr);
      if (attr.treatment) {
        exact.proposals++;
        row.proposals++;
        if (posted) {
          exact.posted++;
          row.posted++;
        }
      }
    }
    return counted;
  };
  const inferred = (
    list: readonly string[],
    period: string,
    createdAt: string,
    attr: Attribution,
  ) => {
    const { start, end, bucket } = periodBounds(period, createdAt);
    if ((from && end < from) || (to && start > to)) return;
    for (const key of list) {
      const row = ensure(key);
      attribute(row.table, bucket, attr);
      if (attr.form) row.table.declarations++;
      else if (attr.operation === 'payroll.runs.prepare') row.table.payroll++;
      else row.table.operations++;
      // These are candidates, not claimed persisted versions: scope and filing mode were not
      // recorded. Retain every preview scope, never silently default a missing version.
      const scopes = new Map(
        register.versions
          .filter((v) => v.key === key && !v.withdrawn)
          .map((v) => [JSON.stringify(v.scope), v.scope]),
      );
      for (const scope of scopes.values()) {
        const resolution = register.resolve(key, {
          axis: register.definition(key).axis,
          date: start,
          scope,
          mode: 'preview',
        });
        if (resolution.ok) row.inferredVersions.push(resolution.versionId);
      }
    }
  };
  const db = openBooksReadOnly(dbPath);
  try {
    const rows = db
      .query(
        `SELECT p.treatment_id treatment, v.rules_json rules, v.issues_json issues,
      v.entry_date entryDate, v.engine_at engineAt, v.created_at createdAt,
      e.id entryId, e.date postedDate, e.period period FROM acc_proposal_versions v
      JOIN acc_proposals p ON p.company_id=v.company_id AND p.id=v.proposal_id
      LEFT JOIN acc_entries e ON e.company_id=v.company_id AND e.proposal_id=v.proposal_id AND e.version=v.version`,
      )
      .all() as Array<{
      treatment: string;
      rules: string;
      issues: string;
      entryDate: string | null;
      engineAt: number | null;
      createdAt: string;
      entryId: string | null;
      postedDate: string | null;
      period: string | null;
    }>;
    for (const row of rows) {
      const failures = recordedGaps(json(row.issues));
      const date = parseLocalDate(
        row.postedDate ??
          row.entryDate ??
          failures[0]?.date ??
          recordedDate(row.createdAt, row.engineAt),
      );
      const attr = { treatment: row.treatment };
      const posted = row.entryId !== null;
      // One evaluation can resolve a key in one scope and fail it in another: counted once.
      const counted = addGaps(failures, date, attr, posted);
      if (!inRange(date)) continue;
      const used = json(row.rules) as { mode?: unknown; used?: { id: string }[] };
      const mode =
        typeof used.mode === 'string' && /^[a-z]+$/.test(used.mode) ? used.mode : '(none)';
      modes[mode] = (modes[mode] ?? 0) + 1;
      const perKey = new Map<string, string[]>();
      for (const use of used.used ?? []) {
        if (!safeId(use.id)) continue;
        const key = versionToKey.get(use.id) ?? use.id.split('/')[0]!;
        perKey.set(key, [...(perKey.get(key) ?? []), use.id]);
      }
      for (const [key, versions] of perKey) {
        const summary = ensure(key);
        summary.versions.push(...versions);
        if (counted.has(key)) continue;
        attribute(summary.exact, row.period ?? date.slice(0, 7), attr);
        summary.exact.proposals++;
        if (posted) summary.exact.posted++;
      }
    }
    const artifacts = db
      .query(
        `SELECT a.kind, a.period, a.created_at createdAt FROM acc_artifacts a
      WHERE EXISTS (SELECT 1 FROM acc_artifact_events e WHERE e.company_id=a.company_id AND e.artifact_id=a.id AND e.state='prepared')`,
      )
      .all() as Array<{ kind: string; period: string; createdAt: string }>;
    for (const row of artifacts)
      inferred(table.forms[row.kind] ?? [], row.period, row.createdAt, { form: row.kind });
    const payroll = db
      .query('SELECT month, created_at createdAt FROM acc_payroll_runs')
      .all() as Array<{ month: string; createdAt: string }>;
    for (const row of payroll)
      inferred(table.operations['payroll.runs.prepare']!.keys, row.month, row.createdAt, {
        operation: 'payroll.runs.prepare',
      });
    const commands = db
      .query('SELECT operation, created_at createdAt, result FROM acc_commands')
      .all() as Array<{ operation: string; createdAt: string; result: string }>;
    for (const row of commands) {
      const entry = table.operations[row.operation];
      if (entry?.evidence === 'commands')
        inferred(entry.keys, localDateOf(row.createdAt), row.createdAt, {
          operation: row.operation,
        });
      // Results of failed preparations can retain rule keys even without a proposal/artifact.
      const mirrored =
        /\.(propose|revise|request)$/.test(row.operation) ||
        row.operation.startsWith('proposals.') ||
        ['ledger.post', 'declarations.prepare', 'payroll.runs.prepare', 'actions.execute'].includes(
          row.operation,
        );
      if (!mirrored)
        addGaps(recordedGaps(json(row.result)), recordedDate(row.createdAt), {
          operation: row.operation,
        });
    }
    const otherFailures = [
      `SELECT l.result_json payload, r.month || '-01' date, 'payroll.runs.prepare' operation, NULL form FROM acc_payroll_lines l JOIN acc_payroll_runs r ON r.company_id=l.company_id AND r.id=l.run_id`,
      `SELECT preview_json payload, created_at date, operation, NULL form FROM acc_action_requests`,
      `SELECT e.result_json payload, e.created_at date, r.operation, NULL form FROM acc_action_executions e JOIN acc_action_requests r ON r.company_id=e.company_id AND r.id=e.request_id`,
      `SELECT e.detail payload, a.created_at date, 'declarations.prepare' operation, a.kind form FROM acc_artifact_events e JOIN acc_artifacts a ON a.company_id=e.company_id AND a.id=e.artifact_id WHERE e.detail IS NOT NULL AND json_valid(e.detail)`,
      `SELECT body_json payload, created_at date, action operation, NULL form FROM acc_audit`,
      `SELECT checks_json payload, coalesce(doc_date, created_at) date, 'documents.record' operation, NULL form FROM acc_documents WHERE checks_json IS NOT NULL`,
      `SELECT json_object('result', json(result), 'error', error) payload, created_at date, kind operation, NULL form FROM acc_jobs WHERE result IS NOT NULL OR error IS NOT NULL`,
      `SELECT result payload, created_at date, kind operation, NULL form FROM acc_outbox WHERE result IS NOT NULL`,
    ];
    for (const query of otherFailures) {
      const failures = db.query(query).all() as Array<{
        payload: string;
        date: string;
        operation: string;
        form: string | null;
      }>;
      for (const row of failures)
        addGaps(recordedGaps(json(row.payload)), recordedDate(row.date), {
          operation: row.operation,
          ...(row.form ? { form: row.form } : {}),
        });
    }
    for (const [operation, row] of Object.entries(table.operations)) {
      if (row.evidence !== 'always') continue;
      for (const key of row.keys) ensure(key).alwaysIncluded.push(operation);
    }
    const companies = db
      .query(
        `SELECT (SELECT f.value FROM acc_profile_facts f WHERE f.company_id=c.id AND f.axis='books.assurance'
        ORDER BY f.effective_from DESC, f.created_at DESC LIMIT 1) value FROM acc_companies c`,
      )
      .all() as Array<{ value: string | null }>;
    for (const { value } of companies) {
      const mode = assuranceModes[value ?? 'preview'] ?? 'preview';
      assurance[mode] = (assurance[mode] ?? 0) + 1;
    }
    // Complete by construction: a key the table does not reach here is still listed, last.
    for (const key of register.keys())
      if (!keys.has(key)) ensure(key).alwaysIncluded.push(registerOnly);
  } finally {
    db.close();
  }
  const ordered = (counts: Record<string, number>) =>
    Object.fromEntries(Object.entries(counts).sort());
  const tidy = <T extends Attributed>(counts: T): T => ({
    ...counts,
    byTreatment: ordered(counts.byTreatment),
    byForm: ordered(counts.byForm),
    byOperation: ordered(counts.byOperation),
    byPeriod: ordered(counts.byPeriod),
  });
  const rows = [...keys.values()]
    .map((row): KeyUsedSummary => ({
      ...row,
      tier: row.exact.count ? 'exact' : row.table.count ? 'table' : 'always',
      versions: [...new Set(row.versions)].sort(),
      inferredVersions: [...new Set(row.inferredVersions)].sort(),
      exact: tidy(row.exact),
      table: tidy(row.table),
      alwaysIncluded: row.alwaysIncluded.sort(),
    }))
    .sort((a, b) => keyTiers.indexOf(a.tier) - keyTiers.indexOf(b.tier) || compare(a.key, b.key));
  return {
    from: from ?? null,
    to: to ?? null,
    tiers: Object.fromEntries(
      keyTiers.map((tier) => [tier, rows.filter((row) => row.tier === tier).length]),
    ) as Record<KeyTier, number>,
    modes: ordered(modes),
    assurance: ordered(assurance),
    keys: rows,
    gaps: [...gaps.values()].sort((a, b) => compare(a.key, b.key)).map(tidy),
  };
}

/** One line per key, by tier and then by key; then one line per key of the failed reads. */
export function formatKeysUsedTable(report: KeysUsedReport): string {
  const counts = (record: Record<string, number>) =>
    Object.entries(record)
      .map(([name, count]) => `${name}=${count}`)
      .join(', ') || '-';
  const lines = [
    'Tier\tKey\tFamily\tRecorded versions\tRecorded reads\tTreatments\tForms\tOperations\tPeriods\tTable reads\tTable forms\tTable operations\tTable periods\tInferred versions\tAlways included (no record)',
  ];
  for (const row of report.keys)
    lines.push(
      [
        row.tier,
        row.key,
        row.family,
        row.versions.join(', ') || '-',
        row.exact.count,
        counts(row.exact.byTreatment),
        counts(row.exact.byForm),
        counts(row.exact.byOperation),
        counts(row.exact.byPeriod),
        row.table.count,
        counts(row.table.byForm),
        counts(row.table.byOperation),
        counts(row.table.byPeriod),
        row.inferredVersions.join(', ') || '-',
        row.alwaysIncluded.join(', ') || '-',
      ].join('\t'),
    );
  for (const row of report.gaps)
    lines.push(
      [
        'gap',
        row.key,
        row.family,
        '-',
        row.count,
        counts(row.byTreatment),
        counts(row.byForm),
        counts(row.byOperation),
        counts(row.byPeriod),
        '-',
        '-',
        '-',
        '-',
        '-',
        '-',
      ].join('\t'),
    );
  return lines.join('\n') + '\n';
}

/** The count of each tier, the exact first, as the CLI prints it on stderr. */
export function summarizeKeysUsed(report: KeysUsedReport): string {
  const { exact, table, always } = report.tiers;
  const modes =
    Object.entries(report.modes)
      .map(([mode, count]) => `${mode}=${count}`)
      .join(', ') || 'none';
  const assurance =
    Object.entries(report.assurance)
      .map(([mode, count]) => `${mode}=${count}`)
      .join(', ') || 'none';
  return `Keys: ${report.keys.length} (exact ${exact}, table ${table}, always ${always}); failed reads: ${report.gaps.length} keys; proposal modes: ${modes}; assurance: ${assurance}.`;
}

/** Refuse an output alias that could overwrite the books or the source snapshots. */
export function assertReportDestination(out: string, database: string) {
  const canonicalPath = (file: string): string =>
    existsSync(file)
      ? realpathSync(file)
      : path.join(canonicalPath(path.dirname(file)), path.basename(file));
  const output = canonicalPath(out);
  const db = canonicalPath(database);
  const sources = canonicalPath(path.resolve(import.meta.dir, '../../.sources'));
  if (
    [db, `${db}-wal`, `${db}-shm`].includes(output) ||
    output === sources ||
    output.startsWith(sources + path.sep)
  )
    throw new Error(`Protected output path: ${out}`);
  if (existsSync(output) && readFileSync(output).subarray(0, 16).toString() === 'SQLite format 3\0')
    throw new Error(`Refusing to overwrite database: ${out}`);
}

export async function runCli(argv: readonly string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: [...argv],
    allowPositionals: true,
    options: {
      db: { type: 'string' },
      from: { type: 'string' },
      to: { type: 'string' },
      out: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) {
    console.log(
      'Usage: bun scripts/rules/keys-used.ts --db <engine database file> [--from YYYY-MM-DD] [--to YYYY-MM-DD] [--out <file>]',
    );
    return 0;
  }
  if (positionals.length || !values.db) {
    console.error(
      'Usage: bun scripts/rules/keys-used.ts --db <engine database file> [--from YYYY-MM-DD] [--to YYYY-MM-DD] [--out <file>]',
    );
    return 2;
  }
  const from = values.from !== undefined ? parseLocalDate(values.from) : undefined;
  const to = values.to !== undefined ? parseLocalDate(values.to) : undefined;
  if (values.out !== undefined)
    assertReportDestination(path.resolve(values.out), path.resolve(values.db));
  const report = collectKeysUsed({
    dbPath: path.resolve(values.db),
    ...(from ? { from } : {}),
    ...(to ? { to } : {}),
  });
  process.stdout.write(formatKeysUsedTable(report));
  console.error(summarizeKeysUsed(report));
  if (values.out !== undefined) {
    const outPath = path.resolve(values.out);
    await mkdir(path.dirname(outPath), { recursive: true });
    await writeFile(outPath, JSON.stringify(report, null, 2) + '\n', 'utf8');
  }
  return 0;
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
