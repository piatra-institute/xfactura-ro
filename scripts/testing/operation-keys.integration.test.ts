// The proof of scripts/rules/operation-keys.json: every engine integration file on disk, each in
// its own process, under an observer of the register's reads (the scenario's invocations and the
// worker's projectors and jobs). It runs in the integration lane (`bun run test:integration`,
// after the engine's parts), or alone:
//   bun test scripts/testing/operation-keys.integration.test.ts
import { expect, test } from 'bun:test';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import tableJson from '../rules/operation-keys.json';
import { deriveOperationKeys, type OperationKeys } from '../rules/derive-operation-keys';
import { payrollRuleBranches } from './payroll-rule-branches';
import { treatmentReads } from './treatment-reads';
import { outsideInvocations, type Observation } from './observe-rules';

const table = tableJson as OperationKeys;
const root = path.resolve(import.meta.dir, '../..');
const derived = deriveOperationKeys();
const engineTests = path.join(root, 'packages/xfactura-api/test/engine');

/** Integration files kept out of the proof, each with its reason. */
const excluded: Record<string, string> = {};
/** Files whose tests also reach the engine past the scenario's `invoke`, so some reads belong to
 * no operation the harness can name: each must still be in a row of the table. */
const direct: Record<string, string> = {
  exit: 'calls operations through the HTTP and MCP app (createApp), not the scenario',
  formats: 'invokes engines it opens over the same books (engine.invoke), not the scenario',
  'personal-registers': 'calls operations through the HTTP app (createApp), not the scenario',
  'opening-items': 'runs templates.predict and proposals.sweepOne by hand, outside the worker',
};
// Every engine integration file, each run alone, with its own behavioral assertions: a new file
// is observed without being listed here.
const files = readdirSync(engineTests)
  .filter((name) => name.endsWith('.integration.test.ts'))
  .map((name) => name.slice(0, -'.integration.test.ts'.length))
  .filter((name) => !(name in excluded))
  .sort();

test('every return writer and outside-treatment operation is covered under observed synthetic reads', async () => {
  for (const name of [...Object.keys(excluded), ...Object.keys(direct)])
    expect(readdirSync(engineTests), `Listed but absent: ${name}.integration.test.ts`).toContain(
      `${name}.integration.test.ts`,
    );
  expect(files.length).toBeGreaterThan(60);
  const directory = mkdtempSync(path.join(tmpdir(), 'xfactura-observed-'));
  const all: Record<string, Observation> = {};
  const merge = (a: readonly string[], b: readonly string[]) => [...new Set([...a, ...b])].sort();
  const add = (name: string, row: Observation) => {
    const merged = (all[name] ??= {
      calls: 0,
      succeeded: 0,
      keys: [],
      unrecorded: [],
      refused: [],
    });
    merged.calls += row.calls;
    merged.succeeded += row.succeeded;
    merged.keys = merge(merged.keys, row.keys);
    merged.unrecorded = merge(merged.unrecorded, row.unrecorded);
    merged.refused = merge(merged.refused, row.refused);
  };
  const outside: Record<string, string[]> = {};
  try {
    // Three processes at a time: each file has its own, and the observations are merged by name.
    const waiting = [...files];
    const observe = async (file: string) => {
      const output = path.join(directory, `${file}.json`);
      for (let attempt = 1; attempt <= 3; attempt++) {
        const proc = Bun.spawn(
          [
            process.execPath,
            'test',
            '--timeout',
            '120000',
            'scripts/testing/observed-integration.test.ts',
          ],
          {
            cwd: root,
            env: { ...process.env, XFACTURA_RULE_READS: output, XFACTURA_RULE_CASE: file },
            stdout: 'pipe',
            stderr: 'pipe',
          },
        );
        const [stdout, stderr, status] = await Promise.all([
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
          proc.exited,
        ]);
        if ((status === 139 || stderr.includes('Segmentation fault')) && attempt < 3) continue;
        expect(status, `${file}\n${stdout}\n${stderr}`).toBe(0);
        console.log(
          `Observed ${file}: ${stderr.match(/\d+ pass/)?.[0] ?? 'passed'}${stderr.match(/\d+ skip/) ? ', ' + stderr.match(/\d+ skip/)![0] : ''}`,
        );
        break;
      }
      const observations = JSON.parse(readFileSync(output, 'utf8')) as Record<string, Observation>;
      for (const [name, row] of Object.entries(observations))
        if (name === outsideInvocations) outside[file] = row.keys;
        else add(name, row);
    };
    await Promise.all(
      Array.from({ length: 3 }, async () => {
        for (let file = waiting.shift(); file; file = waiting.shift()) await observe(file);
      }),
    );
    const payroll = all['payroll.runs.prepare']!;
    payroll.keys = [...new Set([...payroll.keys, ...(await payrollRuleBranches())])];
    // A treatment previewed (the micro-enterprise tax) and the worker's predictions, which
    // store no rule they read.
    const extra = await treatmentReads();
    for (const [name, keys] of Object.entries(extra))
      add(name, { calls: 1, succeeded: 1, keys, unrecorded: keys, refused: [] });
    expect(all['proposals.preview']?.keys).toContain('ro.micro.rate');
    expect(table.operations['proposals.preview']?.keys).toContain('ro.micro.rate');
    expect(table.operations['proposals.preview']?.evidence).toBe('always');
    expect(all['templates.predictions']?.keys.length ?? 0).toBeGreaterThan(0);
    // Every read happened inside an invocation or a worker run the harness attributes, except in
    // the files listed as reaching the engine another way (a listed file that no longer does is
    // to be unlisted); what those read is still in a row of the table.
    const inRows = new Set([
      ...Object.values(table.forms).flat(),
      ...Object.values(table.operations).flatMap((row) => row.keys),
    ]);
    for (const file of files)
      if (file in direct) {
        expect(outside[file]?.length ?? 0, `${file} reads nothing outside`).toBeGreaterThan(0);
        for (const key of outside[file] ?? [])
          expect(inRows.has(key), `${file}: ${key} read outside and in no row`).toBe(true);
      } else expect(outside[file] ?? [], `${file}: read outside an invocation`).toEqual([]);
    for (const kind of Object.keys(derived.forms))
      expect(all[`form:${kind}`]?.succeeded, kind).toBeGreaterThan(0);
    // Reads in no row and on no record, all of them at once: one run says everything to correct.
    const missing: Record<string, string[]> = {};
    const lacks = (name: string, keys: readonly string[]) => {
      if (keys.length) missing[name] = [...keys];
    };
    for (const [name, row] of Object.entries(all)) {
      if (name.startsWith('form:')) {
        // A writer a test registers for itself is not the engine's.
        if (!derived.forms[name.slice(5)]) continue;
        lacks(
          name,
          row.keys.filter((key) => !table.forms[name.slice(5)]?.includes(key)),
        );
        continue;
      }
      const entry = table.operations[name];
      if (entry) {
        lacks(
          name,
          row.keys.filter((key) => !entry.keys.includes(key)),
        );
        continue;
      }
      // An operation without a row (a treatment's propose, revise or post, the proposals' own
      // operations) records what it read in the proposals it returns; keys-used reads those.
      // A refused invocation is rolled back, so its reads are recorded nowhere (`refused`).
      lacks(name, row.unrecorded);
    }
    expect(missing, 'read, but in no table row and not recorded').toEqual({});
    const branches: Record<string, string[]> = {
      'form:D112': ['ro.payroll.minimum_wage', 'ro.payroll.minimum_wage_relief'],
      'form:D394': ['ro.declaration.rounding', 'ro.vat.rate'],
      'form:D300': ['ro.vat.oss.declarations'],
      'form:D406': ['ro.d406.oss', 'ro.vat.rate'],
      'form:D398': ['ro.deadline.shift'],
      'form:D204': ['ro.pit.norma'],
      'form:D212': ['ro.pit.norma', 'ro.payroll.minimum_wage'],
      'sales.issue': ['ro.vat.rate.reduced'],
      // The run's own reads the review lists, beyond what payroll.recognize records.
      'payroll.runs.prepare': [
        'ro.payroll.cas.rate',
        'ro.payroll.cass.rate',
        'ro.payroll.income_tax.rate',
        'ro.payroll.personal_deduction',
        'ro.payroll.supplementary_deduction',
        'ro.payroll.tax_base_rounding',
        'ro.payroll.benefit.limits',
        'ro.payroll.benefit.car',
        'ro.payroll.voucher.limits',
        'ro.payroll.mandate.deduction',
        'ro.payroll.correction.retroactive',
        'ro.sick.percent',
      ],
    };
    for (const [name, keys] of Object.entries(branches))
      for (const key of keys)
        expect(all[name]?.keys, `Unexercised branch ${name}: ${key}`).toContain(key);
    // The reads outside treatments the review names (engine.ts, the close checks, the work
    // detectors and the modules given a rule context), each exercised to the point it reads.
    for (const name of [
      'work.list',
      'closure.evaluate',
      'obligations.calendar',
      'periods.close.request',
      'years.close.request',
      'pfa.fiscalRegister',
      'taxaccount.position',
      'taxaccount.reconcile',
      'yearend.review',
      'vat.etva.check',
      'determinations.evaluate',
      'determinations.propose',
      'vat.registration',
      'etransport.list',
      'vat.proRata.compute',
      'vat.capitalGoods.register',
      'documents.record',
      'sales.issue',
      'payroll.runs.prepare',
    ])
      expect(all[name]?.keys.length ?? 0, `Unexercised operation ${name}`).toBeGreaterThan(0);
    // The close checks read cash VAT, PIT and the tax account; the year-end checks the FX date.
    for (const key of [
      'ro.vat.cash.ceiling',
      'ro.pit.natures',
      'ro.taxaccount.accounts',
      'ro.fx.rate_date.closing',
    ])
      expect(all['periods.close.request']?.keys, `Unexercised close check: ${key}`).toContain(key);
    // Intrastat's data reads no rule on the corpus's companies; it is still called.
    expect(all['intrastat.data']?.calls, 'Unexercised operation intrastat.data').toBeGreaterThan(0);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}, 1_800_000);
