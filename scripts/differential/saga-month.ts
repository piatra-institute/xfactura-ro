/**
 * Books one month of a SAGA dump's invoices through the engine's own treatments, on a private
 * engine of its own, and compares each posted entry with the accountant's note. With `--alias`,
 * the books open with the closing balances of the D406 filed for the month before, found as
 * `journal.ts` finds a company's filings: the mapping in `.private/mapping/<alias>.json`, the
 * corpus in `.private/corpus/manifest.json`, the lab assumptions of `--lab-assumptions`.
 *
 * Usage:
 *   bun scripts/differential/saga-month.ts <saga-dump-dir> --month YYYY-MM --out <dir under .private> [--replace] [--assumptions <file under .private>] [--alias <alias> [--lab-assumptions <file under .private>]]
 *
 * Writes `summary.json`, `opening.json`, `statements/statement-<n>.json`,
 * `invoices/<direction>-<id>.json` and `settlements/note-<id>.json` under `--out`, each passed
 * through `redactCnps` (no CNP in them), with the engine's database in `engine/`; every file is
 * mode 0600 and every folder 0700. An `--out` folder that holds anything is refused unless
 * `--replace` is given. Stdout prints the summary: counts and codes only. Stderr prints error
 * codes only; with `XFACTURA_REPLAY_DEBUG=1`, also the failure's stack frames, without its
 * message.
 */
import { lstat, readdir, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { addDays, monthEnd, monthStart, type Month } from '../../packages/xfactura-core/src/time';
import { defaultRegister } from '../../packages/xfactura-api/source/engine/engine';
import {
  MappingError,
  privateMappingPath,
  readMappingFile,
  readSagaDump,
} from '../../packages/xfactura-replay/src/mapping';
import { readCompanyFilingDocuments } from '../../packages/xfactura-replay/src/mapping/corpus';
import {
  MonthError,
  noAssumptions,
  readMonthAssumptions,
} from '../../packages/xfactura-replay/src/month/assumptions';
import {
  bookSagaMonth,
  monthCompany,
  type MonthFilings,
  type MonthRun,
} from '../../packages/xfactura-replay/src/month/driver';
import {
  readAccountOpenings,
  readPartnerAddresses,
  readSociety,
  readYearJournal,
} from '../../packages/xfactura-replay/src/month/dump';
import { redactCnps } from '../../packages/xfactura-replay/src/month/redact';
import {
  readSagaDocuments,
  SagaDocumentsError,
} from '../../packages/xfactura-replay/src/read/saga-documents';
import {
  applyLabAssumptions,
  AssumptionError,
} from '../../packages/xfactura-replay/src/run/assumptions';
import { ReplayError, selectPeriods } from '../../packages/xfactura-replay/src/run/driver';
import { openReplayEngine } from '../../packages/xfactura-replay/src/run/engine';
import {
  emptyDirectory,
  engineSecret,
  readAssumptionsFile,
  writePrivate,
} from '../../packages/xfactura-replay/src/run/private-files';
import { ReplayMapping } from '../../packages/xfactura-replay/src/run/view';

export interface SagaMonthArguments {
  folder: string;
  month: string;
  out: string;
  assumptions?: string;
  alias?: string;
  labAssumptions?: string;
  /** Whether an `--out` folder that holds an earlier run may be emptied. */
  replace: boolean;
}

const flagNames = ['--month', '--out', '--assumptions', '--alias', '--lab-assumptions'];

export function parseSagaMonthArguments(args: string[]): SagaMonthArguments {
  const positional: string[] = [];
  const flags = new Map<string, string>();
  let replace = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--replace') {
      if (replace) throw new MonthError('SAGA_MONTH_USAGE');
      replace = true;
    } else if (arg.startsWith('-')) {
      const next = args[++i];
      if (!flagNames.includes(arg) || !next || next.startsWith('-') || flags.has(arg))
        throw new MonthError('SAGA_MONTH_USAGE');
      flags.set(arg, next);
    } else if (arg === '') throw new MonthError('SAGA_MONTH_USAGE');
    else positional.push(arg);
  }
  const month = flags.get('--month');
  const out = flags.get('--out');
  if (positional.length !== 1 || !month || !/^\d{4}-(0[1-9]|1[0-2])$/.test(month) || !out)
    throw new MonthError('SAGA_MONTH_USAGE');
  const assumptions = flags.get('--assumptions');
  const alias = flags.get('--alias');
  const labAssumptions = flags.get('--lab-assumptions');
  if (
    (alias !== undefined && !/^[a-z][a-z0-9_-]{0,63}$/.test(alias)) ||
    (labAssumptions !== undefined && alias === undefined)
  )
    throw new MonthError('SAGA_MONTH_USAGE');
  return {
    folder: positional[0]!,
    month,
    out,
    replace,
    ...(assumptions !== undefined ? { assumptions } : {}),
    ...(alias !== undefined ? { alias } : {}),
    ...(labAssumptions !== undefined ? { labAssumptions } : {}),
  };
}

const absent = (error: unknown) =>
  error instanceof Error && 'code' in error && error.code === 'ENOENT';
const within = (parent: string, child: string) => {
  const rel = relative(parent, child);
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`));
};
const strictlyInside = (root: string, child: string) => child !== root && within(root, child);

async function canonicalFuturePath(target: string): Promise<string> {
  const absolute = resolve(target);
  try {
    return await realpath(absolute);
  } catch (error: unknown) {
    if (!absent(error)) throw error;
    const parent = dirname(absolute);
    if (parent === absolute) return absolute;
    return join(await canonicalFuturePath(parent), basename(absolute));
  }
}

/** Refuses an output folder outside `.private/`, redirected by a symlink, overlapping the dump,
 * or holding anything when `replace` is not given, before anything is read or written. */
async function preflightOutput(
  out: string,
  dump: string,
  repository: string,
  replace: boolean,
): Promise<string> {
  const privateRoot = resolve(repository, '.private');
  const target = resolve(repository, out);
  if (!strictlyInside(privateRoot, target))
    throw new MappingError('MAPPING_OUTPUT_OUTSIDE_PRIVATE');
  try {
    const info = await lstat(target);
    if (!info.isDirectory() || info.isSymbolicLink())
      throw new MappingError('MAPPING_OUTPUT_UNSAFE');
    if (!replace && (await readdir(target)).length)
      throw new MonthError('SAGA_MONTH_OUTPUT_NOT_EMPTY');
  } catch (error: unknown) {
    if (error instanceof MappingError || error instanceof MonthError) throw error;
    if (!absent(error)) throw new MappingError('MAPPING_OUTPUT_UNAVAILABLE');
  }
  if (within(dump, target) || within(target, dump))
    throw new MonthError('SAGA_MONTH_OUTPUT_OVERLAP');
  let canonicalDump: string;
  let canonicalOut: string;
  try {
    [canonicalDump, canonicalOut] = await Promise.all([
      canonicalFuturePath(dump),
      canonicalFuturePath(target),
    ]);
  } catch {
    throw new MappingError('MAPPING_OUTPUT_UNAVAILABLE');
  }
  if (within(canonicalDump, canonicalOut) || within(canonicalOut, canonicalDump))
    throw new MonthError('SAGA_MONTH_OUTPUT_OVERLAP');
  // Makes the folder and checks that no part of it below `.private/` is a symlink.
  await privateMappingPath(join(target, 'summary.json'), repository);
  return target;
}

/** A record as it is written or printed: every CNP in it replaced by a marker, each of the
 * codes the driver read as a person's as it is written (`MonthRun.cnpCodes`). */
const written = (value: unknown, codes: readonly string[] = []) =>
  `${JSON.stringify(redactCnps(value, codes), null, 2)}\n`;
const safeName = (value: string) => {
  if (!/^[0-9A-Za-z_-]{1,64}$/.test(value)) throw new MonthError('SAGA_MONTH_ID_UNSAFE');
  return value;
};

/** The run's records under `out`, each through `text` (no CNP): every file but the engine's is
 * rewritten. */
export async function writeMonthRun(out: string, result: MonthRun): Promise<void> {
  const codes = result.cnpCodes ?? [];
  const text = (value: unknown) => written(value, codes);
  await writePrivate(join(out, 'opening.json'), text(result.opening));
  const statements = await emptyDirectory(out, 'statements');
  for (const [index, record] of result.statements.entries())
    await writePrivate(join(statements, `statement-${index + 1}.json`), text(record));
  const invoices = await emptyDirectory(out, 'invoices');
  for (const record of result.invoices)
    await writePrivate(
      join(invoices, `${record.direction}-${safeName(record.id)}.json`),
      text(record),
    );
  const settlements = await emptyDirectory(out, 'settlements');
  for (const record of result.settlements)
    await writePrivate(join(settlements, `note-${safeName(record.noteId)}.json`), text(record));
  await writePrivate(join(out, 'summary.json'), text(result.summary));
}

export async function runSagaMonthCli(
  args: string[],
  repository = process.cwd(),
  writeStdout: (chunk: string) => void = (chunk) => void process.stdout.write(chunk),
): Promise<number> {
  const options = parseSagaMonthArguments(args);
  const dumpPath = resolve(repository, options.folder);
  const out = await preflightOutput(options.out, dumpPath, repository, options.replace);
  const assumptions = options.assumptions
    ? await readMonthAssumptions(
        resolve(repository, options.assumptions),
        resolve(repository, '.private'),
      )
    : noAssumptions();
  const society = await readSociety(dumpPath);
  const company = monthCompany(society, assumptions);
  const month = options.month as Month;
  const first = monthStart(month) as string;
  const last = monthEnd(month) as string;
  const previousEnd = addDays(monthStart(month), -1) as string;
  const filings = options.alias
    ? await readFilings(repository, options.alias, options.labAssumptions, company.cui, {
        previousMonth: previousEnd.slice(0, 7),
        month: options.month,
        previousEnd,
        last,
      })
    : ({ status: 'none', code: 'OPENING_ALIAS_MISSING' } as const);
  // Settlements up to the month's start are what the opening's items have already had.
  const documents = await readSagaDocuments(dumpPath, { asOf: previousEnd });
  const dump = await readSagaDump(dumpPath);
  // The year's journal up to the month's end, and the year's opening balances: SAGA's own
  // balance of an account the filing holds only as its synthetic.
  const journal = await readYearJournal(
    dumpPath,
    `${options.month.slice(0, 4)}-01-01`,
    first,
    last,
  );
  const accountOpenings = await readAccountOpenings(dumpPath);
  const addresses = await readPartnerAddresses(dumpPath);
  // Each run starts from an empty database, sealed with the folder's own key. What the engine
  // writes (its database, its journal and its objects) is the owner's alone, as the records are.
  const mask = process.umask(0o077);
  let result: MonthRun;
  try {
    const engine = await emptyDirectory(out, 'engine');
    const secret = await engineSecret(out);
    result = await bookSagaMonth({
      documents,
      dump,
      society,
      journal,
      accountOpenings,
      addresses,
      filings,
      month: options.month,
      assumptions,
      open: (clock) =>
        openReplayEngine(engine, {
          secret,
          seed: `saga-month:${options.month}`,
          clock,
          register: defaultRegister(),
        }),
    });
  } finally {
    process.umask(mask);
  }
  await writeMonthRun(out, result);
  writeStdout(written(result.summary, result.cnpCodes));
  return 0;
}

/**
 * The company's filings for the month before and the month, with the mapping that reads them:
 * found as `journal.ts` finds them, the mapping's company being the dump's.
 */
export async function readFilings(
  repository: string,
  alias: string,
  labAssumptions: string | undefined,
  cui: string,
  months: { previousMonth: string; month: string; previousEnd: string; last: string },
): Promise<MonthFilings> {
  const mapping = await readMappingFile(`.private/mapping/${alias}.json`, repository);
  if (!mapping) throw new MonthError('MAPPING_MISSING');
  if (mapping.company.replace(/\s+/g, '').replace(/^RO/i, '') !== cui)
    throw new MonthError('MONTH_MAPPING_COMPANY_MISMATCH');
  const lab = labAssumptions
    ? await readAssumptionsFile(
        resolve(repository, labAssumptions),
        resolve(repository, '.private'),
      )
    : undefined;
  const corpus = await readCompanyFilingDocuments(
    mapping.company,
    join(repository, '.private/corpus/manifest.json'),
  );
  const { periods } = selectPeriods(corpus, { from: months.previousMonth, to: months.month });
  const filed = periods.map((period) => period.filing.filed);
  const assumed = applyLabAssumptions(mapping, filed, lab);
  return {
    status: 'read',
    view: new ReplayMapping(assumed.mapping, assumed.applied),
    // An unresolved bank or cash synthetic (531, which takes no entries), or a filed line on one,
    // the driver may still open from SAGA's own accounts under it: the month replays no filed
    // transaction.
    blockers: assumed.blockers.map((problem) => {
      const index = /^accounts\.(\d+)(\.|$)/.exec(problem.path)?.[1];
      const id =
        index !== undefined
          ? assumed.mapping.accounts[Number(index)]?.sourceId
          : problem.path.startsWith('filed.')
            ? valueAt(filed, problem.path.slice('filed.'.length))
            : undefined;
      const entry = assumed.mapping.accounts.find((item) => item.sourceId === id);
      const treasury =
        typeof id === 'string' &&
        entry?.target.status === 'unresolved' &&
        entry.target.reason === 'ACCOUNT_NOT_POSTABLE' &&
        /^(512|531)\d*$/.test(id)
          ? id
          : null;
      return {
        code: problem.code,
        path: problem.path,
        sourceId: typeof id === 'string' ? id : null,
        treasury,
      };
    }),
    previous: periods.find((period) => period.end === months.previousEnd)?.filing ?? null,
    current: periods.find((period) => period.end === months.last)?.filing ?? null,
  };
}

/** The value a dotted path names in an object, as the mapping check writes its paths. */
function valueAt(root: unknown, path: string): unknown {
  let value = root;
  for (const key of path.split('.')) {
    if (value === null || typeof value !== 'object') return undefined;
    value = (value as Record<string, unknown>)[key];
  }
  return value;
}

export interface SagaMonthCliIo {
  repository?: string;
  stdout?: (chunk: string) => void;
  stderr?: (chunk: string) => void;
}

export async function mainSagaMonthCli(args: string[], io: SagaMonthCliIo = {}): Promise<number> {
  const writeStderr = io.stderr ?? ((chunk: string) => void process.stderr.write(chunk));
  try {
    return await runSagaMonthCli(args, io.repository, io.stdout);
  } catch (error: unknown) {
    // Engine, parser and file system messages can quote source values or paths: codes only.
    const code =
      error instanceof MonthError ||
      error instanceof SagaDocumentsError ||
      error instanceof MappingError ||
      error instanceof ReplayError ||
      error instanceof AssumptionError
        ? error.code
        : 'SAGA_MONTH_FAILED';
    writeStderr(`${code}\n`);
    // Where it failed, never what it read: the stack's frames, without the message.
    if (process.env.XFACTURA_REPLAY_DEBUG === '1' && error instanceof Error && error.stack)
      writeStderr(
        `${error.stack
          .split('\n')
          .filter((line) => /^\s+at /.test(line))
          .join('\n')}\n`,
      );
    return 1;
  }
}

if (import.meta.main) {
  void mainSagaMonthCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
