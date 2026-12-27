import { afterAll, describe, expect, test } from 'bun:test';
import * as migrationAgent from 'xfactura-core/ro/migration/agent';
import { questionKindIds } from 'xfactura-core/questions/kinds';
import type { MigrationInput } from 'xfactura-core/ro/migration';
import type { ActionView } from '../../source/engine/kernel/actions';
import type { MigrationManifest } from '../../source/engine/modules/migration';
import { workKinds } from '../../source/engine/kernel/work';
import { camt, camtEntry } from './fixtures/bank';
import { openingDate, vatBooks, type VatBooks } from './fixtures/vat-carry';

// A synthetic company moved in on 1 January 2026. The outgoing figures are written by hand, apart
// from what the engine computes: 121.00 lei of an unpaid sale under VAT on collection, its 21.00
// on 4428, 900.00 of December's VAT owed, a machine of 3,600.00 depreciated by 1,400.00, 10 pieces
// of goods worth 500.00, a shareholder's loan of 5,000.00 and 10,000.00 in the bank.
const open: VatBooks[] = [];
afterAll(async () => {
  await Promise.all(open.map(({ s }) => s.dispose()));
});

type Proof = {
  manifest: MigrationManifest;
  manifestHash: string;
  statements: unknown[];
  proven: boolean;
  active: boolean;
};
type Figures = Required<MigrationInput>;

async function moved(options: { itemizeTax?: boolean; shelf?: boolean } = {}) {
  const b = await vatBooks();
  open.push(b);
  const { s, evidenceId } = b;
  for (const [axis, value] of [
    ['policy.stock.valuation', 'fifo'],
    ['policy.stock.inventory', 'permanent'],
    ['policy.stock.negative', 'refuse'],
  ] as const)
    await b.fact(axis, value, openingDate);
  const item = await s.invoke<{ id: string }>(s.owner, 'stock.items.create', {
    code: 'MRF-1',
    name: 'Marfă',
    unit: 'H87',
    account: '371',
    nc8: '09012100',
  });
  // With `shelf`, supplies of 100.00 the outgoing program kept by value only.
  const shelf = options.shelf
    ? await s.invoke<{ id: string }>(s.owner, 'stock.items.create', {
        code: 'MTC-1',
        name: 'Consumabile',
        unit: 'H87',
        account: '3028',
        nc8: '48201030',
      })
    : null;
  const warehouse = await s.invoke<{ id: string }>(s.owner, 'stock.warehouses.create', {
    code: 'D1',
    name: 'Depozit',
    keeper: 'Ionescu Maria',
  });
  const card = await s.invoke<{ id: string }>(s.owner, 'assets.register', {
    catalogCode: '2.2.9',
    account: '214',
    depreciationAccount: '2814',
    evidenceId,
    number: 'MF-001',
    name: 'Echipament',
    value: '3600.00',
    lifeMonths: 36,
    fiscalLifeMonths: 36,
    commissionedOn: '2024-10-15',
  });
  const party = (kind: string, name: string) =>
    s.invoke<{ id: string }>(s.owner, 'parties.create', { kind, country: 'RO', name });
  const associate = await party('ro_individual', 'Ionescu Maria');
  const authority = await party('ro_public_institution', 'ANAF');
  const sale = await b.doc({ number: 'V-PRELUARE', direction: 'sale' });
  const general = await b.opening(
    [
      { account: '214', side: 'D', amount: '3600.00' },
      { account: '2814', side: 'C', amount: '1400.00' },
      { account: '371', side: 'D', amount: '500.00' },
      { account: '4551', side: 'C', amount: '5000.00', newItem: 'loan' },
      { account: '4423', side: 'C', amount: '900.00', newItem: 'vat' },
      { account: '5121', side: 'D', amount: '10000.00' },
      { account: '473', side: 'D', amount: '100.00' },
      ...(shelf ? [{ account: '3028', side: 'D' as const, amount: '100.00' }] : []),
      { account: '1012', side: 'C', amount: shelf ? '7000.00' : '6900.00' },
    ],
    {
      newItems: [
        { ref: 'loan', partyId: associate.id },
        { ref: 'vat', partyId: authority.id },
      ],
    },
  );
  await b.post('assets.takeover', {
    date: openingDate,
    evidenceId,
    assets: [{ assetId: card.id, depreciated: '1400.00', remainingMonths: 22 }],
  });
  await b.post(
    'vat.carryDeferred',
    b.carryInput(general, [{ documentId: sale.id, partyId: sale.partyId, outstanding: '121.00' }]),
  );
  await b.post('stock.opening', {
    date: openingDate,
    warehouseId: warehouse.id,
    evidenceId,
    reference: 'INV-2025',
    lines: [{ itemId: item.id, quantity: '10', value: '500.00' }],
  });
  const taxItem = general.effect!.openItems.find((spec) => spec.controlAccount === '4423')!.id;
  const itemize = (period = '2025-12', round = 1) =>
    b.post('tax.opening', {
      date: openingDate,
      evidenceId,
      openingEntryId: general.entry!.id,
      round,
      items: [
        {
          openItem: taxItem,
          rows: [{ kind: 'principal', type: 'vat', period, amount: '900.00' }],
        },
      ],
    });
  const tax = options.itemizeTax === false ? null : await itemize();

  const figures: Figures = {
    trialBalance: {
      evidenceId,
      rows: [
        { account: '214', balance: '3600.00' },
        { account: '2814', balance: '-1400.00' },
        // The outgoing chart keeps goods on an analytic of its own.
        { account: '371.01', to: '371', balance: '500.00' },
        { account: '4111', balance: '121.00' },
        { account: '4423', balance: '-900.00' },
        { account: '4428', balance: '-21.00' },
        { account: '4551', balance: '-5000.00' },
        { account: '5121', balance: '10000.00' },
        ...(shelf ? [{ account: '3028', balance: '100.00' }] : []),
        { account: '1012', balance: shelf ? '-7000.00' : '-6900.00' },
      ],
    },
    receivables: {
      evidenceId,
      rows: [{ account: '4111', partyId: sale.partyId, document: 'V-PRELUARE', balance: '121.00' }],
    },
    payables: {
      evidenceId,
      rows: [{ account: '4551', partyId: associate.id, balance: '-5000.00' }],
    },
    otherItems: {
      notApplicable: { evidenceId, reason: 'Balanța nu are avansuri, estimări sau salarii.' },
    },
    bank: {
      evidenceId,
      // The statement shows 40.00 more: a cheque the books had already paid.
      rows: [
        {
          account: '5121',
          currency: 'RON',
          balance: '10040.00',
          adjustments: [{ amount: '-40.00', reason: 'Plată decontată pe 3 ianuarie', evidenceId }],
        },
      ],
    },
    assets: { evidenceId, rows: [{ number: 'MF-001', cost: '3600.00', accumulated: '1400.00' }] },
    taxes: {
      evidenceId,
      rows: [
        { account: '4423', kind: 'principal', type: 'vat', period: '2025-12', balance: '-900.00' },
      ],
    },
    cashVat: {
      evidenceId,
      rows: [{ partyId: sale.partyId, document: 'V-PRELUARE', balance: '-21.00' }],
    },
    stock: {
      evidenceId,
      rows: [
        { warehouse: 'D1', item: 'MRF-1', quantity: '10', value: '500.00' },
        ...(shelf ? [{ account: '3028', value: '100.00' }] : []),
      ],
    },
  };
  const prove = (input: MigrationInput = figures) =>
    s.invoke<Proof>(s.owner, 'migration.reconcile', input);
  const request = (manifestHash: string, input: MigrationInput = figures) =>
    s.invoke<ActionView>(s.owner, 'migration.activate.request', { ...input, manifestHash });
  const approve = (view: ActionView, actor = s.reviewer) =>
    s.invoke<ActionView>(actor, 'actions.approve', { id: view.id, previewHash: view.previewHash });
  const execute = (view: ActionView) =>
    s.invoke<ActionView>(s.reviewer, 'actions.execute', { id: view.id });
  return {
    ...b,
    figures,
    prove,
    request,
    approve,
    execute,
    itemize,
    tax,
    general,
    authority,
    taxItem,
    shelf,
    warehouse,
  };
}
type Moved = Awaited<ReturnType<typeof moved>>;

/** Records January's statement, which opens with 10,040.00, with one movement. */
async function statement(
  { s }: VatBooks,
  {
    amount,
    closing,
    date,
    direction,
  }: {
    amount: string;
    closing: string;
    date: string;
    direction: 'CRDT' | 'DBIT';
  } = { amount: '10.00', closing: '10050.00', date: '2026-01-10', direction: 'CRDT' },
) {
  const { id: evidenceId } = await s.invoke<{ id: string }>(s.owner, 'evidence.record', {
    filename: 'extras.xml',
    mediaType: 'application/xml',
    base64: Buffer.from(
      camt({
        opening: '10040.00',
        closing,
        from: openingDate,
        to: '2026-01-31',
        entries: camtEntry({ amount, bankRef: 'REF-1', date, direction, text: 'Miscare' }),
      }),
    ).toString('base64'),
  });
  await s.invoke(s.owner, 'bank.import', { evidenceId, financialYearId: s.year.id });
}

const statuses = (proof: Proof) =>
  Object.fromEntries(proof.manifest.sections.map(({ section, status }) => [section, status]));
const failing = (proof: Proof) =>
  proof.manifest.sections
    .filter(({ status }) => status === 'different' || status === 'unproven')
    .map(({ section }) => section);
const findings = (view: ActionView) =>
  (view.preview as { findings: { code: string }[] }).findings.map(({ code }) => code);

describe('the reconciliation proof', () => {
  test('agrees section by section, and ordinary postings do not change it', async () => {
    const m = await moved();
    const proof = await m.prove();
    expect(proof.manifest.sections.flatMap((section) => section.differences)).toEqual([]);
    expect(statuses(proof)).toEqual({
      trialBalance: 'equal',
      receivables: 'equal',
      payables: 'equal',
      otherItems: 'not_applicable',
      bank: 'equal',
      assets: 'equal',
      taxes: 'equal',
      cashVat: 'equal',
      stock: 'equal',
    });
    expect(proof).toMatchObject({ proven: true, active: false });
    expect(proof.manifest.date).toBe(openingDate);
    expect(proof.manifest.entries).toHaveLength(5);
    expect(proof.manifest.notCovered).toContain('tax_losses_by_vintage');
    await m.cashEntry('receipt', 'V-PRELUARE', '60.50', '2026-01-10');
    expect((await m.prove()).manifestHash).toBe(proof.manifestHash);
  });

  test('a planted difference fails its own equality, with both amounts', async () => {
    const m = await moved();
    const { figures } = m;
    const rows = <Key extends keyof Figures>(key: Key, row: Record<string, unknown>) => {
      const section = figures[key] as { evidenceId: string; rows: Record<string, unknown>[] };
      return {
        ...figures,
        [key]: { ...section, rows: [{ ...section.rows[0], ...row }, ...section.rows.slice(1)] },
      } as MigrationInput;
    };
    const cases: [keyof Figures, Record<string, unknown>, string, string, string][] = [
      ['trialBalance', { balance: '3600.01' }, 'account', '3600.01', '3600.00'],
      ['receivables', { balance: '120.99' }, 'item', '120.99', '121.00'],
      ['payables', { balance: '-4999.00' }, 'item', '-4999.00', '-5000.00'],
      ['bank', { adjustments: [] }, 'statement_and_adjustments', '10040.00', '10000.00'],
      ['assets', { accumulated: '1300.00' }, 'accumulated', '1300.00', '1400.00'],
      ['taxes', { period: '2025-11' }, 'obligation', '-900.00', '0.00'],
      ['cashVat', { balance: '-20.00' }, 'invoice', '-20.00', '-21.00'],
      ['stock', { quantity: '9' }, 'quantity', '9.000', '10.000'],
    ];
    for (const [section, row, check, outgoing, books] of cases) {
      const proof = await m.prove(rows(section, row));
      expect(failing(proof), section).toEqual([section]);
      expect(proof.proven).toBe(false);
      expect(
        proof.manifest.sections.find((result) => result.section === section)!.differences,
        section,
      ).toContainEqual(expect.objectContaining({ check, outgoing, books }));
    }
  });

  test('nothing is taken as agreeing without figures or evidence', async () => {
    const m = await moved();
    const { evidenceId } = m;
    const reason = 'Compania declară că nu are astfel de solduri.';
    const absent = { notApplicable: { evidenceId, reason } };
    // Said not to apply while the books hold balances there.
    const sections = [
      'receivables',
      'payables',
      'bank',
      'assets',
      'taxes',
      'cashVat',
      'stock',
    ] as const;
    for (const section of sections)
      expect(failing(await m.prove({ ...m.figures, [section]: absent })), section).toEqual([
        section,
      ]);
    // Not given at all.
    const { stock: _stock, ...without } = m.figures;
    expect(statuses(await m.prove(without)).stock).toBe('unproven');
    expect((await m.prove(without)).proven).toBe(false);
    // Evidence the company does not hold proves nothing.
    const unknown = { notApplicable: { evidenceId: crypto.randomUUID(), reason } };
    expect((await m.s.refused(m.prove({ ...m.figures, otherItems: unknown })))?.code).toBe(
      'EVIDENCE',
    );
  });

  test('balances the books keep no items on are never left out, and agree by account', async () => {
    const b = await vatBooks();
    open.push(b);
    const { s, evidenceId } = b;
    await b.opening([
      { account: '4118', side: 'D', amount: '100.00' },
      { account: '413', side: 'D', amount: '50.00' },
      { account: '231', side: 'D', amount: '30.00' },
      { account: '403', side: 'C', amount: '20.00' },
      { account: '4281', side: 'C', amount: '10.00' },
      { account: '4381', side: 'C', amount: '5.00' },
      { account: '1012', side: 'C', amount: '145.00' },
    ]);
    const reason = 'Nu există solduri de acest fel.';
    const absent = { notApplicable: { evidenceId, reason } };
    const balances = [
      ['4118', '100.00'],
      ['413', '50.00'],
      ['231', '30.00'],
      ['403', '-20.00'],
      ['4281', '-10.00'],
      ['4381', '-5.00'],
    ].map(([account, balance]) => ({ account, balance }));
    const figures = {
      trialBalance: { evidenceId, rows: [...balances, { account: '1012', balance: '-145.00' }] },
      receivables: absent,
      payables: absent,
      otherItems: absent,
      bank: absent,
      assets: absent,
      taxes: absent,
      cashVat: absent,
      stock: absent,
    } as MigrationInput;
    const prove = (input: MigrationInput) => s.invoke<Proof>(s.owner, 'migration.reconcile', input);
    const denied = await prove(figures);
    expect(denied.proven).toBe(false);
    expect(
      denied.manifest.sections.flatMap(({ section, differences }) =>
        differences.map(({ key, books }) => [section, key.account, books]),
      ),
    ).toEqual([
      ['receivables', '4118', '100.00'],
      ['receivables', '413', '50.00'],
      ['payables', '403', '-20.00'],
      ['otherItems', '4281', '-10.00'],
      ['assets', '231', '30.00'],
      ['taxes', '4381', '-5.00'],
    ]);
    const rows = (...accounts: string[]) => ({
      evidenceId,
      rows: balances.filter(({ account }) => accounts.includes(account!)),
    });
    const listed = await prove({
      ...figures,
      receivables: rows('4118', '413'),
      payables: rows('403'),
      otherItems: rows('4281'),
      assets: rows('231'),
      taxes: rows('4381'),
    } as MigrationInput);
    expect(listed.proven).toBe(true);
    // The approver sees which accounts were compared by their total alone.
    expect(
      listed.manifest.sections.find(({ section }) => section === 'receivables')!.byTotal,
    ).toEqual(['4118', '413']);
  });

  test('a balance towards the state nobody itemized agrees with nothing', async () => {
    const m = await moved({ itemizeTax: false });
    const proof = await m.prove();
    expect(failing(proof)).toEqual(['taxes']);
    expect(
      proof.manifest.sections.find(({ section }) => section === 'taxes')!.differences,
    ).toContainEqual(
      expect.objectContaining({ check: 'unitemized', books: '-900.00', outgoing: '0.00' }),
    );
  });
});

describe('the activation', () => {
  const activated = async (m: Moved) => {
    const proof = await m.prove();
    const view = await m.request(proof.manifestHash);
    expect(findings(view)).toEqual([]);
    return m.execute(await m.approve(view));
  };

  test('approves the manifest read, and the opening is fixed from then on', async () => {
    const m = await moved();
    const proof = await m.prove();
    const done = await activated(m);
    expect(done.status).toBe('executed');
    expect(done.result).toEqual({ date: openingDate, manifestHash: proof.manifestHash });
    expect((await m.prove()).active).toBe(true);

    // No opening entry is reversed or added any more.
    const reverse = await m.s.propose('ledger.reverse', {
      entryId: m.tax!.entry!.id,
      date: openingDate,
      method: 'red',
      reason: 'Preluare greșită',
      evidenceId: m.evidenceId,
    });
    const refused = await m.s.refused(m.approved(reverse).then((proposal) => m.s.post(proposal)));
    expect(refused?.code).toBe('MIGRATION_ACTIVE');
    // The month goes on.
    await m.cashEntry('receipt', 'V-PRELUARE', '60.50', '2026-01-10');
    // A second activation is refused.
    const again = await m.request(proof.manifestHash);
    expect(findings(again)).toEqual(['MIGRATION_ACTIVE']);
    expect((await m.s.refused(m.approve(again)))?.code).toBe('BLOCKING_ISSUES');
  });

  test('stock is not taken in on the opening day any more, and later without changing the proof', async () => {
    const m = await moved({ shelf: true });
    const { evidenceId } = m;
    const proof = await m.prove();
    expect(proof.proven).toBe(true);
    await activated(m);
    const take = (date: string) => ({
      date,
      warehouseId: m.warehouse.id,
      evidenceId,
      reference: `INV-${date}`,
      lines: [{ itemId: m.shelf!.id, quantity: '7', value: '100.00' }],
    });
    expect((await m.s.refused(m.post('stock.opening', take(openingDate))))?.code).toBe(
      'MIGRATION_ACTIVE',
    );
    // Later it only itemizes, by the inventory of that day, what the account holds then.
    expect((await m.post('stock.opening', take('2026-01-20'))).status).toBe('posted');
    const after = await m.prove();
    expect(after).toMatchObject({ manifestHash: proof.manifestHash, proven: true });
  });

  test('a loan schedule and a statement recorded later leave the manifest as it was', async () => {
    const m = await moved();
    const { manifestHash } = await m.prove();
    await m.post('loans.schedule', {
      openItem: m.general.effect!.openItems.find((spec) => spec.controlAccount === '4551')!.id,
      date: '2026-02-10',
      evidenceId: m.evidenceId,
      start: '2026-02-10',
      instalments: [{ due: '2026-12-31', principal: '5000.00', interest: '0.00' }],
    });
    await statement(m);
    expect(await m.prove()).toMatchObject({ manifestHash, proven: true, statements: [] });

    // One that opens with another balance stops the activation, though the manifest is the same.
    const other = await moved();
    const { evidenceId } = other;
    const figures: MigrationInput = {
      ...other.figures,
      bank: {
        evidenceId,
        rows: [{ account: '5121', currency: 'RON', balance: '10000.00', adjustments: [] }],
      },
    };
    const before = await other.prove(figures);
    expect(before.proven).toBe(true);
    await statement(other);
    const proof = await other.prove(figures);
    expect(proof).toMatchObject({ manifestHash: before.manifestHash, proven: false });
    expect(proof.statements).toEqual([
      expect.objectContaining({ outgoing: '10000.00', books: '10040.00' }),
    ]);
    expect(findings(await other.request(proof.manifestHash, figures))).toEqual([
      'MIGRATION_STATEMENT',
    ]);
  });

  test("December's VAT paid before it was itemized: taken back, itemized, paid again, activated", async () => {
    const m = await moved({ itemizeTax: false });
    const { s } = m;
    await m.fact('tax.facilities', 'none', openingDate);
    await statement(m, {
      amount: '900.00',
      closing: '9140.00',
      date: '2026-01-26',
      direction: 'DBIT',
    });
    const [movement] = await s.list<{ id: string }>(s.owner, 'bank.movements');
    const pay = { movementId: movement!.id, authorityId: m.authority.id, to: 'vat' };
    const paid = await m.post('tax.pay', {
      ...pay,
      dueDates: [{ openItem: m.taxItem, dueDate: '2026-01-26' }],
    });
    expect(failing(await m.prove())).toEqual(['taxes']);
    const preview = await s.invoke<{ issues: { code: string }[] }>(s.owner, 'proposals.preview', {
      treatment: 'tax.opening',
      input: {
        date: openingDate,
        evidenceId: m.evidenceId,
        openingEntryId: m.general.entry!.id,
        items: [
          {
            openItem: m.taxItem,
            rows: [{ kind: 'principal', type: 'vat', period: '2025-12', amount: '900.00' }],
          },
        ],
      },
    });
    expect(preview.issues.map(({ code }) => code)).toEqual(['TAX_OPENING_SETTLED']);
    await m.post('ledger.reverse', {
      entryId: paid.entry!.id,
      date: '2026-01-26',
      method: 'red',
      reason: 'Se înregistrează din nou după defalcare',
      evidenceId: m.evidenceId,
    });
    await m.itemize();
    await m.post('tax.pay', pay);
    const { evidenceId: file } = await m.prepare('D300');
    const { base64 } = await s.invoke<{ base64: string }>(s.owner, 'evidence.get', { id: file });
    // Paid by 26 January: nothing of December is left on rd. 38 (R35_2).
    expect(Buffer.from(base64, 'base64').toString()).not.toMatch(/\bR35_2="[1-9]/);
    expect((await activated(m)).status).toBe('executed');
  });

  test('after the activation a wrong period is corrected and the manifest stands', async () => {
    const m = await moved();
    const { manifestHash } = await m.prove();
    await activated(m);
    await m.post('tax.correctOpening', {
      date: '2026-01-31',
      evidenceId: m.evidenceId,
      reason: 'Suma este din decontul lunii noiembrie',
      items: [
        {
          openItem: m.tax!.effect!.openItems[0]!.id,
          rows: [{ kind: 'principal', type: 'vat', period: '2025-11', amount: '900.00' }],
        },
      ],
    });
    expect((await m.prove()).manifestHash).toBe(manifestHash);
    const { evidenceId: file } = await m.prepare('D300');
    const { base64 } = await m.s.invoke<{ base64: string }>(m.s.owner, 'evidence.get', {
      id: file,
    });
    expect(Buffer.from(base64, 'base64').toString()).toMatch(/\bR35_2="900"/);
  });

  test('refuses another hash, a difference and a section without proof', async () => {
    const m = await moved();
    const proof = await m.prove();
    const other = await m.request('0'.repeat(64));
    expect(findings(other)).toEqual(['MANIFEST_CHANGED']);
    expect((await m.s.refused(m.approve(other)))?.code).toBe('BLOCKING_ISSUES');
    const { stock: _stock, ...without } = m.figures;
    const partial = await m.request((await m.prove(without)).manifestHash, without);
    expect(findings(partial)).toEqual(['MIGRATION_UNPROVEN']);
    expect((await m.s.refused(m.approve(partial)))?.code).toBe('BLOCKING_ISSUES');
    expect((await m.request(proof.manifestHash, without)).preview).toMatchObject({
      findings: [{ code: 'MANIFEST_CHANGED' }, { code: 'MIGRATION_UNPROVEN' }],
    });
  });

  test('an approval lapses when the opening changes after it', async () => {
    const m = await moved();
    const view = await m.request((await m.prove()).manifestHash);
    await m.approve(view);
    await m.post('ledger.reverse', {
      entryId: m.tax!.entry!.id,
      date: openingDate,
      method: 'red',
      reason: 'Perioada era alta',
      evidenceId: m.evidenceId,
    });
    await m.itemize('2025-11', 2);
    expect((await m.s.refused(m.execute(view)))?.code).toBe('STALE');
    expect((await m.prove()).active).toBe(false);
    // The reversed itemization counts for nothing: only the standing one agrees.
    const { evidenceId } = m;
    const [row] = (m.figures.taxes as { rows: Record<string, unknown>[] }).rows;
    const corrected = { evidenceId, rows: [{ ...row, period: '2025-11' }] };
    const proof = await m.prove({ ...m.figures, taxes: corrected } as MigrationInput);
    expect(proof.proven).toBe(true);
    expect(proof.manifest.entries).toHaveLength(5);
  });

  test('whoever requested it does not approve it where duties are segregated', async () => {
    const m = await moved();
    await m.fact('controls.segregation', 'on');
    const view = await m.request((await m.prove()).manifestHash);
    expect((await m.s.refused(m.approve(view, m.s.owner)))?.code).toBe('SEGREGATION');
    expect((await m.approve(view)).status).toBe('approved');
  });
});

test('the agent guidance names operations, question kinds and worklist kinds that exist', async () => {
  const { s } = await vatBooks().then((b) => (open.push(b), b));
  for (const document of migrationAgent.documentTypes)
    for (const target of document.evidenceFor)
      expect(s.engine.operations.find(target), target).toBeDefined();
  for (const question of migrationAgent.questions)
    expect(questionKindIds as readonly string[]).toContain(question.kind);
  for (const detector of migrationAgent.detectors) {
    expect(workKinds).toContain(detector.kind);
    for (const step of detector.next)
      if (step.by === 'agent') expect(s.engine.operations.get(step.operation).agent).toBe(true);
  }
});
