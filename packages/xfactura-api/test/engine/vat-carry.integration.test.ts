import { afterAll, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { turnoverKey } from 'xfactura-core/kernel';
import { questionKindIds } from 'xfactura-core/questions/kinds';
import { roRegister } from 'xfactura-core/ro/register';
import { vatCarryDeferred } from 'xfactura-core/ro/treatments/vat-carry';
import * as vatCarryAgent from 'xfactura-core/ro/vat-carry/agent';
import { RuleContext } from 'xfactura-core/rules';
import type { LocalDate } from 'xfactura-core/time';
import { invoiceDocumentSchema, type InvoiceDocument } from 'xfactura-core/ubl/invoice-document';
import type { Finding } from '../../source/engine/kernel/periods';
import { loadState } from '../../source/engine/kernel/state';
import type { ProposalView } from '../../source/engine/kernel/views';
import { workKinds } from '../../source/engine/kernel/work';
import { axisName } from '../../source/engine/kernel/work-names';
import { FakeTaxpayers } from './fakes/anaf-taxpayers';
import { journal, scenario, type Scenario } from './scenario';
import {
  carriedSales,
  december,
  january,
  januarySalesPayments,
  openingDate,
  partner,
  salesDocuments,
  vatBooks,
  type Artifact,
  type VatBooks,
} from './fixtures/vat-carry';

const books: VatBooks[] = [];
const scenarios: Scenario[] = [];
afterAll(async () =>
  Promise.all([...books.map(({ s }) => s), ...scenarios].map((s) => s.dispose())),
);
const company = async (year?: number, cash?: boolean, taxpayers?: FakeTaxpayers) => {
  const instance = await vatBooks(year, cash, undefined, taxpayers);
  books.push(instance);
  return instance;
};

const summary = (artifact: Artifact) => JSON.parse(artifact.steps[0]!.detail!);
const xml = async ({ s }: VatBooks, artifact: Artifact) =>
  new TextDecoder().decode((await s.engine.evidence.read(s.owner, artifact.evidenceId)).bytes);
const tax = ({ effect }: ProposalView) =>
  effect!.taxEntries.map(({ key: _key, line: _line, attributes, ...entry }) => {
    const { invoice: _invoice, ...common } = attributes;
    return { ...entry, attributes: common };
  });
const januaryBalance = async ({ s }: VatBooks, financialYearId: string, accounts: string[]) => {
  const { rows } = await s.invoke<Awaited<ReturnType<typeof s.trialBalance>>>(
    s.owner,
    'ledger.trialBalance',
    { financialYearId, from: openingDate, to: '2026-01-31' },
  );
  return Object.fromEntries(
    accounts.map((account) => [
      account,
      rows.find((row) => row.account === account)?.closing ?? { debit: '0.00', credit: '0.00' },
    ]),
  );
};
const d300 = async (books: VatBooks, unpaid?: number) => {
  const artifact = await books.prepare('D300', undefined, unpaid);
  expect(artifact.state).toBe('prepared');
  return xml(books, artifact);
};

const preview = (b: VatBooks, treatment: string, input: unknown) =>
  b.s.invoke<ProposalView>(b.s.owner, 'proposals.preview', { treatment, input });

const reversalInput = (b: VatBooks, posted: ProposalView, date: string = openingDate) => ({
  entryId: posted.entry!.id,
  date,
  evidenceId: b.evidenceId,
  reason: 'Se corectează înregistrarea de deschidere.',
  method: 'red',
});

async function takeover(b: VatBooks) {
  const { s } = b;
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
  const warehouse = await s.invoke<{ id: string }>(s.owner, 'stock.warehouses.create', {
    code: 'D1',
    name: 'Depozit',
    keeper: 'Ionescu Maria',
  });
  const card = await s.invoke<{ id: string }>(s.owner, 'assets.register', {
    catalogCode: '2.2.9',
    account: '214',
    depreciationAccount: '2814',
    evidenceId: b.evidenceId,
    number: 'MF-001',
    name: 'Echipament',
    value: '3600.00',
    lifeMonths: 36,
    fiscalLifeMonths: 36,
    commissionedOn: '2024-10-15',
  });
  const associate = await s.invoke<{ id: string }>(s.owner, 'parties.create', {
    kind: 'ro_individual',
    country: 'RO',
    name: 'Ionescu Maria',
  });
  const sale = await b.doc({ number: 'V-PRELUARE', direction: 'sale' });
  const opening = await b.opening(
    [
      { account: '214', side: 'D', amount: '3600.00' },
      { account: '2814', side: 'C', amount: '1400.00' },
      { account: '371', side: 'D', amount: '500.00' },
      { account: '4551', side: 'C', amount: '5000.00', newItem: 'loan' },
      { account: '5121', side: 'D', amount: '10000.00' },
      { account: '473', side: 'D', amount: '100.00' },
      { account: '1012', side: 'C', amount: '7800.00' },
    ],
    { newItems: [{ ref: 'loan', partyId: associate.id }] },
  );
  const assets = {
    date: openingDate,
    evidenceId: b.evidenceId,
    assets: [{ assetId: card.id, depreciated: '1400.00', remainingMonths: 22 }],
  };
  const stock = {
    date: openingDate,
    warehouseId: warehouse.id,
    evidenceId: b.evidenceId,
    reference: 'INV-2025',
    lines: [{ itemId: item.id, quantity: '10', value: '500.00' }],
  };
  const loan = {
    openItem: opening.effect!.openItems[0]!.id,
    date: openingDate,
    evidenceId: b.evidenceId,
    start: openingDate,
    instalments: [{ due: '2026-12-31', principal: '5000.00' }],
  };
  const vat = b.carryInput(opening, [
    { documentId: sale.id, partyId: sale.partyId, outstanding: '121.00' },
  ]);
  return { opening, assets, stock, loan, vat };
}

const takeoverParts = {
  assets: 'assets.takeover',
  stock: 'stock.opening',
  loan: 'loans.schedule',
  vat: 'vat.carryDeferred',
} as const;
type TakeoverPart = keyof typeof takeoverParts;

for (const { order, dates = {} } of [
  { order: ['assets', 'stock', 'loan', 'vat'] },
  { order: ['stock', 'loan', 'vat', 'assets'] },
  { order: ['vat', 'loan', 'assets', 'stock'] },
  { order: ['stock', 'vat', 'assets', 'loan'], dates: { stock: '2026-01-02' } },
  { order: ['vat', 'stock', 'assets', 'loan'], dates: { stock: '2026-01-02' } },
  { order: ['loan', 'vat', 'assets', 'stock'], dates: { loan: '2026-01-15' } },
] as { order: TakeoverPart[]; dates?: Partial<Record<TakeoverPart, string>> }[]) {
  const named = order.map((part) => (dates[part] ? `${part} on ${dates[part]}` : part));
  test(`the complete takeover works with ${named.join(', ')} after the general opening`, async () => {
    const b = await company();
    const inputs = await takeover(b);
    for (const part of order) {
      const input = { ...inputs[part], ...(dates[part] ? { date: dates[part] } : {}) };
      expect((await b.post(takeoverParts[part], input)).status).toBe('posted');
    }
  });
}

test('a later storno of stock taken over on opening day leaves the takeover window open', async () => {
  const b = await company();
  const { assets, stock, vat } = await takeover(b);
  const posted = await b.post('stock.opening', stock);
  await b.post('ledger.reverse', reversalInput(b, posted, '2026-01-02'));
  expect((await b.post('assets.takeover', assets)).status).toBe('posted');
  expect((await b.post('vat.carryDeferred', vat)).status).toBe('posted');
});

test.each([
  ['stock.opening', '2026-01-02'],
  ['loans.schedule', '2026-01-15'],
] as const)(
  'a %s dated %s is part of the opening and leaves both takeover parts open',
  async (treatment, date) => {
    const b = await company();
    const { assets, stock, loan, vat } = await takeover(b);
    const part = await b.post(treatment, {
      ...(treatment === 'stock.opening' ? stock : loan),
      date,
    });
    expect(part).toMatchObject({ status: 'posted', effect: { date } });
    for (const [name, input] of [
      ['assets.takeover', assets],
      ['vat.carryDeferred', vat],
    ] as const) {
      const previewed = await preview(b, name, input);
      expect(previewed.issues.filter(({ severity }) => severity === 'block')).toEqual([]);
      expect(previewed.effect).not.toBeNull();
    }
  },
);

test('the first ordinary entry in posting order is the one named, not one dated earlier or a later opening part', async () => {
  const b = await company();
  const { assets, stock, vat } = await takeover(b);
  await b.post('stock.opening', { ...stock, date: '2026-01-02' });
  const cash = (date: string, amount: string) =>
    b.s.book(
      'ledger.general',
      journal(
        b.evidenceId,
        [
          { account: '5311', side: 'D', amount },
          { account: '1012', side: 'C', amount },
        ],
        { date },
      ),
    );
  const first = await cash('2026-01-06', '10.00');
  await cash('2026-01-05', '20.00');
  await cash('2026-01-07', '30.00');
  for (const [treatment, input, code] of [
    ['assets.takeover', assets, 'ASSET_TAKEOVER_LATE'],
    ['vat.carryDeferred', vat, 'VAT_CARRY_AFTER_POSTING'],
  ] as const)
    expect((await preview(b, treatment, input)).issues).toContainEqual(
      expect.objectContaining({
        code,
        message: expect.stringContaining(
          `nr. ${first.entry!.number} din jurnalul DIVERSE, din data de 2026-01-06`,
        ),
      }),
    );
});

test.each(['stock.receive', 'stock.transfer'] as const)(
  'a %s before the takeover parts is an ordinary entry, a memorandum one too',
  async (treatment) => {
    const b = await company();
    const { assets, stock, vat } = await takeover(b);
    await b.post('stock.opening', stock);
    const date = '2026-01-02';
    const lines = [{ itemId: stock.lines[0]!.itemId, quantity: '2' }];
    const movement =
      treatment === 'stock.receive'
        ? await b.s.book(treatment, {
            date,
            warehouseId: stock.warehouseId,
            supplierId: (await b.s.party('Furnizor SRL')).id,
            reference: 'NIR-1',
            evidenceId: b.evidenceId,
            lines: [{ ...lines[0]!, value: '100.00' }],
          })
        : await b.s.book(treatment, {
            date,
            from: stock.warehouseId,
            to: (
              await b.s.invoke<{ id: string }>(b.s.owner, 'stock.warehouses.create', {
                code: 'M1',
                name: 'Magazin',
                keeper: 'Ionescu Maria',
              })
            ).id,
            reference: 'BT-1',
            evidenceId: b.evidenceId,
            lines,
          });
    expect(movement.effect!.journalClass).toBe(treatment === 'stock.transfer' ? 'memo' : 'general');
    for (const [name, input, code] of [
      ['assets.takeover', assets, 'ASSET_TAKEOVER_LATE'],
      ['vat.carryDeferred', vat, 'VAT_CARRY_AFTER_POSTING'],
    ] as const)
      expect((await preview(b, name, input)).issues).toContainEqual(
        expect.objectContaining({
          code,
          message: expect.stringContaining(
            `nr. ${movement.entry!.number} din jurnalul ${movement.effect!.journalCode}, din data de ${date}`,
          ),
        }),
      );
  },
);

test.each([true, false])(
  'retail opening follows the VAT carry (carry first: %s)',
  async (first) => {
    const b = await company();
    const { stock, vat } = await takeover(b);
    await b.fact('policy.stock.retail', 'retail', openingDate);
    await b.s.invoke(b.s.owner, 'retail.setup', { warehouseId: stock.warehouseId, rates: ['21'] });
    if (first) expect((await b.post('vat.carryDeferred', vat)).status).toBe('posted');
    const retail = await b.post('retail.opening', {
      date: openingDate,
      warehouseId: stock.warehouseId,
      evidenceId: b.evidenceId,
      from: '371',
      rows: [{ rate: '21', sale: '605.00', markup: '0.00' }],
    });
    expect(retail.status).toBe('posted');
    if (!first)
      expect((await preview(b, 'vat.carryDeferred', vat)).issues).toMatchObject([
        {
          code: 'VAT_CARRY_AFTER_POSTING',
          message: expect.stringContaining(
            `nr. ${retail.entry!.number} din jurnalul DIVERSE, din data de ${openingDate}`,
          ),
        },
      ]);
  },
);

const retailOpening = async (b: VatBooks, warehouseId: string) => {
  await b.fact('policy.stock.retail', 'retail', openingDate);
  await b.s.invoke(b.s.owner, 'retail.setup', { warehouseId, rates: ['21'] });
  return {
    date: openingDate,
    warehouseId,
    evidenceId: b.evidenceId,
    from: '371',
    rows: [{ rate: '21', sale: '605.00', markup: '0.00' }],
  };
};
const orderWarnings = async (b: VatBooks, input: unknown) =>
  (await preview(b, 'retail.opening', input)).issues.filter(
    ({ code }) => code === 'RETAIL_OPENING_ORDER',
  );

test('the retail opening warns while the general opening holds what a takeover part takes over', async () => {
  const b = await company();
  const { assets, stock, vat } = await takeover(b);
  const retail = await retailOpening(b, stock.warehouseId);
  expect(await orderWarnings(b, retail)).toEqual([
    {
      code: 'RETAIL_OPENING_ORDER',
      severity: 'ack',
      message:
        'Dacă nota generală de deschidere cuprinde TVA la încasare de preluat (contul 473) sau mijloace fixe (conturile 214 și 2814), contabilizați întâi aceste preluări: după preluarea mărfurilor la preț cu amănuntul nu mai pot fi contabilizate.',
      details: { accounts: ['473', '214', '2814'] },
    },
  ]);
  const carry = await b.post('vat.carryDeferred', vat);
  expect(await orderWarnings(b, retail)).toMatchObject([
    {
      message:
        'Dacă nota generală de deschidere cuprinde mijloace fixe (conturile 214 și 2814), contabilizați întâi această preluare: după preluarea mărfurilor la preț cu amănuntul nu mai poate fi contabilizată.',
      details: { accounts: ['214', '2814'] },
    },
  ]);
  const posted = await b.post('assets.takeover', assets);
  expect(await orderWarnings(b, retail)).toEqual([]);
  await b.post('ledger.reverse', reversalInput(b, posted));
  expect(await orderWarnings(b, retail)).toMatchObject([
    { details: { accounts: ['214', '2814'] } },
  ]);
  await b.post('assets.takeover', assets);
  await b.post('ledger.reverse', reversalInput(b, carry));
  expect(await orderWarnings(b, retail)).toMatchObject([
    {
      message:
        'Dacă nota generală de deschidere cuprinde TVA la încasare de preluat (contul 473), contabilizați întâi această preluare: după preluarea mărfurilor la preț cu amănuntul nu mai poate fi contabilizată.',
      details: { accounts: ['473'] },
    },
  ]);
  await b.post('vat.carryDeferred', vat);
  expect((await b.post('retail.opening', retail)).status).toBe('posted');
});

test('the retail opening does not warn a company with nothing to carry', async () => {
  const b = await company();
  for (const [axis, value] of [
    ['policy.stock.valuation', 'fifo'],
    ['policy.stock.inventory', 'permanent'],
    ['policy.stock.negative', 'refuse'],
  ] as const)
    await b.fact(axis, value, openingDate);
  const warehouse = await b.s.invoke<{ id: string }>(b.s.owner, 'stock.warehouses.create', {
    code: 'M1',
    name: 'Magazin',
    keeper: 'Ionescu Maria',
  });
  const retail = await retailOpening(b, warehouse.id);
  expect(await orderWarnings(b, retail)).toEqual([]);
  // A guarantee paid (2678) is a fixed asset neither takeover part carries, and another 47x
  // account (4753, donations for investments) is no clearing account for the carry.
  await b.opening([
    { account: '371', side: 'D', amount: '500.00' },
    { account: '2678', side: 'D', amount: '200.00' },
    { account: '5121', side: 'D', amount: '1000.00' },
    { account: '4753', side: 'C', amount: '50.00' },
    { account: '1012', side: 'C', amount: '1650.00' },
  ]);
  const proposal = await preview(b, 'retail.opening', retail);
  expect(proposal.issues.map(({ code }) => code)).not.toContain('RETAIL_OPENING_ORDER');
  expect(proposal.effect).not.toBeNull();
});

test('after the first ordinary entry the retail opening no longer warns and keeps its hash', async () => {
  let sequence = 0;
  const s = await scenario({
    clock: () => Date.UTC(2026, 11, 9),
    ids: () => `00000000-0000-4000-8000-${String(++sequence).padStart(12, '0')}`,
  });
  scenarios.push(s);
  const evidenceId = (await s.evidence('balanta-de-preluare.pdf', 'Balanța de preluare')).id;
  for (const [axis, value] of [
    ['vat.status', 'normal_vat'],
    ['policy.stock.valuation', 'fifo'],
    ['policy.stock.inventory', 'permanent'],
    ['policy.stock.negative', 'refuse'],
    ['policy.stock.retail', 'retail'],
  ] as const)
    await s.invoke(s.owner, 'profile.record', {
      axis,
      value,
      effectiveFrom: openingDate,
      evidenceId,
    });
  const warehouse = await s.invoke<{ id: string }>(s.owner, 'stock.warehouses.create', {
    code: 'M1',
    name: 'Magazin',
    keeper: 'Ionescu Maria',
  });
  await s.invoke(s.owner, 'retail.setup', { warehouseId: warehouse.id, rates: ['21'] });
  const book = (date: string, lines: Parameters<typeof journal>[1], extra = {}) =>
    s.book('ledger.general', journal(evidenceId, lines, { date, ...extra }));
  await book(
    openingDate,
    [
      { account: '214', side: 'D', amount: '3600.00' },
      { account: '2814', side: 'C', amount: '1400.00' },
      { account: '371', side: 'D', amount: '500.00' },
      { account: '473', side: 'D', amount: '100.00' },
      { account: '1012', side: 'C', amount: '2800.00' },
    ],
    { purpose: 'opening' },
  );
  const input = {
    date: openingDate,
    warehouseId: warehouse.id,
    evidenceId,
    from: '371',
    rows: [{ rate: '21', sale: '605.00', markup: '0.00' }],
  };
  const warned = (proposal: Pick<ProposalView, 'issues'>) =>
    proposal.issues.some(({ code }) => code === 'RETAIL_OPENING_ORDER');
  expect(
    warned(
      await s.invoke<ProposalView>(s.owner, 'proposals.preview', {
        treatment: 'retail.opening',
        input,
      }),
    ),
  ).toBe(true);
  await book('2026-01-05', [
    { account: '5311', side: 'D', amount: '10.00' },
    { account: '1012', side: 'C', amount: '10.00' },
  ]);
  const proposed = await s.propose('retail.opening', input);
  expect(warned(proposed)).toBe(false);
  // The same proposal before the warning existed (f3cf360).
  expect(proposed.effectHash).toBe(
    '74aef413ef5f9f16a589f167a97f276b67a5c75966da834c111b363cf49fa0fa',
  );
});

// Only an ordinary entry silences the warning: an opening part posted later keeps it, and an
// ordinary entry keeps it silent even once reversed.
const retailWarningBooks = async () => {
  const b = await company();
  for (const [axis, value] of [
    ['policy.stock.valuation', 'fifo'],
    ['policy.stock.inventory', 'permanent'],
    ['policy.stock.negative', 'refuse'],
  ] as const)
    await b.fact(axis, value, openingDate);
  const item = await b.s.invoke<{ id: string }>(b.s.owner, 'stock.items.create', {
    code: 'MRF-1',
    name: 'Marfă',
    unit: 'H87',
    account: '371',
    nc8: '09012100',
  });
  const depot = await b.s.invoke<{ id: string }>(b.s.owner, 'stock.warehouses.create', {
    code: 'D1',
    name: 'Depozit',
    keeper: 'Ionescu Maria',
  });
  const shop = await b.s.invoke<{ id: string }>(b.s.owner, 'stock.warehouses.create', {
    code: 'M1',
    name: 'Magazin',
    keeper: 'Ionescu Maria',
  });
  // The shop alone sells at retail price; the depot keeps its stock at cost.
  await b.fact(`policy.stock.retail.${shop.id}`, 'retail', openingDate);
  await b.s.invoke(b.s.owner, 'retail.setup', { warehouseId: shop.id, rates: ['21'] });
  const retail = {
    date: openingDate,
    warehouseId: shop.id,
    evidenceId: b.evidenceId,
    from: '371',
    rows: [{ rate: '21', sale: '605.00', markup: '0.00' }],
  };
  await b.opening([
    { account: '214', side: 'D', amount: '3600.00' },
    { account: '2814', side: 'C', amount: '1400.00' },
    { account: '371', side: 'D', amount: '1100.00' },
    { account: '473', side: 'D', amount: '100.00' },
    { account: '1012', side: 'C', amount: '3400.00' },
  ]);
  return { b, item, depot, retail };
};

test('a stock opening posted after the general opening keeps the retail opening warning', async () => {
  const { b, item, depot, retail } = await retailWarningBooks();
  await b.post('stock.opening', {
    date: '2026-01-02',
    warehouseId: depot.id,
    evidenceId: b.evidenceId,
    reference: 'INV-2025',
    lines: [{ itemId: item.id, quantity: '10', value: '500.00' }],
  });
  expect((await orderWarnings(b, retail)).length).toBe(1);
});

test('a reversed ordinary entry keeps the retail opening warning silent', async () => {
  const { b, retail } = await retailWarningBooks();
  const ordinary = await b.s.book(
    'ledger.general',
    journal(
      b.evidenceId,
      [
        { account: '5311', side: 'D', amount: '10.00' },
        { account: '1012', side: 'C', amount: '10.00' },
      ],
      { date: '2026-01-05' },
    ),
  );
  expect(await orderWarnings(b, retail)).toEqual([]);
  await b.s.book('ledger.reverse', {
    entryId: ordinary.entry!.id,
    date: '2026-01-05',
    evidenceId: b.evidenceId,
    reason: 'Se anulează nota.',
    method: 'red',
  });
  expect(await orderWarnings(b, retail)).toEqual([]);
});

test('each takeover depends on the general opening, and either can be corrected while the other stands', async () => {
  const b = await company();
  const { opening, assets, stock, loan, vat } = await takeover(b);
  const postedVat = await b.post('vat.carryDeferred', vat);
  const generalReverse = reversalInput(b, opening);
  expect((await preview(b, 'ledger.reverse', generalReverse)).issues).toMatchObject([
    {
      code: 'VAT_CARRY_DEPENDENCY',
      severity: 'block',
      message: `Stornați întâi nota de preluare a TVA nr. ${postedVat.entry!.number} din ${openingDate}.`,
    },
  ]);
  const postedAssets = await b.post('assets.takeover', assets);
  await b.post('stock.opening', stock);
  await b.post('loans.schedule', loan);
  expect(
    (await preview(b, 'ledger.reverse', generalReverse)).issues.map(({ code }) => code),
  ).toEqual(['ASSET_TAKEOVER_DEPENDENCY', 'VAT_CARRY_DEPENDENCY']);
  expect(
    (await preview(b, 'ledger.reverse', reversalInput(b, postedVat, '2026-01-02'))).issues,
  ).toMatchObject([{ code: 'VAT_CARRY_REVERSAL_DATE', severity: 'block' }]);
  expect((await preview(b, 'ledger.reverse', reversalInput(b, postedVat))).issues).toEqual([
    {
      code: 'VAT_CARRY_REPLACEMENT',
      severity: 'ack',
      message:
        'După stornare, contabilizați noua preluare a TVA înaintea oricărei înregistrări curente: după prima înregistrare curentă, preluarea TVA nu mai poate fi contabilizată.',
    },
  ]);
  expect((await b.post('ledger.reverse', reversalInput(b, postedVat))).status).toBe('posted');
  expect((await preview(b, 'ledger.reverse', generalReverse)).issues).toMatchObject([
    { code: 'ASSET_TAKEOVER_DEPENDENCY', severity: 'block' },
  ]);
  for (const openingEntryId of [postedAssets.entry!.id, randomUUID()]) {
    expect(
      (await preview(b, 'vat.carryDeferred', { ...vat, openingEntryId })).issues,
    ).toContainEqual(
      expect.objectContaining({
        code: 'VAT_CARRY_OPENING',
        message: 'Indicați nota generală de deschidere în vigoare, contabilizată la aceeași dată.',
      }),
    );
  }
  const replacementVat = await b.post('vat.carryDeferred', vat);
  expect(replacementVat.entry!.id).not.toBe(postedVat.entry!.id);
  // The carry's guards stay off the storno of the other part while the carry stands.
  for (const [date, codes] of [
    ['2026-01-02', ['ASSET_TAKEOVER_REVERSAL_DATE']],
    [openingDate, []],
  ] as const)
    expect(
      (await preview(b, 'ledger.reverse', reversalInput(b, postedAssets, date))).issues.map(
        ({ code }) => code,
      ),
    ).toEqual([...codes]);
  expect((await b.post('ledger.reverse', reversalInput(b, postedAssets))).status).toBe('posted');
  expect((await b.post('assets.takeover', assets)).status).toBe('posted');
});

// Without the fixed-asset takeover the carry alone must still find the first ordinary entry.
test.each([true, false])(
  'the first ordinary entry blocks a VAT reversal even if it was already approved (fixed assets taken over: %s)',
  async (withAssets) => {
    const b = await company();
    const { opening, assets, vat } = await takeover(b);
    const takenOver = withAssets ? await b.post('assets.takeover', assets) : undefined;
    const carry = await b.post('vat.carryDeferred', vat);
    const reverse = reversalInput(b, carry);
    const approved = await b.approved(await b.s.propose('ledger.reverse', reverse));
    const date = '2026-01-05';
    const ordinary = await b.s.book(
      'ledger.general',
      journal(
        b.evidenceId,
        [
          { account: '5311', side: 'D', amount: '10.00' },
          { account: '1012', side: 'C', amount: '10.00' },
        ],
        { date },
      ),
    );
    expect(await b.s.refused(b.s.post(approved))).toMatchObject({ code: 'STALE' });
    const revised = await b.s.revise('ledger.reverse', approved, reverse);
    expect(revised.issues).toMatchObject([
      {
        code: 'VAT_CARRY_REVERSAL_LATE',
        severity: 'block',
        message: expect.stringContaining(
          `nr. ${ordinary.entry!.number} din jurnalul DIVERSE, din data de ${date}`,
        ),
      },
    ]);
    // The general opening is fixed too: both refusals name the one step still possible.
    const late = `care nu se mai poate storna după nota nr. ${ordinary.entry!.number} din jurnalul DIVERSE, din data de ${date}. Corectați soldurile preluate printr-o înregistrare curentă.`;
    const general = await preview(b, 'ledger.reverse', reversalInput(b, opening));
    expect(general.issues).toEqual([
      ...(takenOver
        ? [
            {
              code: 'ASSET_TAKEOVER_LATE',
              severity: 'block' as const,
              message: `Nota generală de deschidere nu mai poate fi stornată: de ea depinde nota de preluare a mijloacelor fixe nr. ${takenOver.entry!.number} din ${openingDate}, ${late}`,
            },
          ]
        : []),
      {
        code: 'VAT_CARRY_DEPENDENCY',
        severity: 'block' as const,
        message: `Nota generală de deschidere nu mai poate fi stornată: de ea depinde nota de preluare a TVA nr. ${carry.entry!.number} din ${openingDate}, ${late}`,
      },
    ]);
  },
);

// Posting evaluates the storno again: what it approved no longer holds once a part depends on it.
test.each([true, false])(
  'a general opening storno approved before the takeover parts cannot post after them (fixed assets taken over: %s)',
  async (withAssets) => {
    const b = await company();
    const { opening, assets, vat } = await takeover(b);
    const reverse = reversalInput(b, opening);
    const approved = await b.approved(await b.s.propose('ledger.reverse', reverse));
    const takenOver = withAssets ? await b.post('assets.takeover', assets) : undefined;
    const carry = await b.post('vat.carryDeferred', vat);
    expect(takenOver?.status ?? 'posted').toBe('posted');
    expect(await b.s.refused(b.s.post(approved))).toMatchObject({ code: 'STALE' });
    const revised = await b.s.revise('ledger.reverse', approved, reverse);
    expect(revised.issues).toEqual([
      ...(takenOver
        ? [
            {
              code: 'ASSET_TAKEOVER_DEPENDENCY',
              severity: 'block' as const,
              message: 'Stornați întâi preluarea mijloacelor fixe din această balanță.',
            },
          ]
        : []),
      {
        code: 'VAT_CARRY_DEPENDENCY',
        severity: 'block' as const,
        message: `Stornați întâi nota de preluare a TVA nr. ${carry.entry!.number} din ${openingDate}.`,
      },
    ]);
  },
);

test('sales continuation preserves every D300 row, ledger balance and release across a partly paid opening', async () => {
  const native = await company(2025);
  const { mixed, standard } = await salesDocuments(native);
  for (const invoice of [mixed, standard])
    await native.post('invoices.recognize', { documentId: invoice.id, account: '704' });
  await native.bankReceipt(native.s.year.id, 'MIXT-1', '500.00', {
    from: '2025-12-01',
    to: december,
    date: '2025-12-20',
    opening: '0.00',
    closing: '500.00',
  });
  const authority = await native.s.invoke<{ id: string }>(native.s.owner, 'parties.create', {
    kind: 'ro_public_institution',
    country: 'RO',
    name: 'ANAF',
  });
  await native.post('vat.settle', {
    period: '2025-12',
    date: december,
    authorityId: authority.id,
    evidenceId: await native.ev('decont-decembrie.pdf'),
  });
  const year = await native.close2025({
    bank: [{ account: '5121', currency: 'RON', balance: '500.00' }],
  });

  const carried = await company();
  const opening = await carriedSales(carried);
  expect(opening.issues).toContainEqual(
    expect.objectContaining({
      code: 'VAT_CARRY_SETTLEMENTS_ONLY',
      severity: 'ack',
      path: 'invoices.0.outstanding',
      message: expect.stringContaining('numai din încasări sau plăți'),
    }),
  );
  expect(opening.subject).toBe('opening:2026-01-01:vat');
  expect(opening.effect?.journalCode).toBe('DESCHIDERE');
  expect(
    opening.effect?.taxEntries.map(({ code, base, amount, taxPoint, taxPeriod, exigibility }) => [
      code,
      base,
      amount,
      taxPoint,
      taxPeriod,
      exigibility,
    ]),
  ).toEqual([
    ['S-21', '621.50', '130.51', '2025-12-15', '2025-12', null],
    ['S-11', '62.15', '6.84', '2025-12-15', '2025-12', null],
    ['S-21', '200.00', '42.00', '2025-12-15', '2025-12', null],
  ]);
  const oldBalance = await native.s.trialBalance('2025-12-01', december);
  const newBalance = await carried.s.trialBalance(openingDate, openingDate);
  expect(
    newBalance.rows.filter((row) => row.account !== '473').map((row) => [row.account, row.opening]),
  ).toEqual(
    oldBalance.rows
      .filter((row) => row.closing.debit !== '0.00' || row.closing.credit !== '0.00')
      .map((row) => [row.account, row.closing]),
  );
  expect(newBalance.rows.find((row) => row.account === '473')?.closing).toEqual({
    debit: '0.00',
    credit: '0.00',
  });

  const former = await januarySalesPayments(native, year.id);
  const continued = await januarySalesPayments(carried, carried.s.year.id);
  expect(continued.map(tax)).toEqual(former.map(tax));
  // Re-anchoring to the opening balance would release 31.80 instead.
  expect(
    continued[0]!.effect?.taxEntries.find((entry) => entry.code === 'S-21' && entry.exigibility)
      ?.amount,
  ).toBe('31.79');
  const vatAccounts = ['4427', '4428'];
  const balances = await januaryBalance(carried, carried.s.year.id, vatAccounts);
  expect(balances).toEqual(await januaryBalance(native, year.id, vatAccounts));
  expect(balances).toEqual({
    '4427': { debit: '0.00', credit: '54.46' },
    '4428': { debit: '0.00', credit: '124.89' },
  });
  // December's 83.65 is unpaid in both books.
  expect(await d300(carried, 84)).toEqual(await d300(native, 84));
  const d394 = await carried.prepare('D394');
  expect(d394.state).toBe('prepared');
  expect(summary(d394)).toMatchObject({
    operations: [],
    vatOnCollection: { collected: { '21': 53, '11': 2 }, deductible: {} },
  });
  const d406 = await carried.prepare('D406');
  expect(d406.state).toBe('prepared');
  const generalLedger = (await xml(carried, d406)).split('<nsSAFT:GeneralLedgerEntries>')[1]!;
  const reported = [...generalLedger.matchAll(/<nsSAFT:TaxCode>(38010[67])</g)].map(
    (match) => match[1],
  );
  expect(reported).toEqual(['380106', '380107', '380106']);
});

test.each([
  {
    order: 'credit first',
    payableVat: '12.53',
    clearing: '1412.53',
    vat: '202.47',
    negative: false,
  },
  {
    order: 'payment first',
    payableVat: '13.79',
    clearing: '1413.79',
    vat: '201.21',
    negative: false,
  },
  {
    order: 'negative invoice first',
    payableVat: '12.53',
    clearing: '1412.53',
    vat: '202.47',
    negative: true,
  },
])(
  'sales continuation preserves a two-rate invoice with a pre-opening credit ($order)',
  async ({ order, payableVat, clearing, vat, negative }) => {
    const native = await company(2025);
    const carried = await company();
    const documents = async (b: VatBooks) => {
      const invoice = await b.doc({
        number: 'MIXT-2',
        direction: 'sale',
        net: '2000.00',
        tax: '320.00',
        gross: '2320.00',
        taxes: [
          { rate: '21', net: '1000.00', tax: '210.00' },
          { rate: '11', net: '1000.00', tax: '110.00' },
        ],
      });
      const credit = await b.doc({
        number: 'NC-2',
        direction: 'sale',
        originalNumber: 'MIXT-2',
        date: '2025-12-20',
        ...(negative
          ? { originalDate: '2025-12-15', net: '-500.00', tax: '-105.00', gross: '-605.00' }
          : { credit: true, net: '500.00', tax: '105.00', gross: '605.00' }),
      });
      return { invoice, credit };
    };
    const { invoice, credit } = await documents(native);
    await native.post('invoices.recognize', { documentId: invoice.id, account: '704' });
    const receive = (date: string) =>
      native.bankReceipt(native.s.year.id, 'MIXT-2', '100.00', {
        from: '2025-12-01',
        to: december,
        date,
        opening: '0.00',
        closing: '100.00',
      });
    if (order === 'payment first') await receive('2025-12-18');
    await native.post('invoices.credit', {
      documentId: credit.id,
      originalDocumentId: invoice.id,
      account: '704',
    });
    if (order !== 'payment first') await receive('2025-12-22');
    const authority = await native.s.invoke<{ id: string }>(native.s.owner, 'parties.create', {
      kind: 'ro_public_institution',
      country: 'RO',
      name: 'ANAF',
    });
    await native.post('vat.settle', {
      period: '2025-12',
      date: december,
      authorityId: authority.id,
      evidenceId: native.evidenceId,
    });
    const year = await native.close2025({
      bank: [{ account: '5121', currency: 'RON', balance: '100.00' }],
    });

    const historical = await documents(carried);
    const carriedAuthority = await carried.s.invoke<{ id: string }>(
      carried.s.owner,
      'parties.create',
      {
        kind: 'ro_public_institution',
        country: 'RO',
        name: 'ANAF',
      },
    );
    const opening = await carried.opening(
      [
        { account: '5121', side: 'D', amount: '100.00' },
        { account: '473', side: 'D', amount: clearing },
        { account: '4423', side: 'C', amount: payableVat, newItem: 'vat-2025-12' },
        { account: '121', side: 'C', amount: '1500.00' },
      ],
      { newItems: [{ ref: 'vat-2025-12', partyId: carriedAuthority.id, dueDate: '2026-01-26' }] },
    );
    await carried.post(
      'vat.carryDeferred',
      carried.carryInput(opening, [
        {
          documentId: historical.invoice.id,
          partyId: historical.invoice.partyId,
          outstanding: '1615.00',
          credits: [historical.credit.id],
          ...(order === 'payment first'
            ? { creditDetails: { [historical.credit.id]: { outstandingBefore: '2220.00' } } }
            : {}),
        },
      ]),
    );
    const balances = await carried.s.trialBalance(openingDate, openingDate);
    expect(balances.rows.find((row) => row.account === '4428')?.opening.credit).toBe(vat);
    const januaryReceipt = (b: VatBooks) =>
      b.cashEntry('receipt', 'MIXT-2', '600.00', '2026-01-10');
    expect(tax(await januaryReceipt(carried))).toEqual(tax(await januaryReceipt(native)));
    expect(await januaryBalance(carried, carried.s.year.id, ['4428'])).toEqual(
      await januaryBalance(native, year.id, ['4428']),
    );
    const unpaid = Math.round(Number(payableVat));
    expect(await d300(carried, unpaid)).toEqual(await d300(native, unpaid));
  },
);

test('supplier cash VAT continues into January D300 and the deduction on 4426', async () => {
  const native = await company(2025, false);
  await native.opening([
    { account: '5311', side: 'D', amount: '5000.00' },
    { account: '1012', side: 'C', amount: '5000.00' },
  ]);
  const purchase = { number: 'ACH-1', net: '1000.00', tax: '210.00', gross: '1210.00' };
  const original = await native.doc(purchase);
  const allocations = [
    { account: '628', vat: 'S-21', amount: '500.00', deduction: 'full' },
    { account: '626', vat: 'S-21', amount: '500.00', deduction: 'none' },
  ] as const;
  await native.post('invoices.recognize', {
    documentId: original.id,
    allocations,
  });
  const year = await native.close2025({
    cash: [{ account: '5311', currency: 'RON', counted: '5000.00' }],
  });

  const carried = await company(2026, false);
  const document = await carried.doc(purchase);
  const opening = await carried.opening([
    { account: '5311', side: 'D', amount: '5000.00' },
    { account: '121', side: 'D', amount: '1105.00' },
    { account: '1012', side: 'C', amount: '5000.00' },
    { account: '473', side: 'C', amount: '1105.00' },
  ]);
  const entry = await carried.post(
    'vat.carryDeferred',
    carried.carryInput(opening, [
      {
        documentId: document.id,
        partyId: document.partyId,
        outstanding: '1210.00',
        allocations: [...allocations],
      },
    ]),
  );
  expect(entry.effect?.taxEntries[0]?.attributes).toMatchObject({
    cashVat: 'supplier',
    carried: 'opening',
    invoice: document.id,
    documentType: 'invoice',
    number: 'ACH-1',
    counterpartyTaxId: 'RO14399840',
  });

  const payment = (b: VatBooks) => b.cashEntry('payment', 'ACH-1', '1210.00', '2026-01-12');
  expect(tax(await payment(carried))).toEqual(tax(await payment(native)));
  const accounts = ['4426', '4428'];
  const balances = await januaryBalance(carried, carried.s.year.id, accounts);
  expect(balances).toEqual(await januaryBalance(native, year.id, accounts));
  expect(balances['4426']).toEqual({ debit: '105.00', credit: '0.00' });
  expect(await d300(carried)).toEqual(await d300(native));
  const d394 = await carried.prepare('D394');
  expect(d394.state).toBe('prepared');
  expect(summary(d394)).toMatchObject({ operations: [], cashVatDeductible: { '21': 105 } });
});

test('a limited purchase uses the register share and rounds a half-ban like native recognition', async () => {
  const native = await company(2025, false);
  const carried = await company(2026, false);
  const purchase = { number: 'ACH-LIMITAT', net: '100.05', tax: '21.01', gross: '121.06' };
  const cash = { account: '5311', side: 'D' as const, amount: '500.00' };
  const capital = { account: '1012', side: 'C' as const, amount: '500.00' };
  await native.opening([cash, capital]);
  const original = await native.doc(purchase);
  const vehicle = 'GL-12-XFA';
  const question = await native.s.invoke<{ id: string }>(native.s.owner, 'questions.ask', {
    kind: 'vehicle.use',
    subject: { kind: 'vehicle', id: vehicle },
    params: {},
  });
  await native.s.invoke(native.s.owner, 'questions.answer', {
    questionId: question.id,
    value: { use: 'mixed', from: '2025-01-01' },
  });
  await native.s.post(
    await native.approved(
      await native.s.invoke<ProposalView>(native.s.owner, 'proposals.propose', {
        treatment: 'invoices.recognize',
        input: { documentId: original.id, account: '612', vehicle, deduction: 'limited' },
        basis: { answers: [question.id] },
      }),
    ),
  );
  const year = await native.close2025({
    cash: [{ account: '5311', currency: 'RON', counted: '500.00' }],
  });
  const document = await carried.doc(purchase);
  const opening = await carried.opening([
    cash,
    capital,
    { account: '121', side: 'D', amount: '110.55' },
    { account: '473', side: 'C', amount: '110.55' },
  ]);
  const entry = await carried.post(
    'vat.carryDeferred',
    carried.carryInput(opening, [
      {
        documentId: document.id,
        partyId: document.partyId,
        outstanding: '121.06',
        deduction: 'limited',
      },
    ]),
  );
  expect(entry.effect?.taxEntries[0]).toMatchObject({ booked: '10.51' });
  const payment = (b: VatBooks) => b.cashEntry('payment', purchase.number, '60.53', '2026-01-12');
  expect(tax(await payment(carried))).toEqual(tax(await payment(native)));
  expect(await januaryBalance(carried, carried.s.year.id, ['4426', '4428'])).toEqual(
    await januaryBalance(native, year.id, ['4426', '4428']),
  );
  expect(await d300(carried)).toEqual(await d300(native));
});

test('a credit note and an offset use the carried VAT like native postings', async () => {
  const run = async (carried: boolean) => {
    const b = await company(carried ? 2026 : 2025);
    const sale = await b.doc({ number: 'V-1', direction: 'sale' });
    const purchase = await b.doc({ number: 'C-1' });
    if (carried) {
      // Sale and purchase mirror each other and leave nothing on the clearing account.
      const opening = await b.opening([
        { account: '5311', side: 'D', amount: '100.00' },
        { account: '1012', side: 'C', amount: '100.00' },
      ]);
      await b.post(
        'vat.carryDeferred',
        b.carryInput(opening, [
          { documentId: sale.id, partyId: sale.partyId, outstanding: '121.00' },
          {
            documentId: purchase.id,
            partyId: purchase.partyId,
            outstanding: '121.00',
            deduction: 'full',
          },
        ]),
      );
    } else {
      await b.post('invoices.recognize', { documentId: sale.id, account: '704' });
      await b.post('invoices.recognize', { documentId: purchase.id, account: '628' });
      await b.close2025();
    }
    const credit = await b.doc({
      direction: 'sale',
      credit: true,
      number: 'NC-1',
      originalNumber: 'V-1',
      date: '2026-01-03',
      net: '50.00',
      tax: '10.50',
      gross: '60.50',
    });
    const corrected = await b.post('invoices.credit', {
      documentId: credit.id,
      originalDocumentId: sale.id,
      account: '704',
    });
    const offset = await b.post('items.offset', {
      date: '2026-01-08',
      evidenceId: await b.ev('compensare.pdf'),
      receivables: [{ openItem: (await b.lookup('V-1')).id, amount: '60.50' }],
      payables: [{ openItem: (await b.lookup('C-1')).id, amount: '60.50' }],
    });
    return [tax(corrected), tax(offset)];
  };
  const carried = await run(true);
  expect(carried).toEqual(await run(false));
  expect(carried[0]?.[0]).toMatchObject({ code: 'S-21', amount: '-10.50', exigibility: null });
  expect(carried[1]?.filter((entry) => entry.exigibility).map((entry) => entry.amount)).toEqual([
    '10.50',
    '10.50',
  ]);
});

test('legacy balance requires an acknowledgement and stays outside D300, D394 and D406', async () => {
  const b = await company();
  const opening = await b.opening([
    { account: '121', side: 'D', amount: '98.76' },
    { account: '473', side: 'C', amount: '98.76' },
  ]);
  const evidenceId = await b.ev('sold-legacy.pdf');
  const input = {
    ...b.carryInput(opening),
    unitemized: [{ side: 'C', amount: '98.76', evidenceId }],
  };
  const proposal = await b.s.propose('vat.carryDeferred', input);
  expect(proposal.issues).toEqual([
    expect.objectContaining({
      code: 'VAT_CARRIED_UNITEMIZED',
      severity: 'ack',
      message: expect.stringContaining('sold-legacy.pdf'),
      details: { evidenceId },
    }),
  ]);
  expect(proposal.issues[0]!.message).toContain(
    'nu va fi declarată în nicio declarație până la regularizare',
  );
  expect(proposal.issues[0]!.message).not.toContain(evidenceId);
  expect((await b.s.refused(b.s.approve(proposal)))?.code).toBe('ACKNOWLEDGEMENT_REQUIRED');
  const carried = await b.s.post(await b.approved(proposal));
  const finding = {
    code: 'VAT_CARRIED_UNITEMIZED',
    severity: 'warn',
    message: expect.stringMatching(/98\.76 lei.*sold-legacy\.pdf/),
    items: [evidenceId],
  };
  const close = await b.s.close('2026-01');
  const closeFinding = (close.preview as { findings: Finding[] }).findings.find(
    ({ code }) => code === finding.code,
  );
  expect(closeFinding?.message).not.toContain(evidenceId);
  expect(closeFinding).toMatchObject(finding);
  const work = () => b.s.work(b.s.owner, { kinds: ['close.finding'], limit: 200 });
  expect(await work()).toContainEqual(
    expect.objectContaining({
      kind: 'close.finding',
      severity: 'warn',
      message: finding.message,
      details: expect.objectContaining({ code: finding.code, items: [evidenceId] }),
    }),
  );
  expect(proposal.effect?.taxEntries[0]).toMatchObject({
    code: 'VAT-CARRY-UNITEMIZED',
    base: '0.00',
    booked: '98.76',
    exigibility: null,
    taxPeriod: null,
  });
  await b.post('ledger.reverse', {
    entryId: carried.entry!.id,
    date: openingDate,
    evidenceId,
    reason: 'Sold preluat eronat.',
    method: 'red',
  });
  expect(await work()).not.toContainEqual(
    expect.objectContaining({ details: expect.objectContaining({ code: finding.code }) }),
  );
  await b.post('vat.carryDeferred', input);
  const current = await b.doc({ number: 'C-CURENT', date: '2026-02-10' });
  await b.post('invoices.recognize', { documentId: current.id, account: '628' });
  for (const kind of ['D300', 'D394', 'D406'] as const) {
    const artifact = await b.prepare(kind, '2026-02');
    expect(artifact.state).toBe('prepared');
    const file = await xml(b, artifact);
    expect(file).not.toContain('VAT-CARRY-UNITEMIZED');
    // SAF-T includes the balance on 4428 in the chart, outside the period's VAT transactions.
    if (kind !== 'D406') expect(file).not.toContain('98.76');
  }
  expect(summary(await b.prepare('D300', '2026-02')).rows).toEqual({
    valoare_b: 100,
    tva_b: 21,
    valoare_b1: 100,
    tva_b1: 21,
  });
});

test('evidence without a file name is identified by kind and opening date', async () => {
  const b = await company();
  const opening = await b.opening([
    { account: '121', side: 'D', amount: '10.00' },
    { account: '473', side: 'C', amount: '10.00' },
  ]);
  const evidenceId = await b.ev('   ');
  const proposal = await b.post('vat.carryDeferred', {
    ...b.carryInput(opening),
    unitemized: [{ side: 'C', amount: '10.00', evidenceId }],
  });
  const { preview } = await b.s.close('2026-01');
  const findings = (preview as { findings: Finding[] }).findings;
  for (const message of [
    proposal.issues.find(({ code }) => code === 'VAT_CARRIED_UNITEMIZED')?.message,
    findings.find(({ code }) => code === 'VAT_CARRIED_UNITEMIZED')?.message,
  ]) {
    expect(message).toContain('Document justificativ (application/pdf) din 2026-01-01');
    expect(message).not.toContain(evidenceId);
  }
});

test('carry blocks invalid facts, documents, rates, duplicates and clearing accounts', async () => {
  const taxpayers = new FakeTaxpayers();
  taxpayers.taxpayer(partner, { name: 'Partener sintetic SRL' }).inactivate(partner, '2025-12-01');
  const b = await company(2026, true, taxpayers);
  const opening = await b.opening([
    { account: '473', side: 'D', amount: '100.00' },
    { account: '121', side: 'C', amount: '100.00' },
  ]);
  const sale = await b.doc({ number: 'V-1', direction: 'sale' });
  const credit = await b.doc({ number: 'NC-1', direction: 'sale', credit: true });
  const weird = await b.doc({
    number: 'V-2',
    direction: 'sale',
    rate: '17',
    tax: '17.00',
    gross: '117.00',
  });
  const row = { documentId: sale.id, partyId: sale.partyId, outstanding: '121.00' };
  const main = b.carryInput(opening, [row]);
  const preview = (input: Record<string, unknown>) =>
    b.s.invoke<ProposalView>(b.s.owner, 'proposals.preview', {
      treatment: 'vat.carryDeferred',
      input: { ...main, ...input },
    });
  const refuses = async (input: Record<string, unknown>, code: string) =>
    expect((await preview(input)).issues).toContainEqual(
      expect.objectContaining({ code, severity: 'block' }),
    );
  await refuses({ date: '2026-01-02' }, 'OPENING_DATE');
  await refuses({ evidenceId: randomUUID() }, 'EVIDENCE');
  await refuses(
    { invoices: [], unitemized: [{ side: 'D', amount: '0.00' }] },
    'VAT_CARRY_UNITEMIZED_AMOUNT',
  );
  await refuses({ invoices: [{ ...row, documentId: randomUUID() }] }, 'DOCUMENT');
  await refuses({ invoices: [{ ...row, documentId: credit.id }] }, 'DOCUMENT_KIND');
  await refuses({ invoices: [{ ...row, partyId: randomUUID() }] }, 'DOCUMENT_PARTY');
  await refuses({ invoices: [{ ...row, outstanding: '121.01' }] }, 'VAT_CARRY_OUTSTANDING');
  await refuses({ invoices: [{ ...row, controlAccount: '401' }] }, 'VAT_CARRY_CONTROL');
  expect((await preview({ invoices: [{ ...row, credits: [credit.id] }] })).issues).toContainEqual(
    expect.objectContaining({
      code: 'VAT_CARRY_CREDIT',
      severity: 'block',
      message: expect.stringContaining('Nota de credit NC-1 nu face referire la factura V-1'),
    }),
  );
  await refuses({ invoices: [{ ...row, deduction: 'full' }] }, 'VAT_CARRY_DEDUCTION');
  const unsupported = await b.doc({ number: 'EUR', direction: 'sale', currency: 'EUR' });
  await refuses({ invoices: [{ ...row, documentId: unsupported.id }] }, 'VAT_CARRY_UNSUPPORTED');
  const later = await b.doc({ number: 'NOUĂ', direction: 'sale', date: openingDate });
  await refuses({ invoices: [{ ...row, documentId: later.id }] }, 'VAT_CARRY_INVOICE_DATE');
  const broken = await b.doc({
    number: 'DEFALCARE',
    direction: 'sale',
    net: '200.00',
    tax: '42.00',
    gross: '242.00',
    taxes: [
      { rate: '21', net: '100.00', tax: '21.00' },
      { rate: '21', net: '100.00', tax: '21.00' },
    ],
  });
  await refuses(
    { invoices: [{ ...row, documentId: broken.id, outstanding: '242.00' }] },
    'VAT_CARRY_BREAKDOWN',
  );
  await refuses(
    { invoices: [{ ...row, documentId: weird.id, outstanding: '117.00' }] },
    'VAT_RATE',
  );
  await refuses({ invoices: [row, row] }, 'DUPLICATE_DOCUMENT');
  await refuses({ invoices: [{ ...row, affiliated: true }] }, 'VAT_CARRY_REGIME');
  await refuses({ invoices: [{ ...row, outstanding: '100.00' }] }, 'VAT_CARRY_COUNTER_BALANCE');
  expect(
    (await preview({ invoices: [{ ...row, outstanding: '100.00' }] })).issues.find(
      (issue) => issue.code === 'VAT_CARRY_COUNTER_BALANCE',
    )?.message,
  ).not.toMatch(/\d+\.\d{2}/);
  await refuses({ counterAccount: '4428' }, 'VAT_CARRY_COUNTER_ACCOUNT');
  await refuses({ counterAccount: '401' }, 'VAT_CARRY_COUNTER_ACCOUNT');
  await refuses({ openingEntryId: randomUUID() }, 'VAT_CARRY_OPENING');
  // The register has no standard rate before the Code took effect (1 January 2016).
  const old = await b.doc({ number: 'V-VECHI', direction: 'sale', date: '2015-12-15' });
  for (const [axis, value] of [
    ['vat.status', 'normal_vat'],
    ['vat.cash', 'yes'],
    ['vat.period', 'monthly'],
  ] as const) {
    const { issues } = await preview({ invoices: [{ ...row, documentId: old.id }] });
    expect(issues).toEqual([
      expect.objectContaining({
        code: 'VAT_CARRY_PROFILE',
        severity: 'block',
        message: expect.stringContaining(axisName(axis)),
      }),
    ]);
    expect(issues[0]!.message).not.toContain(axis);
    await b.fact(axis, value, '2015-01-01');
  }
  await refuses({ invoices: [{ ...row, documentId: old.id }] }, 'RULE_GAP');
  // In 2023 the standard rate was 19%: a 21% invoice of then is refused on its rate.
  const before2024 = await b.doc({ number: 'COTĂ-2023', direction: 'sale', date: '2023-12-15' });
  await refuses({ invoices: [{ ...row, documentId: before2024.id }] }, 'VAT_RATE');
  const wrongOldRate = await b.doc({ number: 'COTĂ-2024', direction: 'sale', date: '2024-12-15' });
  await refuses({ invoices: [{ ...row, documentId: wrongOldRate.id }] }, 'VAT_RATE');
  const supplier = await b.doc({ number: 'F-INACTIV' });
  const purchaseRow = { documentId: supplier.id, partyId: supplier.partyId, outstanding: '121.00' };
  await refuses({ invoices: [purchaseRow] }, 'VAT_CARRY_DEDUCTION');
  await refuses({ invoices: [{ ...purchaseRow, deduction: 'none' }] }, 'VAT_CARRY_NO_DEFERRAL');
  await b.s.invoke(b.s.owner, 'parties.checkStatus', {
    partyIds: [supplier.partyId],
    date: '2025-12-15',
  });
  await refuses({ invoices: [{ ...purchaseRow, deduction: 'full' }] }, 'SUPPLIER_INACTIVE');
  await b.fact('vat.cash', 'no', '2025-12-01');
  await refuses({}, 'VAT_CARRY_REGIME');
  const purchase = await b.doc({ number: 'C-1', date: '2025-12-16', note: '' });
  await refuses(
    {
      invoices: [
        {
          ...row,
          documentId: purchase.id,
          partyId: purchase.partyId,
          deduction: 'full',
        },
      ],
    },
    'VAT_CARRY_REGIME',
  );
  await b.fact('vat.status', 'non_vat', '2025-12-01');
  await refuses({}, 'VAT_CARRY_STATUS');
  await b.fact('entity.form', 'pfa', openingDate);
  await b.fact('books.system', 'single', openingDate);
  await refuses({}, 'SINGLE_ENTRY_EXCLUDED');
});

test('credit refusals identify the rate, balance or duplicate document at fault', async () => {
  const b = await company();
  const sale = await b.doc({ direction: 'sale', number: 'V-CREDIT' });
  const credit = (number: string, rate: string, tax: string, gross: string) =>
    b.doc({
      number,
      date: '2025-12-20',
      direction: 'sale',
      credit: true,
      originalNumber: 'V-CREDIT',
      net: '20.00',
      rate,
      tax,
      gross,
    });
  const valid = await credit('NC-VALID', '21', '4.20', '24.20');
  const wrongRate = await credit('NC-COTĂ', '11', '2.20', '22.20');
  const opening = await b.opening([
    { account: '473', side: 'D', amount: '80.00' },
    { account: '121', side: 'C', amount: '80.00' },
  ]);
  const refuses = async (
    credits: string[],
    message: string,
    creditDetails?: Record<string, { outstandingBefore: string }>,
  ) => {
    const input = b.carryInput(opening, [
      { documentId: sale.id, partyId: sale.partyId, outstanding: '96.80', credits, creditDetails },
    ]);
    const { issues } = await b.s.invoke<ProposalView>(b.s.owner, 'proposals.preview', {
      treatment: 'vat.carryDeferred',
      input,
    });
    expect(issues).toContainEqual(
      expect.objectContaining({
        code: 'VAT_CARRY_CREDIT',
        message: expect.stringContaining(message),
      }),
    );
  };
  await refuses([wrongRate.id], 'Nota de credit NC-COTĂ are cota de TVA de 11%');
  await refuses(
    [valid.id],
    'Nota de credit NC-VALID reduce soldul de 120.00 lei sub soldul preluat de 96.80 lei',
    { [valid.id]: { outstandingBefore: '120.00' } },
  );
  await refuses([valid.id, valid.id], 'Nota de credit NC-VALID apare de mai multe ori');
});

async function creditedOpening(b: VatBooks) {
  const sale = await b.doc({ direction: 'sale', number: 'V-CREDIT' });
  const credit = await b.doc({
    number: 'NC-VALID',
    date: '2025-12-20',
    direction: 'sale',
    credit: true,
    originalNumber: 'V-CREDIT',
    originalDate: '2025-12-15',
    net: '20.00',
    tax: '4.20',
    gross: '24.20',
  });
  const opening = await b.opening([
    { account: '473', side: 'D', amount: '80.00' },
    { account: '121', side: 'C', amount: '80.00' },
    { account: '5311', side: 'D', amount: '50.00' },
    { account: '5311', side: 'C', amount: '50.00' },
  ]);
  const carry = b.carryInput(opening, [
    { documentId: sale.id, partyId: sale.partyId, outstanding: '96.80', credits: [credit.id] },
  ]);
  return { credit, opening, carry };
}

test('a standing carry takes its listed credit off the worklist until reversed', async () => {
  const b = await company();
  const { credit, carry } = await creditedOpening(b);
  const hasCredit = async () =>
    (await b.s.work(b.s.owner, { kinds: ['document.unproposed'], limit: 200 })).some(
      ({ subject }) => subject.id === credit.id,
    );
  expect(await hasCredit()).toBe(true);
  const proposed = await b.s.propose('vat.carryDeferred', {
    ...carry,
    invoices: [{ ...carry.invoices[0], credits: [] }],
  });
  const revised = await b.s.revise('vat.carryDeferred', proposed, carry);
  expect(await hasCredit()).toBe(true);
  const posted = await b.s.post(await b.approved(revised));
  expect(await hasCredit()).toBe(false);
  // The journal sees the carried credit as booked too, by the carry's number, journal and date.
  const named = await preview(
    b,
    'ledger.general',
    journal(
      b.evidenceId,
      [
        { account: '4111', side: 'D', amount: '24.20', newItem: 'credit' },
        { account: '5311', side: 'C', amount: '24.20' },
      ],
      {
        date: '2026-01-10',
        reference: 'NC-PROBA',
        newItems: [{ ref: 'credit', partyId: credit.partyId, documentId: credit.id }],
      },
    ),
  );
  expect(named.issues).toContainEqual(
    expect.objectContaining({
      code: 'DOCUMENT_BOOKED',
      message: `Documentul nr. NC-VALID din 2025-12-20 este deja contabilizat prin nota nr. ${posted.entry!.number} din jurnalul DESCHIDERE, din data de ${openingDate}.`,
      details: { documentId: credit.id, entryId: posted.entry!.id },
    }),
  );
  const issue = await b.s.refused(
    b.s.propose('invoices.credit', {
      documentId: credit.id,
      originalDocumentId: carry.invoices[0]!.documentId,
      account: '704',
    }),
  );
  expect(issue).toMatchObject({
    code: 'DOCUMENT_IN_OPENING',
    message: `Documentul nr. NC-VALID din 2025-12-20 a fost preluat prin nota de deschidere nr. ${posted.entry!.number} din ${openingDate}. Nu îl contabilizați din nou.`,
  });
  await b.post('ledger.reverse', reversalInput(b, posted));
  expect(await hasCredit()).toBe(true);
  expect((await b.post('vat.carryDeferred', carry)).status).toBe('posted');
  expect(await hasCredit()).toBe(false);
});

const unproposed = async (b: VatBooks, documentId: string) =>
  (await b.s.work(b.s.owner, { kinds: ['document.unproposed'], limit: 200 })).some(
    ({ subject }) => subject.id === documentId,
  );

test('a credit listed only in an earlier version of the posted carry stays on the worklist', async () => {
  const b = await company();
  const { credit, carry } = await creditedOpening(b);
  const draft = await b.s.propose('vat.carryDeferred', carry);
  const revised = await b.s.revise('vat.carryDeferred', draft, {
    ...carry,
    invoices: [{ ...carry.invoices[0]!, credits: [] }],
  });
  expect((await b.s.post(await b.approved(revised))).status).toBe('posted');
  expect(await unproposed(b, credit.id)).toBe(true);
  const recognized = await b.s.propose('invoices.credit', {
    documentId: credit.id,
    originalDocumentId: carry.invoices[0]!.documentId,
    account: '704',
  });
  expect(recognized.issues.map(({ code }) => code)).not.toContain('DOCUMENT_IN_OPENING');
});

test('a credit listed through a copy of its document takes the whole group off the worklist', async () => {
  const b = await company();
  const { credit, carry } = await creditedOpening(b);
  // The same note with its date misread by a day: a person joins it to the note's group.
  const copy = await b.doc({
    number: 'NC-VALID',
    date: '2025-12-21',
    direction: 'sale',
    credit: true,
    originalNumber: 'V-CREDIT',
    originalDate: '2025-12-15',
    net: '20.00',
    tax: '4.20',
    gross: '24.20',
  });
  expect(
    await b.s.invoke(b.s.reviewer, 'documents.link', { documentId: copy.id, targetId: credit.id }),
  ).toMatchObject({ rootId: credit.id });
  expect(await unproposed(b, credit.id)).toBe(true);
  await b.post('vat.carryDeferred', {
    ...carry,
    invoices: [{ ...carry.invoices[0]!, credits: [copy.id] }],
  });
  expect(await unproposed(b, credit.id)).toBe(false);
});

test('the opening carry validates each recorded credit and accepts a reference-only invoice number', async () => {
  const b = await company();
  const { credit, opening, carry } = await creditedOpening(b);
  const input = vatCarryDeferred.input.parse(carry);
  const { loaded } = await b.s.db.read((tx) =>
    loadState(tx, b.s.owner.companyId, vatCarryDeferred.plan(input)),
  );
  const record = loaded.documents.get(credit.id)!;
  const body = invoiceDocumentSchema.parse(record.body);
  const tax = body.taxes[0]!;
  const reference = invoiceDocumentSchema.shape.invoiceReferences.parse([
    { number: 'V-CREDIT', issueDate: '2025-12-15' },
  ])![0]!;
  type Case = {
    name: string;
    body?: Partial<InvoiceDocument>;
    record?: Partial<typeof record> | null;
    details?: NonNullable<(typeof input.invoices)[number]['creditDetails']>;
    reason: string;
  };
  const cases: Case[] = [
    { name: 'missing', record: null, reason: 'de la poziția 1 nu este disponibil' },
    {
      name: 'invoice body',
      body: { documentType: 'invoice' },
      reason: 'trebuie să fie o notă de credit sau o factură storno',
    },
    {
      name: 'booked',
      record: {
        booking: {
          entryId: opening.entry!.id,
          number: opening.entry!.number,
          date: openingDate as LocalDate,
          journalCode: 'DESCHIDERE',
          opening: true,
        },
      },
      reason: `Nota de credit NC-VALID din 2025-12-20 este deja contabilizată prin nota nr. ${opening.entry!.number} din jurnalul DESCHIDERE, din data de ${openingDate}.`,
    },
    {
      name: 'direction',
      record: { kind: 'creditNote.received' },
      reason: 'alt sens de tranzacție',
    },
    { name: 'partner', record: { partyId: randomUUID() }, reason: 'pentru alt partener' },
    { name: 'currency', body: { currency: 'EUR' }, reason: 'este în EUR' },
    {
      name: 'several invoices',
      body: { invoiceReferences: [reference, { ...reference, number: 'V-OTHER' }] },
      reason: 'face referire la mai multe facturi',
    },
    {
      name: 'reference date',
      body: { invoiceReferences: [{ ...reference, issueDate: '2025-12-14' }] },
      reason: 'nu face referire la factura V-CREDIT din 2025-12-15',
    },
    ...(
      [
        ['before the invoice', { issueDate: '2025-12-14' }],
        ['issued on opening day', { issueDate: openingDate, taxPointDate: '2025-12-20' }],
        ['tax point on opening day', { taxPointDate: openingDate }],
      ] as const
    ).map(([name, body]) => ({
      name,
      body: invoiceDocumentSchema.partial().parse(body),
      reason: 'după emiterea ei și înainte de deschiderea registrelor',
    })),
    {
      name: 'zero',
      body: {
        totals: { ...body.totals, gross: '0.00' },
        taxes: [{ ...tax, base: '0.00', tax: '0.00' }],
      },
      reason: 'o valoare de corecție pozitivă',
    },
    {
      name: 'balance before',
      details: { [credit.id]: { outstandingBefore: '122.00' } },
      reason: 'depășește soldul disponibil de 121.00 lei',
    },
    {
      name: 'breakdown total',
      body: { taxes: [{ ...tax, base: '19.99' }] },
      reason: 'diferă de suma bazelor și a TVA pe cote',
    },
    {
      name: 'category',
      body: { taxes: [{ ...tax, category: 'E' }] },
      reason: 'categoria TVA E',
    },
    {
      name: 'missing rate',
      body: { taxes: [{ ...tax, rate: null }] },
      reason: 'nu indică procentul cotei de TVA',
    },
    {
      name: 'repeated rate',
      body: {
        taxes: [
          { ...tax, base: '10.00', tax: '2.10' },
          { ...tax, base: '10.00', tax: '2.10' },
        ],
      },
      reason: 'repetă cota de TVA de 21%',
    },
    {
      name: 'details for an unlisted credit',
      details: { [randomUUID()]: { outstandingBefore: '121.00' } },
      reason: 'lipsește din lista de preluare',
    },
  ];
  const evaluate = (documents: typeof loaded.documents, details?: Case['details']) =>
    vatCarryDeferred.evaluate(
      { ...input, invoices: [{ ...input.invoices[0]!, creditDetails: details }] },
      { ...loaded, documents },
      new RuleContext(roRegister(), 'preview'),
    );
  const documents = new Map(loaded.documents);
  documents.set(credit.id, {
    ...record,
    body: { ...body, originalInvoiceNumber: null, invoiceReferences: [reference] },
  });
  expect(evaluate(documents).effect).toEqual(evaluate(loaded.documents).effect);
  expect(evaluate(documents).effect).not.toBeNull();
  for (const variant of cases) {
    if (variant.record === null) documents.delete(credit.id);
    else
      documents.set(credit.id, {
        ...record,
        ...variant.record,
        body: { ...body, ...variant.body },
      });
    const evaluated = evaluate(documents, variant.details);
    expect(evaluated.effect, variant.name).toBeNull();
    expect(evaluated.issues, variant.name).toContainEqual(
      expect.objectContaining({
        code: 'VAT_CARRY_CREDIT',
        message: expect.stringContaining(variant.reason),
      }),
    );
  }
});

test('the carry compares net account balances, including later turnover left by older corrections', async () => {
  const b = await company();
  const { carry } = await creditedOpening(b);
  const input = vatCarryDeferred.input.parse(carry);
  const plan = vatCarryDeferred.plan(input);
  const { loaded } = await b.s.db.read((tx) => loadState(tx, b.s.owner.companyId, plan));
  const [day, later] = plan.turnover!.map(turnoverKey);
  const rows = loaded.turnover.get(day!)!;
  const evaluate = (turnover: typeof loaded.turnover) =>
    vatCarryDeferred.evaluate(
      input,
      { ...loaded, turnover },
      new RuleContext(roRegister(), 'preview'),
    );
  expect(evaluate(loaded.turnover).effect).not.toBeNull();
  const balanced = { ...rows[0]!, account: '5121', debit: 5000n, credit: 5000n };
  const turnover = new Map(loaded.turnover);
  turnover.set(later!, [balanced]);
  expect(evaluate(turnover).effect).not.toBeNull();
  for (const [key, amounts] of [
    [later!, [{ ...balanced, credit: 0n }]],
    [day!, rows.filter(({ account }) => account !== '473')],
    [day!, rows.map((row) => (row.account === '473' ? { ...row, debit: row.debit + 1n } : row))],
  ] as const) {
    const changed = new Map(loaded.turnover).set(key, amounts);
    const evaluated = evaluate(changed);
    expect(evaluated.effect).toBeNull();
    expect(evaluated.issues).toContainEqual(
      expect.objectContaining({ code: 'VAT_CARRY_AFTER_POSTING' }),
    );
  }
});

test.each([
  { method: 'red', originalAmount: '100.00' },
  { method: 'red', originalAmount: '50.00' },
  { method: 'black', originalAmount: '100.00' },
  { method: 'black', originalAmount: '50.00' },
])(
  '$method storno accepts the standing opening after replacing $originalAmount',
  async ({ method, originalAmount }) => {
    const b = await company();
    await b.fact('policy.storno', method);
    const sale = await b.doc({ direction: 'sale', number: 'V-DESCHIDERE' });
    const lines = [
      { account: '473', side: 'D' as const, amount: '100.00' },
      { account: '121', side: 'C' as const, amount: '100.00' },
    ];
    const original = await b.opening(lines.map((line) => ({ ...line, amount: originalAmount })));
    const row = { documentId: sale.id, partyId: sale.partyId, outstanding: '121.00' };
    const originalInput = b.carryInput(original, [row]);
    const proposal = await b.s.propose('vat.carryDeferred', originalInput);
    const previous = originalAmount === '100.00' ? await b.s.approve(proposal) : proposal;
    await b.post('ledger.reverse', {
      entryId: original.entry!.id,
      date: openingDate,
      evidenceId: b.evidenceId,
      reason: 'Se corectează nota de deschidere.',
    });
    const corrected = await b.opening(lines);
    expect(corrected.entry!.number).toBe(3);
    if (originalAmount === '100.00')
      expect((await b.s.refused(b.s.post(previous)))?.code).toBe('STALE');
    const blocked = await b.s.revise('vat.carryDeferred', previous, originalInput);
    expect(blocked.issues).toContainEqual(
      expect.objectContaining({
        code: 'VAT_CARRY_OPENING',
        severity: 'block',
        message: expect.stringContaining('a fost stornată'),
      }),
    );
    const proposed = await b.s.revise('vat.carryDeferred', blocked, b.carryInput(corrected, [row]));
    expect((await b.s.post(await b.approved(proposed))).status).toBe('posted');
  },
);

test.each([
  { period: 'monthly', date: '2025-10-02' },
  { period: 'quarterly', date: '2025-11-01' },
])('cutover $date inside a $period VAT period is refused', async ({ period, date }) => {
  const b = await company();
  await b.s.invoke(b.s.owner, 'years.create', {
    kind: 'financial',
    label: '2025',
    from: date,
    to: december,
  });
  await b.fact('vat.period', period, date);
  const proposal = await b.s.propose('vat.carryDeferred', {
    date,
    evidenceId: b.evidenceId,
    openingEntryId: randomUUID(),
    counterAccount: '473',
    unitemized: [{ side: 'C', amount: '10.00' }],
  });
  expect(proposal.issues).toEqual([
    expect.objectContaining({ code: 'VAT_CARRY_PERIOD_START', severity: 'block' }),
  ]);
});

test('carry agent guidance names recorded evidence, supported question and worklist kinds, and operations', async () => {
  const b = await company();
  expect(vatCarryAgent.documentTypes.map((item) => item.id)).toEqual([
    'vat.opening.reconciliation',
    'invoice.issued',
    'invoice.received',
    'creditNote.issued',
    'creditNote.received',
  ]);
  for (const document of vatCarryAgent.documentTypes)
    for (const target of document.evidenceFor)
      expect(
        ['vat.status', 'vat.cash', 'vat.period'].includes(target) ||
          !!b.s.engine.operations.find(target),
      ).toBe(true);
  for (const question of vatCarryAgent.questions)
    expect(questionKindIds as readonly string[]).toContain(question.kind);
  expect(vatCarryAgent.detectors.map(({ kind }) => kind)).toEqual([
    'question.needed',
    'close.finding',
  ]);
  for (const detector of vatCarryAgent.detectors) {
    expect(workKinds).toContain(detector.kind);
    for (const step of detector.next) {
      const operation = b.s.engine.operations.get(step.operation);
      if (step.by === 'agent') expect(operation.agent).toBe(true);
    }
  }
  expect(vatCarryAgent.templates).toEqual([]);
});

test('the invoice retains its historical rate, tax point and VAT period', async () => {
  const b = await company();
  await b.fact('vat.period', 'quarterly', '2025-04-01');
  await b.fact('vat.period', 'monthly', openingDate);
  const sale = await b.doc({
    number: 'V-19',
    direction: 'sale',
    date: '2025-07-05',
    deliveryDate: '2025-06-30',
    rate: '19',
    tax: '19.00',
    gross: '119.00',
  });
  const opening = await b.opening([
    { account: '473', side: 'D', amount: '100.00' },
    { account: '121', side: 'C', amount: '100.00' },
  ]);
  const posted = await b.post(
    'vat.carryDeferred',
    b.carryInput(opening, [{ documentId: sale.id, partyId: sale.partyId, outstanding: '119.00' }]),
  );
  expect(posted.effect?.taxEntries[0]).toMatchObject({
    code: 'S-19',
    taxPoint: '2025-06-30',
    taxPeriod: '2025-Q2',
  });
  expect(
    (await b.cashEntry('receipt', 'V-19', '119.00', '2026-01-09')).effect?.taxEntries[1],
  ).toMatchObject({
    code: 'S-19',
    taxPoint: '2025-06-30',
    taxPeriod: '2026-01',
    amount: '19.00',
  });
});

test('the opening subject and document guards work in both directions', async () => {
  const b = await company();
  const sale = await b.doc({ number: 'V-1', direction: 'sale' });
  const duplicate = await b.doc({ number: 'V-2', direction: 'sale' });
  const opening = await b.opening(
    [
      { account: '473', side: 'D', amount: '100.00' },
      { account: '4111', side: 'D', amount: '121.00', newItem: 'regular' },
      { account: '121', side: 'C', amount: '221.00' },
    ],
    { newItems: [{ ref: 'regular', partyId: duplicate.partyId, documentId: duplicate.id }] },
  );
  const input = b.carryInput(opening, [
    { documentId: sale.id, partyId: sale.partyId, outstanding: '121.00' },
  ]);
  const blocked = await b.s.invoke<ProposalView>(b.s.owner, 'proposals.preview', {
    treatment: 'vat.carryDeferred',
    input: { ...input, invoices: [{ ...input.invoices[0], documentId: duplicate.id }] },
  });
  expect(blocked.issues).toContainEqual(
    expect.objectContaining({
      code: 'DOCUMENT_BOOKED',
      message: `Factura V-2 din 2025-12-15 este deja contabilizată prin nota nr. ${opening.entry!.number} din jurnalul DESCHIDERE, din data de ${openingDate}.`,
      details: { documentId: duplicate.id, entryId: opening.entry!.id },
    }),
  );
  const posted = await b.post('vat.carryDeferred', input);
  expect(posted.status).toBe('posted');
  for (const kind of ['D300', 'D394', 'D406'] as const) {
    expect((await b.s.refused(b.prepare(kind, '2025-12')))?.code).toBe('DECLARATION_BEFORE_BOOKS');
  }
  expect(
    (
      await b.s.refused(
        b.s.propose('vat.carryDeferred', { ...input, evidenceId: await b.ev('alta-balanta.pdf') }),
      )
    )?.code,
  ).toBe('SUBJECT_EXISTS');
  expect(
    (await b.s.refused(b.s.propose('invoices.recognize', { documentId: sale.id, account: '704' })))
      ?.code,
  ).toBe('DOCUMENT_IN_OPENING');
  expect(
    (
      await b.s.refused(
        b.s.invoke(b.s.owner, 'years.create', {
          kind: 'financial',
          label: '2025',
          from: '2025-01-01',
          to: december,
        }),
      )
    )?.code,
  ).toBe('YEAR_BEFORE_OPENING');
  const reversed = await b.post('ledger.reverse', {
    entryId: posted.entry!.id,
    date: openingDate,
    evidenceId: b.evidenceId,
    reason: 'Se corectează preluarea TVA.',
    method: 'red',
  });
  expect(reversed.effect?.taxEntries[0]).toMatchObject({
    taxPeriod: january,
    attributes: { carried: 'opening' },
  });
  expect(summary(await b.prepare('D394'))).toMatchObject({ operations: [] });
});

test.each([
  { date: openingDate, storno: false },
  { date: '2026-01-03', storno: false },
  { date: openingDate, storno: true },
])(
  'carry after an ordinary entry on $date is blocked (storno $storno)',
  async ({ date, storno }) => {
    const b = await company();
    const sale = await b.doc({ number: 'V-1', direction: 'sale' });
    const opening = await b.opening([
      { account: '473', side: 'D', amount: '100.00' },
      { account: '121', side: 'C', amount: '100.00' },
    ]);
    const input = b.carryInput(opening, [
      { documentId: sale.id, partyId: sale.partyId, outstanding: '121.00' },
    ]);
    const proposed = await b.s.approve(await b.s.propose('vat.carryDeferred', input));
    const ordinary = await b.s.book(
      'ledger.general',
      journal(
        await b.ev('nota.pdf'),
        [
          { account: '5311', side: 'D', amount: '10.00' },
          { account: '1012', side: 'C', amount: '10.00' },
        ],
        { date },
      ),
    );
    if (storno)
      await b.post('ledger.reverse', {
        entryId: ordinary.entry!.id,
        date,
        evidenceId: b.evidenceId,
        reason: 'Se stornează înregistrarea curentă.',
        method: 'red',
      });
    const checked = await b.s.invoke<ProposalView>(b.s.owner, 'proposals.get', {
      id: proposed.id,
      recheck: true,
    });
    expect(checked.check).toMatchObject({
      stale: true,
      changed: expect.arrayContaining([
        expect.objectContaining({ kind: 'generalOpening', id: openingDate }),
      ]),
    });
    expect(await b.s.refused(b.s.post(proposed))).toMatchObject({ code: 'STALE' });
    const revised = await b.s.revise('vat.carryDeferred', proposed, input);
    expect(revised.issues).toContainEqual(
      expect.objectContaining({
        code: 'VAT_CARRY_AFTER_POSTING',
        severity: 'block',
        message: `Preluarea TVA trebuia contabilizată înaintea primei înregistrări curente (nota nr. ${ordinary.entry!.number} din jurnalul DIVERSE, din data de ${date}). În această companie nu mai poate fi contabilizată: reconstituiți registrele de la deschidere într-o companie nouă și contabilizați preluarea TVA înaintea oricărei înregistrări curente.`,
      }),
    );
  },
);

test('a subsequent financial year already carries its native balances', async () => {
  const b = await company(2025);
  const { id } = await b.s.invoke<{ id: string }>(b.s.owner, 'years.create', {
    kind: 'financial',
    label: '2026',
    from: openingDate,
    to: '2026-12-31',
  });
  const proposal = await b.s.propose('vat.carryDeferred', {
    date: openingDate,
    counterAccount: '473',
    openingEntryId: id,
    evidenceId: await b.ev('balanta.pdf'),
    unitemized: [{ side: 'D', amount: '10.00' }],
  });
  expect(proposal.issues).toContainEqual(
    expect.objectContaining({ code: 'OPENING_EARLIER_YEAR', severity: 'block' }),
  );
});
