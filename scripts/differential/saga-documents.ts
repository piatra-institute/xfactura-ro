import { lstat, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  MappingError,
  privateMappingPath,
  writePrivateJsonFile,
} from '../../packages/xfactura-replay/src/mapping';
import {
  isValidIsoDate,
  readSagaDocuments,
  SagaDocumentsError,
  summarizeSagaDocuments,
} from '../../packages/xfactura-replay/src/read/saga-documents';

export interface SagaDocumentsCliArguments {
  folder: string;
  from?: string;
  to?: string;
  asOf?: string;
  out?: string;
}

export function parseSagaDocumentsArguments(args: string[]): SagaDocumentsCliArguments {
  const positional: string[] = [];
  const flags = new Map<string, string>();

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg.startsWith('-')) {
      const next = args[++i];
      if (
        !['--from', '--to', '--as-of', '--out'].includes(arg) ||
        !next ||
        next.startsWith('-') ||
        flags.has(arg)
      )
        throw new SagaDocumentsError('SAGA_DOCUMENTS_USAGE');
      flags.set(arg, next);
    } else if (arg === '') {
      throw new SagaDocumentsError('SAGA_DOCUMENTS_USAGE');
    } else {
      positional.push(arg);
    }
  }

  if (positional.length !== 1) throw new SagaDocumentsError('SAGA_DOCUMENTS_USAGE');
  const from = flags.get('--from');
  const to = flags.get('--to');
  const asOf = flags.get('--as-of');
  const out = flags.get('--out');
  if (
    (from !== undefined && !isValidIsoDate(from)) ||
    (to !== undefined && !isValidIsoDate(to)) ||
    (asOf !== undefined && !isValidIsoDate(asOf)) ||
    (from !== undefined && to !== undefined && from > to)
  )
    throw new SagaDocumentsError('SAGA_DOCUMENTS_USAGE');

  return {
    folder: positional[0]!,
    ...(from !== undefined ? { from } : {}),
    ...(to !== undefined ? { to } : {}),
    ...(asOf !== undefined ? { asOf } : {}),
    ...(out !== undefined ? { out } : {}),
  };
}

const absent = (error: unknown) =>
  error instanceof Error && 'code' in error && error.code === 'ENOENT';

function within(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`));
}

function strictInside(root: string, child: string): boolean {
  const rel = relative(root, child);
  return rel !== '' && !isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`);
}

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

async function preflightPrivateOutput(
  outOption: string,
  dumpPath: string,
  repository: string,
): Promise<void> {
  const privateRoot = resolve(repository, '.private');
  const outPath = resolve(repository, outOption);
  if (!strictInside(privateRoot, outPath)) {
    await privateMappingPath(outOption, repository);
    return;
  }

  // Reject existing nested symlinks under .private before checking overlap or creating folders.
  try {
    const rootInfo = await lstat(privateRoot);
    if (!rootInfo.isDirectory() && !rootInfo.isSymbolicLink()) {
      throw new MappingError('MAPPING_OUTPUT_UNSAFE');
    }
    const physicalPrivateRoot = await realpath(privateRoot);
    const parts = relative(privateRoot, outPath).split(sep).filter(Boolean);
    let current = privateRoot;
    for (let index = 0; index < parts.length; index++) {
      current = join(current, parts[index]!);
      let info;
      try {
        info = await lstat(current);
      } catch (error: unknown) {
        if (absent(error)) break;
        throw error;
      }
      if (index < parts.length - 1) {
        if (
          !info.isDirectory() ||
          info.isSymbolicLink() ||
          !strictInside(physicalPrivateRoot, await realpath(current))
        ) {
          throw new MappingError('MAPPING_OUTPUT_UNSAFE');
        }
      } else if (info.isSymbolicLink()) {
        throw new MappingError('MAPPING_OUTPUT_UNSAFE');
      }
    }
  } catch (error: unknown) {
    if (error instanceof MappingError) throw error;
    if (!absent(error)) throw new MappingError('MAPPING_OUTPUT_UNAVAILABLE');
  }

  if (within(dumpPath, outPath) || within(outPath, dumpPath)) {
    throw new SagaDocumentsError('SAGA_DOCUMENTS_OUTPUT_OVERLAP');
  }

  let canonicalDump: string;
  let canonicalOut: string;
  try {
    [canonicalDump, canonicalOut] = await Promise.all([
      canonicalFuturePath(dumpPath),
      canonicalFuturePath(outPath),
    ]);
  } catch {
    throw new MappingError('MAPPING_OUTPUT_UNAVAILABLE');
  }
  if (within(canonicalDump, canonicalOut) || within(canonicalOut, canonicalDump)) {
    throw new SagaDocumentsError('SAGA_DOCUMENTS_OUTPUT_OVERLAP');
  }

  await privateMappingPath(outOption, repository);
}

export async function runSagaDocumentsCli(
  args: string[],
  repository = process.cwd(),
  writeStdout: (chunk: string) => void = (chunk) => void process.stdout.write(chunk),
): Promise<number> {
  const options = parseSagaDocumentsArguments(args);
  const dumpPath = resolve(repository, options.folder);
  if (options.out !== undefined) {
    // Validate the .private output boundary and dump non-overlap before reading any dump files.
    await preflightPrivateOutput(options.out, dumpPath, repository);
  }
  const model = await readSagaDocuments(dumpPath, {
    ...(options.from !== undefined ? { from: options.from } : {}),
    ...(options.to !== undefined ? { to: options.to } : {}),
    ...(options.asOf !== undefined ? { asOf: options.asOf } : {}),
  });
  if (options.out !== undefined) {
    await writePrivateJsonFile(options.out, model, repository);
  }
  const summary = summarizeSagaDocuments(model);
  writeStdout(`${JSON.stringify(summary, null, 2)}\n`);
  return 0;
}

export interface SagaDocumentsCliIo {
  repository?: string;
  stdout?: (chunk: string) => void;
  stderr?: (chunk: string) => void;
  run?: (
    args: string[],
    repository?: string,
    writeStdout?: (chunk: string) => void,
  ) => Promise<number>;
}

export async function mainSagaDocumentsCli(
  args: string[],
  io: SagaDocumentsCliIo = {},
): Promise<number> {
  const writeStdout = io.stdout ?? ((chunk: string) => void process.stdout.write(chunk));
  const writeStderr = io.stderr ?? ((chunk: string) => void process.stderr.write(chunk));
  const runner = io.run ?? runSagaDocumentsCli;
  try {
    return await runner(args, io.repository, writeStdout);
  } catch (error: unknown) {
    // Filesystem and JSON parser exceptions can quote paths or source values: print codes only.
    const code =
      error instanceof SagaDocumentsError || error instanceof MappingError
        ? error.code
        : 'SAGA_DOCUMENTS_FAILED';
    writeStderr(`${code}\n`);
    return 1;
  }
}

if (import.meta.main) {
  void mainSagaDocumentsCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
