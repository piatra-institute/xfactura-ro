import { afterAll, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { invoiceXml } from '../../packages/xfactura-api/test/engine/fixtures/invoice';
import { journal, scenario, type Scenario } from '../../packages/xfactura-api/test/engine/scenario';
import { roRegister } from '../../packages/xfactura-core/src/ro/register';
import { parseLocalDate } from '../../packages/xfactura-core/src/time';
import { collectKeysUsed, openBooksReadOnly, type KeysUsedReport } from './keys-used';

const root = fileURLToPath(new URL('../../', import.meta.url));
const open: Scenario[] = [];
const scratch = mkdtempSync(join(tmpdir(), 'xfactura-keys-used-'));

afterAll(async () => {
  await Promise.all(open.map((s) => s.dispose()));
  rmSync(scratch, { recursive: true, force: true });
});

test('collects keys, versions, counts, date filter and omits company, party, document and amounts', async () => {
  const companyName = 'Societate Sintetica Unica SRL';
  const companyCui = '18547290';
  const partyCui = '22334455';
  const partyName = `Companie ${partyCui}`;
  const octNumber = 'SYN-OCT-901';
  const novNumber = 'SYN-NOV-902';

  const s = await scenario({ name: companyName, cui: companyCui });
  open.push(s);

  await s.invoke(s.owner, 'profile.record', {
    axis: 'vat.status',
    value: 'normal_vat',
    effectiveFrom: '2026-01-01',
    evidenceId: (await s.evidence('certificat.pdf')).id,
  });
  await s.invoke(s.owner, 'sales.seller.record', {
    details: {
      name: companyName,
      vatId: `RO${companyCui}`,
      address: { lines: ['Str. Test 1'], city: 'Galați', subdivision: 'RO-GL', country: 'RO' },
    },
  });

  await s.book(
    'ledger.general',
    journal(
      (await s.evidence('extras-numerar.pdf')).id,
      [
        { account: '5311', side: 'D', amount: '2500.00' },
        { account: '5121', side: 'C', amount: '2500.00' },
      ],
      { date: '2026-10-01' },
    ),
  );

  const importAndBookInvoice = async (
    number: string,
    date: string,
    net: string,
    tax: string,
    gross: string,
  ) => {
    const { id } = await s.invoke<{ id: string }>(s.owner, 'evidence.record', {
      filename: `${number}.xml`,
      mediaType: 'application/xml',
      base64: Buffer.from(
        invoiceXml({
          company: companyCui,
          counterparty: partyCui,
          number,
          date,
          net,
          tax,
          gross,
        }),
      ).toString('base64'),
    });
    const doc = await s.invoke<{ id: string; partyId: string }>(s.owner, 'invoices.import', {
      evidenceId: id,
    });
    await s.book('invoices.recognize', { documentId: doc.id, account: '628' });
    return doc;
  };

  const octInvoice = await importAndBookInvoice(
    octNumber,
    '2026-10-15',
    '412.34',
    '86.59',
    '498.93',
  );
  const [payable] = await s.list<{ id: string }>(s.owner, 'openItems.list', { kind: 'payable' });
  await s.book('cash.record', {
    account: '5311',
    date: '2026-10-16',
    direction: 'payment',
    number: 'DP-SYN-77',
    partyId: octInvoice.partyId,
    allocations: [{ openItem: payable!.id, amount: '498.93' }],
    evidenceId: (await s.evidence('dp-syn-77.pdf')).id,
  });

  await s.invoke(s.owner, 'declarations.prepare', {
    kind: 'D300',
    period: '2026-10',
    options: {
      declarant: { lastName: 'Popescu', firstName: 'Ana', role: 'Administrator' },
      caen: '6201',
      bank: 'Banca Exemplu',
      account: 'RO49AAAA1B31007593840000',
    },
  });

  await importAndBookInvoice(novNumber, '2026-11-12', '700.00', '147.00', '847.00');

  const dbPath = join(s.directory, 'books.db');
  const full = collectKeysUsed({ dbPath });
  const byKey = new Map(full.keys.map((item) => [item.key, item]));

  expect(byKey.get('ro.vat.rate')).toMatchObject({
    family: 'vat',
    tier: 'exact',
    versions: ['ro.vat.rate/S/2025-08-01'],
    exact: { proposals: 2, posted: 2, gaps: 0, byTreatment: { 'invoices.recognize': 2 } },
    table: { declarations: 1, byForm: { D300: 1 } },
  });
  expect(byKey.get('ro.cash.limits')).toMatchObject({
    family: 'cash',
    tier: 'exact',
    versions: ['ro.cash.limits/2026-01-01'],
    exact: { proposals: 1, posted: 1, byTreatment: { 'cash.record': 1 } },
  });
  // Read by the return only (and, the table says, possibly by a posting, which can evaluate a
  // treatment): the table adds it, with the version it would resolve to.
  expect(byKey.get('ro.declaration.rounding')).toMatchObject({
    tier: 'table',
    versions: [],
    inferredVersions: ['ro.declaration.rounding/2016-01-01'],
    exact: { count: 0 },
    table: { declarations: 1, byForm: { D300: 1 } },
  });
  expect(byKey.get('ro.declaration.rounding')?.table.byOperation['ledger.post']).toBeGreaterThan(0);
  expect(byKey.get('ro.vat.rate.reduced')?.alwaysIncluded).toContain('sales.preview');
  expect(full.gaps).toEqual([]);
  // The tiers partition the keys, exact first: what the books recorded, then what the table adds.
  const exactKeys = full.keys.filter((row) => row.tier === 'exact').map((row) => row.key);
  expect(exactKeys).toEqual(full.keys.slice(0, full.tiers.exact).map((row) => row.key));
  expect(exactKeys).toEqual(full.keys.filter((row) => row.exact.count > 0).map((row) => row.key));
  expect(full.tiers.exact + full.tiers.table + full.tiers.always).toBe(full.keys.length);
  for (const row of full.keys.filter((item) => item.tier === 'always'))
    expect([row.exact.count, row.table.count, row.alwaysIncluded.length > 0]).toEqual([0, 0, true]);
  // With the always tier applied, the three tiers are the whole register, each key once.
  const register = roRegister().keys();
  expect(full.keys.length).toBe(register.length);
  expect(full.keys.map((row) => row.key).sort()).toEqual([...register].sort());
  // A company in preview use: every proposal version was evaluated in preview mode.
  expect(Object.keys(full.modes)).toEqual(['preview']);
  expect(full.modes.preview).toBeGreaterThan(0);
  // With no `books.assurance` recorded, the engine reads the rules in preview.
  expect(full.assurance).toEqual({ preview: 1 });

  // A second prepared form outside the queried range must not inflate October's counts.
  await s.invoke(s.owner, 'declarations.prepare', {
    kind: 'D300',
    period: '2026-11',
    options: {
      declarant: { lastName: 'Popescu', firstName: 'Ana', role: 'Administrator' },
      caen: '6201',
      bank: 'Banca Exemplu',
      account: 'RO49AAAA1B31007593840000',
    },
  });
  expect(
    collectKeysUsed({ dbPath }).keys.find((row) => row.key === 'ro.declaration.rounding')?.table
      .byForm,
  ).toEqual({ D300: 2 });

  const readonly = openBooksReadOnly(dbPath);
  try {
    expect(() => readonly.exec('CREATE TABLE forbidden_write (id TEXT)')).toThrow(
      /readonly|read-only/i,
    );
  } finally {
    readonly.close();
  }

  const outFile = join(scratch, 'keys-october.json');
  const cli = Bun.spawnSync({
    cmd: [
      process.execPath,
      'scripts/rules/keys-used.ts',
      '--db',
      dbPath,
      '--from',
      '2026-10-01',
      '--to',
      '2026-10-31',
      '--out',
      outFile,
    ],
    cwd: root,
    stdout: 'pipe',
    stderr: 'pipe',
  });
  expect(cli.exitCode).toBe(0);
  expect(existsSync(outFile)).toBe(true);

  const stdout = cli.stdout.toString();
  const jsonText = readFileSync(outFile, 'utf8');
  const october = JSON.parse(jsonText) as KeysUsedReport;
  const octByKey = new Map(october.keys.map((item) => [item.key, item]));

  expect(october.from).toBe(parseLocalDate('2026-10-01'));
  expect(october.to).toBe(parseLocalDate('2026-10-31'));
  expect(octByKey.get('ro.vat.rate')?.exact).toMatchObject({
    proposals: 1,
    byPeriod: { '2026-10': 1 },
  });
  expect(octByKey.get('ro.vat.rate')?.table).toMatchObject({
    byForm: { D300: 1 },
    byPeriod: { '2026-10': 1 },
  });
  expect(octByKey.get('ro.cash.limits')?.exact.count).toBe(1);
  expect(octByKey.get('ro.declaration.rounding')?.table.byForm).toEqual({ D300: 1 });
  const { exact, table, always } = october.tiers;
  expect(exact).toBeGreaterThan(0);
  expect(table).toBeGreaterThan(0);
  const stderr = cli.stderr.toString();
  expect(stderr).toBe(
    `Keys: ${october.keys.length} (exact ${exact}, table ${table}, always ${always}); failed reads: 0 keys; proposal modes: preview=${october.modes.preview}; assurance: preview=1.\n`,
  );
  expect(stdout.split('\n')[1]?.startsWith('exact\t')).toBe(true);

  for (const text of [stdout, stderr, jsonText]) {
    expect(text).not.toContain(companyName);
    expect(text).not.toContain(companyCui);
    expect(text).not.toContain(partyName);
    expect(text).not.toContain(partyCui);
    expect(text).not.toContain(octNumber);
    expect(text).not.toContain(novNumber);
    expect(text).not.toContain('412.34');
    expect(text).not.toContain('498.93');
    expect(text).not.toContain('847.00');
    expect(text).not.toContain('DP-SYN-77');
  }
});

test('blocked proposals retain their key and use the gap date before the engine clock', async () => {
  const s = await scenario({ year: 2027, clock: () => Date.parse('2026-12-09T12:00:00Z') });
  open.push(s);
  await s.invoke(s.owner, 'profile.record', {
    axis: 'vat.status',
    value: 'normal_vat',
    effectiveFrom: '2027-01-01',
    evidenceId: (await s.evidence()).id,
  });
  const evidence = await s.invoke<{ id: string }>(s.owner, 'evidence.record', {
    filename: 'synthetic-gap.xml',
    mediaType: 'application/xml',
    // Past the standard rate's review horizon (30 June 2027).
    base64: Buffer.from(invoiceXml({ company: '12345678', date: '2027-07-05' })).toString('base64'),
  });
  const doc = await s.invoke<{ id: string }>(s.owner, 'invoices.import', {
    evidenceId: evidence.id,
  });
  const proposal = await s.propose('invoices.recognize', { documentId: doc.id, account: '628' });
  expect(proposal.issues.some((issue) => issue.code === 'RULE_GAP')).toBe(true);
  const dbPath = join(s.directory, 'books.db');
  const report = collectKeysUsed({
    dbPath,
    from: parseLocalDate('2027-07-01'),
    to: parseLocalDate('2027-07-31'),
  });
  expect(report.gaps.find((row) => row.key === 'ro.vat.rate')).toMatchObject({
    count: 1,
    proposals: 1,
    posted: 0,
    byTreatment: { 'invoices.recognize': 1 },
    byPeriod: { '2027-07': 1 },
  });
  expect(report.keys.find((row) => row.key === 'ro.vat.rate')).toMatchObject({
    tier: 'exact',
    versions: [],
    exact: { count: 1, gaps: 1, proposals: 1 },
  });
  const december = collectKeysUsed({
    dbPath,
    from: parseLocalDate('2026-12-01'),
    to: parseLocalDate('2026-12-31'),
  });
  expect(december.gaps).toEqual([]);
});
