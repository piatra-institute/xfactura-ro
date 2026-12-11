// Runs the core, web, scripts and engine integration tests one file at a time at a target date
// via scripts/testing/clock.ts, then checks any failing files against today's clock.
//   bun scripts/rules/at-date.ts <YYYY-MM-DD>
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { parseLocalDate } from '../../packages/xfactura-core/src/time';

const repoRoot = path.resolve(import.meta.dir, '../..');
const clockPreload = path.join(repoRoot, 'scripts/testing/clock.ts');

const rootTestRoots = [
  'packages/xfactura-core/test',
  'packages/xfactura-web/test',
  'scripts/rules',
  'scripts/review',
  'scripts/sources',
];

function collectTestFiles(dir: string, out: string[]) {
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir).sort()) {
    const full = path.join(dir, name);
    const stat = statSync(full);
    if (stat.isDirectory()) collectTestFiles(full, out);
    else if (/\.test\.tsx?$/.test(name)) out.push(path.relative(repoRoot, full));
  }
}

export function discoverTestFiles(): string[] {
  const files: string[] = [];
  for (const rel of rootTestRoots) {
    collectTestFiles(path.join(repoRoot, rel), files);
  }
  const integrationDir = path.join(repoRoot, 'packages/xfactura-api/test/engine');
  if (existsSync(integrationDir)) {
    for (const name of readdirSync(integrationDir).sort()) {
      if (name.endsWith('.integration.test.ts')) {
        files.push(path.join('packages/xfactura-api/test/engine', name));
      }
    }
  }
  return files;
}

interface RunOutcome {
  exitCode: number | null;
  failedTests: string[];
  output: string;
}

function runTestFile(file: string, date: string | null): RunOutcome {
  const args = [
    'bun',
    'test',
    '--timeout',
    '120000',
    ...(date !== null ? ['--preload', clockPreload] : []),
    file,
  ];
  const env =
    date !== null
      ? { ...process.env, XFACTURA_TEST_NOW: date }
      : Object.fromEntries(
          Object.entries(process.env).filter(([key]) => key !== 'XFACTURA_TEST_NOW'),
        );

  for (let attempt = 1; ; attempt++) {
    const run = Bun.spawnSync(args, {
      cwd: repoRoot,
      env,
      stdout: 'pipe',
      stderr: 'pipe',
    });
    if (run.signalCode && attempt <= 2) {
      console.error(
        `Bun crashed (${run.signalCode}) on ${file}; running it again (attempt ${attempt + 1}).`,
      );
      continue;
    }
    const output = `${run.stdout.toString()}\n${run.stderr.toString()}`;
    const failedTests = output
      .split(/\r?\n/)
      .filter((line) => line.startsWith('(fail) '))
      .map((line) =>
        line
          .slice('(fail) '.length)
          .replace(/\s+\[\d+(?:\.\d+)?ms\]$/, '')
          .trim(),
      );
    return {
      exitCode: run.exitCode,
      failedTests,
      output,
    };
  }
}

function spawnsSubprocess(file: string): boolean {
  const source = readFileSync(path.join(repoRoot, file), 'utf8');
  return /\b(?:Bun\.spawn|Bun\.spawnSync|spawnSync|execSync|execFileSync|child_process)\b/.test(
    source,
  );
}

export async function runAtDate(dateString: string): Promise<number> {
  const date = parseLocalDate(dateString);
  const files = discoverTestFiles();
  const dateOnlyFailures: Array<{
    file: string;
    failedTests: string[];
    spawnsChild: boolean;
  }> = [];
  const bothFailures: Array<{
    file: string;
    atDateTests: string[];
    todayTests: string[];
    spawnsChild: boolean;
  }> = [];
  const spawnFiles: string[] = [];

  for (let i = 0; i < files.length; i++) {
    const file = files[i]!;
    const spawnsChild = spawnsSubprocess(file);
    if (spawnsChild) spawnFiles.push(file);
    const atDate = runTestFile(file, date);
    if (atDate.exitCode === 0) continue;

    const today = runTestFile(file, null);
    if (today.exitCode === 0) {
      dateOnlyFailures.push({
        file,
        failedTests: atDate.failedTests,
        spawnsChild,
      });
    } else {
      bothFailures.push({
        file,
        atDateTests: atDate.failedTests,
        todayTests: today.failedTests,
        spawnsChild,
      });
    }
  }

  console.log(`Checked ${files.length} test files at ${date}.`);
  console.log(`Failed at ${date} and passed today: ${dateOnlyFailures.length} file(s).`);
  for (const item of dateOnlyFailures) {
    const spawnNote = item.spawnsChild ? ' [spawns child process]' : '';
    console.log(`- ${item.file}${spawnNote}`);
    for (const testName of item.failedTests) {
      console.log(`  - ${testName}`);
    }
  }
  if (bothFailures.length) {
    console.log(`Failed both at ${date} and today: ${bothFailures.length} file(s).`);
    for (const item of bothFailures) {
      const spawnNote = item.spawnsChild ? ' [spawns child process]' : '';
      console.log(`- ${item.file}${spawnNote}`);
      for (const testName of item.atDateTests) {
        console.log(`  - at ${date}: ${testName}`);
      }
      for (const testName of item.todayTests) {
        console.log(`  - today: ${testName}`);
      }
    }
  }
  if (spawnFiles.length) {
    console.log(
      `Test files spawning child processes (preload does not reach child processes): ${spawnFiles.join(', ')}`,
    );
  }
  return dateOnlyFailures.length || bothFailures.length ? 1 : 0;
}

if (import.meta.main) {
  const { values, positionals } = parseArgs({
    args: process.argv.slice(2),
    allowPositionals: true,
    options: {
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) {
    console.log('Usage: bun scripts/rules/at-date.ts <YYYY-MM-DD>');
    process.exit(0);
  }
  if (positionals.length !== 1) {
    console.error('Usage: bun scripts/rules/at-date.ts <YYYY-MM-DD>');
    process.exit(2);
  }
  runAtDate(positionals[0]!).then(
    (code) => process.exit(code),
    (error: unknown) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exit(2);
    },
  );
}
