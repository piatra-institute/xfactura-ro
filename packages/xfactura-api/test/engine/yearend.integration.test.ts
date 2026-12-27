import { afterAll, describe, expect, test } from 'bun:test';
import type { ActionView } from '../../source/engine/kernel/actions';
import type { ProposalView } from '../../source/engine/kernel/views';
import * as yearEndAgent from 'xfactura-core/ro/yearend/agent';
import { questionKindIds } from 'xfactura-core/questions/kinds';
import { workKinds } from '../../source/engine/kernel/work';
import { invoiceXml } from './fixtures/invoice';
import { journal, scenario, type Scenario } from './scenario';

// The year-end in full (Y1): a services SRL's FY2026 close, every amount computed by hand.
//   Opening 1 January: 30,000.00 lei in 5121 against the capital, 1,000.00 EUR in 5124 at 5.0800
//   (5,080.00 lei) against 1012 too.
//   A sale of 10,000.00 + 2,100.00 VAT on 10.03.2026 to a customer that went insolvent: 296 days
//   overdue at 31.12.2026, 40% recoverable: impairment 60% × 12,100.00 = 7,260.00 (art. 26 alin.
//   (1) lit. c): unpaid over 270 days, not guaranteed, not affiliated).
//   A laptop of 6,000.00 lei, 36 months, in use from 15.06.2026: July–December 6 × 166.67/166.66
//   = 1,000.00.
//   A subscription of 1,200.00 lei for October 2026 – September 2027: 300.00 released in 2026,
//   900.00 left on 471 at the year's end.
//   1,000.00 lei taken to the cash desk; 850.00 counted at the year's end: 150.00 imputed to the
//   cashier (4282 = 5311).
//   5124 revalued at the year's 5.1000: 5,100.00, a gain of 20.00.
//   Untaken leave measured on the payroll: 1,000.00 + CAM 22.50 = 1,022.50 (641 = 4281); a lawsuit
//   estimated at 3,000.00 (6812 = 1511).

const open: Scenario[] = [];
afterAll(async () => {
  await Promise.all(open.map((s) => s.dispose()));
});

const bnr = `<?xml version="1.0" encoding="utf-8"?>
<DataSet xmlns="http://www.bnr.ro/xsd" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
<Header><Publisher>National Bank of Romania</Publisher><PublishingDate>2026-12-31</PublishingDate><MessageType>DR</MessageType></Header>
<Body><Subject>Reference rates</Subject><OrigCurrency>RON</OrigCurrency>
<Cube date="2025-12-31"><Rate currency="EUR">5.0800</Rate></Cube>
<Cube date="2026-12-31"><Rate currency="EUR">5.1000</Rate></Cube>
</Body></DataSet>`;

function iban(bank: string, account: string) {
  const bban = `${bank}${account}`;
  const digits = `${bban}RO00`.replace(/[A-Z]/g, (letter) => String(letter.charCodeAt(0) - 55));
  const check = 98n - (BigInt(digits) % 97n);
  return `RO${String(check).padStart(2, '0')}${bban}`;
}
function cnp(body: string) {
  const weights = [2, 7, 9, 1, 4, 6, 3, 5, 8, 2, 7, 9];
  const control =
    weights.reduce((sum, weight, index) => sum + weight * Number(body[index]), 0) % 11;
  return `${body}${control === 10 ? 1 : control}`;
}

const lines = (proposal: ProposalView) =>
  proposal.effect?.lines.map((line) => `${line.side} ${line.account} ${line.amount}`);
const codes = (proposal: ProposalView) => proposal.issues.map((issue) => issue.code);
const at = (date: string) => () => Date.parse(`${date}T10:00:00Z`);

type Review = {
  closed: boolean;
  items: { id: string; check: string; severity: string; message: string }[];
};

/** The FY2026 books of a services SRL, before its year-end entries. */
async function company() {
  const s = await scenario({ clock: at('2027-02-20') });
  open.push(s);
  const fact = async (axis: string, value: string, from = '2026-01-01') =>
    s.invoke(s.owner, 'profile.record', {
      axis,
      value,
      effectiveFrom: from,
      evidenceId: (await s.evidence(`${axis}.pdf`)).id,
    });
  await fact('vat.status', 'normal_vat');
  await fact('income_tax', 'micro');
  await fact('employer', 'yes');
  await fact('policy.assets.disposal_month', 'excluded');
  const file = async (filename: string, text: string, mediaType = 'application/xml') =>
    s.invoke<{ id: string }>(s.owner, 'evidence.record', {
      filename,
      mediaType,
      base64: Buffer.from(text).toString('base64'),
    });
  await s.invoke(s.owner, 'fx.importBnr', { evidenceId: (await file('bnr.xml', bnr)).id });
  await s.invoke(s.owner, 'treasury.createAccount', {
    kind: 'bank',
    name: 'Cont EUR',
    iban: iban('BBBB', '1B31007593840001'),
    currency: 'EUR',
    ledgerAccount: '5124',
    openedOn: '2026-01-01',
  });
  await s.book(
    'ledger.general',
    journal(
      (await s.evidence('balanta-deschidere.pdf')).id,
      [
        { account: '5121', side: 'D', amount: '30000.00' },
        {
          account: '5124',
          side: 'D',
          amount: '5080.00',
          currency: {
            code: 'EUR',
            amount: '1000.00',
            rate: '5.0800',
            rateId: 'BNR/EUR/2025-12-31',
          },
        },
        { account: '1012', side: 'C', amount: '35080.00' },
      ],
      { date: '2026-01-01', purpose: 'opening' },
    ),
  );
  const invoice = async (input: Parameters<typeof invoiceXml>[0], account: string) => {
    const document = await s.invoke<{ id: string; partyId: string; evidenceId: string }>(
      s.owner,
      'invoices.import',
      { evidenceId: (await file(`${input?.number}.xml`, invoiceXml(input))).id },
    );
    const booked = await s.book('invoices.recognize', { documentId: document.id, account });
    return { document, booked };
  };
  // The customer who became insolvent.
  const sale = await invoice(
    {
      direction: 'sale',
      number: 'V-17',
      date: '2026-03-10',
      net: '10000.00',
      tax: '2100.00',
      gross: '12100.00',
    },
    '704',
  );
  const customer = sale.booked.effect!.openItems[0]!;
  // The laptop, paid from the bank.
  const laptop = await s.invoke<{ id: string }>(s.owner, 'assets.register', {
    number: 'MF-1',
    name: 'Laptop',
    catalogCode: '2.2.9',
    account: '214',
    depreciationAccount: '2814',
    value: '6000.00',
    lifeMonths: 36,
    fiscalLifeMonths: 36,
    commissionedOn: '2026-06-15',
    evidenceId: (await s.evidence('pv-punere-in-functiune.pdf')).id,
  });
  await s.book(
    'ledger.general',
    journal(
      (await s.evidence('op-laptop.pdf')).id,
      [
        { account: '214', side: 'D', amount: '6000.00' },
        { account: '5121', side: 'C', amount: '6000.00' },
      ],
      { date: '2026-06-15' },
    ),
  );
  await s.book(
    'ledger.general',
    journal(
      (await s.evidence('cec-numerar.pdf')).id,
      [
        { account: '5311', side: 'D', amount: '1000.00' },
        { account: '5121', side: 'C', amount: '1000.00' },
      ],
      { date: '2026-06-20' },
    ),
  );
  // The subscription, deferred over twelve months from October.
  const subscription = await invoice(
    {
      number: 'AB-9',
      date: '2026-10-01',
      net: '1200.00',
      tax: '252.00',
      gross: '1452.00',
      counterparty: '11223344',
    },
    '628',
  );
  await s.book('deferrals.defer', {
    date: '2026-10-01',
    account: '628',
    amount: '1200.00',
    from: '2026-10',
    months: 12,
    partyId: subscription.document.partyId,
    documentId: subscription.document.id,
    evidenceId: subscription.document.evidenceId,
  });
  // The employee, whose untaken leave is asked at the year's end.
  const employee = await s.invoke<{ id: string; partyId: string }>(
    s.owner,
    'payroll.employees.record',
    { lastName: 'Ionescu', firstName: 'Dan', cnp: cnp('190010112345'), healthFund: 'RO-GL' },
  );
  const terms = {
    employeeId: employee.id,
    number: 'CIM-1',
    startDate: '2026-01-01',
    dailyHours: 8,
    mainJob: true,
    occupation: '251201',
    baseSalary: '6000',
  };
  const { contractId } = await s.invoke<{ contractId: string }>(
    s.owner,
    'payroll.contracts.record',
    { ...terms, effectiveFrom: '2026-01-01' },
  );
  const contract = { ...terms, contractId };
  return { s, fact, file, customer, laptop, employee, contract };
}

/** Asks a question and answers it as the owner; returns the question's id. */
async function answered(
  s: Scenario,
  kind: string,
  subject: { kind: string; id: string },
  params: Record<string, unknown>,
  value: unknown,
) {
  const question = await s.invoke<{ id: string }>(s.owner, 'questions.ask', {
    kind,
    subject,
    params,
  });
  await s.invoke(s.owner, 'questions.answer', { questionId: question.id, value });
  return question.id;
}

/** The inventory's list of 31.12.2026, recorded from a PDF with a text layer. */
async function inventoryList(
  s: Scenario,
  file: Awaited<ReturnType<typeof company>>['file'],
  body: Record<string, unknown>,
) {
  const evidence = await file(
    'liste-inventariere-2026.txt',
    'Lista de inventariere 31.12.2026',
    'text/plain',
  );
  return s.invoke<{ id: string; checks: { code: string; status: string }[] }>(
    s.owner,
    'documents.record',
    {
      evidenceId: evidence.id,
      kind: 'inventory.list',
      body: {
        title: 'Lista de inventariere la 31.12.2026',
        company: { name: 'Pilot SRL', taxId: '12345678' },
        date: '2026-12-31',
        commission: { decision: '45', decisionDate: '2026-12-01', members: ['Pop Ion', 'Rus Ana'] },
        ...body,
      },
    },
  );
}

const review = (s: Scenario) =>
  s.invoke<Review>(s.owner, 'yearend.review', { financialYearId: s.year.id });

test('a receivable older than 2024, impaired and then collected: its reversal is confirmed', async () => {
  const s = await scenario({ clock: at('2027-02-20') });
  open.push(s);
  const evidence = async () => (await s.evidence('nota.pdf')).id;
  for (const [axis, value] of [
    ['income_tax', 'profit'],
    ['policy.impairment.receivables', 'overdue_180'],
  ] as const)
    await s.invoke(s.owner, 'profile.record', {
      axis,
      value,
      effectiveFrom: '2026-01-01',
      evidenceId: await evidence(),
    });
  const client = await s.invoke<{ id: string }>(s.owner, 'parties.create', {
    kind: 'ro_legal_entity',
    country: 'RO',
    name: 'Client SRL',
  });
  await s.book(
    'ledger.general',
    journal(
      await evidence(),
      [
        { account: '4111', side: 'D', amount: '1000.00', newItem: 'c' },
        { account: '1012', side: 'C', amount: '1000.00' },
      ],
      {
        date: '2026-01-01',
        purpose: 'opening',
        newItems: [{ ref: 'c', partyId: client.id, dueDate: '2023-11-30' }],
      },
    ),
  );
  const answer = await answered(
    s,
    'receivable.collectibility',
    { kind: 'party', id: client.id },
    { yearEnd: '2026-12-31' },
    {
      status: 'insolvency',
      recoverable: '0',
      guaranteed: false,
      affiliated: false,
      evidenceIds: [await evidence()],
    },
  );
  const impair = async (round: number, answers: string[]) => {
    const proposal = await s.invoke<ProposalView>(s.owner, 'proposals.propose', {
      treatment: 'impairment.receivables',
      input: { yearEnd: '2026-12-31', evidenceId: await evidence(), round },
      basis: { answers },
    });
    await s.post(await s.approve(proposal, s.reviewer, codes(proposal)));
    return [lines(proposal), codes(proposal)];
  };
  expect(await impair(1, [answer])).toEqual([
    ['C 491 1000.00', 'D 6814 1000.00'],
    ['RECEIVABLE_BEFORE_2024'],
  ]);
  const [item] = (
    await s.invoke<{ items: { id: string }[] }>(s.owner, 'openItems.list', { partyId: client.id })
  ).items;
  await s.book(
    'ledger.general',
    journal(
      await evidence(),
      [
        { account: '5121', side: 'D', amount: '1000.00' },
        { account: '4111', side: 'C', amount: '1000.00', openItem: item!.id },
      ],
      { date: '2026-12-30' },
    ),
  );
  expect(await impair(2, [])).toEqual([
    ['D 491 1000.00', 'C 7814 1000.00'],
    ['RECEIVABLE_REVERSAL'],
  ]);
  // Nothing was deducted by the application, so the bridge takes the whole reversal out.
  const { items } = await s.invoke<{ items: { rule: string; amount: string }[] }>(
    s.owner,
    'yearend.profitDeterminations',
    { year: 2026 },
  );
  expect(items.map((row) => `${row.rule} ${row.amount}`)).toEqual(['nontaxable 1000.00']);
});

test('an impairment of a receivable deducted at 30% is reversed with its 70% not taxable', async () => {
  // Codul fiscal art. 26 alin. (1) lit. c) deducts 30% of 12,100.00 = 3,630.00; reversing it taxes
  // only that (art. 23 lit. d)): 8,470.00 is not taxable, in the same proportion for a part of it.
  const s = await scenario({ clock: at('2027-02-20') });
  open.push(s);
  for (const [axis, value] of [
    ['vat.status', 'normal_vat'],
    ['income_tax', 'profit'],
    ['policy.impairment.receivables', 'overdue_180'],
  ] as const)
    await s.invoke(s.owner, 'profile.record', {
      axis,
      value,
      effectiveFrom: '2026-01-01',
      evidenceId: (await s.evidence(`${axis}.pdf`)).id,
    });
  const xml = await s.invoke<{ id: string }>(s.owner, 'evidence.record', {
    filename: 'V-1.xml',
    mediaType: 'application/xml',
    base64: Buffer.from(
      invoiceXml({
        direction: 'sale',
        number: 'V-1',
        date: '2026-01-10',
        net: '10000.00',
        tax: '2100.00',
        gross: '12100.00',
      }),
    ).toString('base64'),
  });
  const document = await s.invoke<{ id: string; partyId: string }>(s.owner, 'invoices.import', {
    evidenceId: xml.id,
  });
  await s.book('invoices.recognize', { documentId: document.id, account: '704' });
  const question = await s.invoke<{ id: string }>(s.owner, 'questions.ask', {
    kind: 'receivable.collectibility',
    subject: { kind: 'party', id: document.partyId },
    params: { yearEnd: '2026-12-31' },
  });
  let round = 0;
  const impair = async (recoverable: string) => {
    round += 1;
    await s.invoke(s.owner, 'questions.answer', {
      questionId: question.id,
      value: {
        status: recoverable === '100' ? 'collectible' : 'insolvency',
        recoverable,
        guaranteed: false,
        affiliated: false,
        evidenceIds: [(await s.evidence(`creanta-${round}.pdf`)).id],
      },
    });
    const proposal = await s.invoke<ProposalView>(s.owner, 'proposals.propose', {
      treatment: 'impairment.receivables',
      input: {
        yearEnd: '2026-12-31',
        evidenceId: (await s.evidence(`nota-${round}.pdf`)).id,
        round,
      },
      basis: { answers: [question.id] },
    });
    await s.post(await s.approve(proposal, s.reviewer, codes(proposal)));
    return lines(proposal);
  };
  const determined = async () =>
    (
      await s.invoke<{ items: { account: string; rule: string; amount: string }[] }>(
        s.owner,
        'yearend.profitDeterminations',
        { year: 2026 },
      )
    ).items.map((item) => `${item.account} ${item.rule} ${item.amount}`);
  expect(await impair('0')).toEqual(['C 491 12100.00', 'D 6814 12100.00']);
  expect(await determined()).toEqual(['6814 receivables 12100.00']);
  // Half recovered, then all of it.
  expect(await impair('50')).toEqual(['D 491 6050.00', 'C 7814 6050.00']);
  await impair('100');
  const first = ['6814 receivables 12100.00', '7814 nontaxable 4235.00', '7814 nontaxable 4235.00'];
  expect(await determined()).toEqual(first);
  // Impaired and reversed once more: the first cycle's deduction is not counted again.
  await impair('0');
  await impair('100');
  expect(await determined()).toEqual([
    ...first,
    '6814 receivables 12100.00',
    '7814 nontaxable 8470.00',
  ]);
}, 120000);

test('an asset disposed of takes its impairment with it, to revenue that is not taxable', async () => {
  // OMFP 1802 pct. 95 alin. (3). 6,000.00 over 36 months from January: 166.67 a month from
  // February; worth 4,000.00 on 30 April, 5,500.00 − 4,000.00 = 1,500.00 is impaired.
  const s = await scenario({ clock: at('2027-02-20') });
  open.push(s);
  for (const [axis, value] of [
    ['income_tax', 'profit'],
    ['policy.assets.disposal_month', 'excluded'],
  ] as const)
    await s.invoke(s.owner, 'profile.record', {
      axis,
      value,
      effectiveFrom: '2026-01-01',
      evidenceId: (await s.evidence(`${axis}.pdf`)).id,
    });
  const asset = await s.invoke<{ id: string }>(s.owner, 'assets.register', {
    number: 'MF-1',
    name: 'Laptop',
    catalogCode: '2.2.9',
    account: '214',
    depreciationAccount: '2814',
    value: '6000.00',
    lifeMonths: 36,
    fiscalLifeMonths: 36,
    commissionedOn: '2026-01-10',
    evidenceId: (await s.evidence('pif.pdf')).id,
  });
  for (const month of ['02', '03', '04', '05'])
    await s.book('assets.depreciate', { month: `2026-${month}` });
  const impair = async (date: string, value: string) => {
    const evidenceId = (await s.evidence(`evaluare-${date}.pdf`)).id;
    return s.book('impairment.assets', {
      date,
      evidenceId,
      assets: [{ assetId: asset.id, value, evidenceId }],
    });
  };
  expect(lines(await impair('2026-04-30', '4000.00'))).toEqual([
    'C 2914 1500.00',
    'D 6813 1500.00',
  ]);
  const disposal = (await s.evidence('pv-casare.pdf')).id;
  await s.invoke(s.owner, 'assets.dispose', {
    assetId: asset.id,
    date: '2026-06-20',
    evidenceId: disposal,
  });
  const derecognized = await s.book('assets.derecognize', { assetId: asset.id });
  expect(lines(derecognized)).toEqual([
    'D 2814 666.67',
    'D 6583 5333.33',
    'C 214 6000.00',
    'D 2914 1500.00',
    'C 7813 1500.00',
  ]);
  const determinations = await s.invoke<{ items: unknown[] }>(
    s.owner,
    'yearend.profitDeterminations',
    { year: 2026 },
  );
  expect(determinations.items).toEqual([
    {
      account: '7813',
      rule: 'nontaxable',
      amount: '1500.00',
      clause: 'art.23(d)',
      evidenceId: disposal,
      entryId: expect.any(String),
    },
  ]);
  const left = async () =>
    (await review(s)).items.map((item) => item.id).filter((id) => id.includes('impairment'));
  expect(await left()).toEqual([]);
  // An impairment left on 29x after the asset is off the books is asked for at the year's end, and
  // a zero value books it.
  await impair('2026-05-31', '4000.00');
  expect(await left()).toEqual(['inventory.differences|impairment.disposed']);
  expect(lines(await impair('2026-12-31', '0.00'))).toEqual(['D 2914 1333.33', 'C 7813 1333.33']);
  expect(await left()).toEqual([]);
}, 120000);

test('year-end inventory values and impairment use the takeover depreciation anchor', async () => {
  const s = await scenario({ clock: at('2027-02-20') });
  open.push(s);
  await s.book(
    'ledger.general',
    journal(
      (await s.evidence('balanta-deschidere.pdf')).id,
      [
        { account: '214', side: 'D', amount: '3600.00' },
        { account: '2814', side: 'C', amount: '800.00' },
        { account: '1012', side: 'C', amount: '2800.00' },
      ],
      { date: '2026-01-01', purpose: 'opening' },
    ),
  );
  const { id: assetId } = await s.invoke<{ id: string }>(s.owner, 'assets.register', {
    number: 'MF-PRELUAT',
    name: 'Echipament',
    catalogCode: '2.2.9',
    account: '214',
    depreciationAccount: '2814',
    value: '3600.00',
    lifeMonths: 36,
    fiscalLifeMonths: 36,
    commissionedOn: '2024-12-15',
    evidenceId: (await s.evidence('pv-punere-in-functiune.pdf')).id,
  });
  const takeover = await s.propose('assets.takeover', {
    date: '2026-01-01',
    evidenceId: (await s.evidence('registru-mijloace-fixe.pdf')).id,
    assets: [{ assetId, depreciated: '800.00', remainingMonths: 24 }],
  });
  await s.post(await s.approve(takeover, s.reviewer, ['ASSET_TAKEOVER_FISCAL']));
  for (let month = 1; month <= 12; month++)
    await s.book('assets.depreciate', { month: `2026-${String(month).padStart(2, '0')}` });
  await inventoryList(
    s,
    async (filename, content, mediaType) =>
      s.invoke<{ id: string }>(s.owner, 'evidence.record', {
        filename,
        mediaType,
        base64: Buffer.from(content).toString('base64'),
      }),
    {
      assets: [{ number: 'MF-PRELUAT', name: 'Echipament', found: true, value: '1300.00' }],
    },
  );
  const compared = await s.invoke<{ differences: unknown[] }>(s.owner, 'inventory.compare', {
    date: '2026-12-31',
  });
  const difference = expect.objectContaining({
    kind: 'asset.impaired',
    number: 'MF-PRELUAT',
    net: '1400.00',
    value: '1300.00',
  });
  expect(compared.differences).toEqual([difference]);
  expect((await review(s)).items).toContainEqual(
    expect.objectContaining({
      check: 'inventory.differences',
      severity: 'block',
      details: expect.objectContaining({ differences: [difference] }),
    }),
  );
  const impairment = await s.propose('impairment.assets', {
    date: '2026-12-31',
    evidenceId: (await s.evidence('decizie-administrator.pdf')).id,
    assets: [
      { assetId, value: '1300.00', evidenceId: (await s.evidence('test-depreciere.pdf')).id },
    ],
  });
  expect(lines(impairment)).toEqual(['C 2914 100.00', 'D 6813 100.00']);
});

describe('the FY2026 close of a services SRL', () => {
  test('inventory, impairment, provisions, cut-off, the closing journal, the year lock and the 2027 opening', async () => {
    const { s, fact, file, customer, employee, laptop, contract } = await company();
    // Before anything: the review lists what the year's end waits on.
    const before = await review(s);
    expect(before.closed).toBe(false);
    expect(new Set(before.items.map((item) => item.check))).toEqual(
      new Set([
        'inventory.lists',
        'impairment.receivables',
        'provisions',
        'cutoff',
        // The payrolls, quarterly taxes and depreciation of the months behind.
        'work.missing',
        'result',
      ]),
    );
    const work = await s.work(s.owner, { kinds: ['yearend.review'] });
    expect(work.length).toBeGreaterThan(0);

    // The months' payrolls, the VAT of the two invoices and the first quarter's micro tax.
    const anaf = await s.invoke<{ id: string }>(s.owner, 'parties.create', {
      kind: 'ro_public_institution',
      country: 'RO',
      name: 'ANAF',
    });
    for (let number = 1; number <= 12; number++) {
      const month = `2026-${String(number).padStart(2, '0')}`;
      const run = await s.invoke<{ id: string }>(s.owner, 'payroll.runs.prepare', {
        month,
        entries: [],
      });
      await s.book('payroll.recognize', { runId: run.id, month, round: 1, authorityId: anaf.id });
    }
    for (const [period, date] of [
      ['2026-03', '2026-03-31'],
      ['2026-10', '2026-10-31'],
    ])
      await s.book('vat.settle', {
        period,
        date,
        authorityId: anaf.id,
        evidenceId: (await s.evidence('decont.pdf')).id,
      });
    const micro = await s.propose('tax.micro', {
      quarter: '2026-Q1',
      date: '2026-03-31',
      authorityId: anaf.id,
    });
    await s.post(
      await s.approve(
        micro,
        s.reviewer,
        micro.issues.filter((issue) => issue.severity === 'ack').map((issue) => issue.code),
      ),
    );

    // The year's depreciation and releases, month by month.
    for (const month of ['2026-07', '2026-08', '2026-09', '2026-10', '2026-11', '2026-12'])
      await s.book('assets.depreciate', { month });
    for (const month of ['2026-10', '2026-11', '2026-12'])
      await s.book('deferrals.release', { month });

    // The inventory: the cash desk is 150.00 short; the customer did not reply.
    const list = await inventoryList(s, file, {
      assets: [{ number: 'MF-1', name: 'Laptop', found: true }],
      cash: [{ account: '5311', currency: 'RON', counted: '850.00' }],
      bank: [
        { account: '5121', currency: 'RON', balance: '23000.00' },
        { account: '5124', currency: 'EUR', balance: '1000.00' },
      ],
      partners: [
        {
          name: 'Companie 87654321',
          taxId: '87654321',
          account: '4111',
          currency: 'RON',
          status: 'no_reply',
        },
      ],
    });
    expect(list.checks.find((check) => check.code === 'TOTALS')?.status).toBe('passed');
    const compared = await s.invoke<{
      differences: { kind: string; book?: string; found?: string }[];
      gaps: unknown[];
    }>(s.owner, 'inventory.compare', { date: '2026-12-31' });
    expect(compared.gaps).toEqual([]);
    expect(compared.differences).toEqual([
      expect.objectContaining({ kind: 'cash', book: '1000.00', found: '850.00' }),
      expect.objectContaining({ kind: 'partner', status: 'no_reply', book: '12100.00' }),
    ]);
    const decision = (await s.evidence('decizie-administrator.pdf')).id;
    const differences = await s.propose('inventory.differences', {
      date: '2026-12-31',
      documentIds: [list.id],
      evidenceId: decision,
      imputations: [
        { kind: 'cash', ref: '5311', partyId: employee.partyId, employee: true, amount: '150.00' },
      ],
    });
    expect(lines(differences)).toEqual(['D 4282 150.00', 'C 5311 150.00']);
    expect(codes(differences)).toContain('INVENTORY_DECISION');
    await s.post(
      await s.approve(
        differences,
        s.reviewer,
        differences.issues.filter((issue) => issue.severity === 'ack').map((issue) => issue.code),
      ),
    );

    // The doubtful customer: the policy tests receivables overdue over 180 days, and the answer
    // says it is insolvent with 40% recoverable.
    const blockedImpairment = await s.propose('impairment.receivables', {
      yearEnd: '2026-12-31',
      evidenceId: decision,
    });
    expect(codes(blockedImpairment)).toEqual(['POLICY_MISSING']);
    await s.invoke(s.owner, 'proposals.withdraw', {
      proposalId: blockedImpairment.id,
      reason: 'Politica contabilă lipsea',
    });
    await fact('policy.impairment.receivables', 'overdue_180');
    const asked = await s.propose('impairment.receivables', {
      yearEnd: '2026-12-31',
      evidenceId: decision,
    });
    expect(codes(asked)).toEqual(['RECEIVABLE_COLLECTIBILITY']);
    const collectibility = await answered(
      s,
      'receivable.collectibility',
      { kind: 'party', id: customer.partyId },
      { yearEnd: '2026-12-31' },
      {
        status: 'insolvency',
        recoverable: '40',
        guaranteed: false,
        affiliated: false,
        evidenceIds: [(await s.evidence('notificare-insolventa.pdf')).id],
      },
    );
    const impairment = await s.invoke<ProposalView>(s.owner, 'impairment.receivables.revise', {
      proposalId: asked.id,
      version: asked.version,
      input: { yearEnd: '2026-12-31', evidenceId: decision },
      basis: { answers: [collectibility] },
    });
    expect(codes(impairment)).toEqual([]);
    expect(lines(impairment)).toEqual(['C 491 7260.00', 'D 6814 7260.00']);
    await s.post(await s.approve(impairment));

    // Provisions: the untaken leave measured on the payroll is a debt to the staff; a lawsuit.
    const leave = await answered(
      s,
      'leave.untaken',
      { kind: 'company', id: 'company' },
      { year: 2026 },
      {
        days: 5,
        amount: '1000.00',
        contributions: '22.50',
        measured: true,
        evidenceId: (await s.evidence('calcul-concedii.pdf')).id,
      },
    );
    const debt = await s.invoke<ProposalView>(s.owner, 'proposals.propose', {
      treatment: 'provisions.record',
      input: {
        date: '2026-12-31',
        kind: 'leave',
        reference: 'concedii-2026',
        amount: '1022.50',
        evidenceId: decision,
      },
      basis: { answers: [leave] },
    });
    expect(lines(debt)).toEqual(['D 641 1022.50', 'C 4281 1022.50']);
    await s.post(await s.approve(debt));
    const lawsuit = (await s.evidence('opinie-avocat.pdf')).id;
    const reviewAnswer = await answered(
      s,
      'provisions.review',
      { kind: 'company', id: 'company' },
      { year: 2026 },
      {
        obligations: [
          { kind: 'litigation', reference: 'dosar-123', amount: '3000.00', evidenceId: lawsuit },
        ],
      },
    );
    const provision = await s.invoke<ProposalView>(s.owner, 'proposals.propose', {
      treatment: 'provisions.record',
      input: {
        date: '2026-12-31',
        kind: 'litigation',
        reference: 'dosar-123',
        amount: '3000.00',
        evidenceId: lawsuit,
      },
      basis: { answers: [reviewAnswer] },
    });
    expect(lines(provision)).toEqual(['D 6812 3000.00', 'C 1511 3000.00']);
    await s.post(await s.approve(provision));

    // The cut-off: 5124 at the closing rate; the review now waits on the result alone.
    const fx = await s.book('fx.revalue', { date: '2026-12-31' });
    expect(lines(fx)).toEqual(['D 5124 20.00', 'C 7651 20.00']);
    expect(
      (await review(s)).items.filter((item) => item.severity === 'block').map((item) => item.id),
    ).toEqual(['result|close']);
    const closing = await s.book('year.closeResult', {
      yearEnd: '2026-12-31',
      evidenceId: (await s.evidence('nota-inchidere.pdf')).id,
    });
    expect(lines(closing)?.filter((line) => line.includes(' 121 '))).toEqual([
      'C 121 10020.00',
      'D 121 86302.50',
    ]);
    // 10,000.00 + 20.00 revenue, against 300.00 + 1,000.00 + 1,022.50 + 3,000.00 + 7,260.00, twelve
    // payrolls of 6,000.00 with 135.00 CAM, and 100.00 micro tax.
    const remaining = await review(s);
    expect(remaining.items.filter((item) => item.severity === 'block')).toEqual([]);
    expect(remaining.items.map((item) => item.check)).toEqual(['inventory.partners']);

    // What the profit tax would read of the year (art. 26): the impairment's base for 30%.
    const determinations = await s.invoke<{
      items: { account: string; rule: string; amount: string; clause: string }[];
    }>(s.owner, 'yearend.profitDeterminations', { year: 2026 });
    expect(determinations.items).toEqual([
      expect.objectContaining({
        account: '6814',
        rule: 'receivables',
        amount: '7260.00',
        clause: 'art.26(1)(c)',
      }),
    ]);

    // Every month closes; December shows no year-end warning any more, then the year closes.
    for (let number = 1; number <= 12; number++) {
      const month = `2026-${String(number).padStart(2, '0')}`;
      await s.confirm(month, 'STATEMENT_MISSING', 'Contul în euro nu a avut mișcări.');
      const closed = await s.closeApproved(month);
      expect(closed.status).toBe('executed');
    }
    const request = await s.invoke<ActionView>(s.owner, 'years.close.request', {
      financialYearId: s.year.id,
    });
    const preview = request.preview as {
      findings: { code: string; severity: string }[];
      snapshot: { hash: string; accounts: number; items: number; assets: number };
    };
    expect(preview.findings.filter((item) => item.severity === 'block')).toEqual([]);
    expect(preview.snapshot.assets).toBe(1);
    await s.invoke(s.reviewer, 'actions.approve', {
      id: request.id,
      previewHash: request.previewHash,
    });
    const executed = await s.invoke<ActionView>(s.reviewer, 'actions.execute', { id: request.id });
    expect(executed.result).toMatchObject({
      yearEnd: '2026-12-31',
      snapshotHash: preview.snapshot.hash,
    });
    expect((await review(s)).closed).toBe(true);

    // The lock: a month of the closed year does not reopen, and nothing posts into it.
    const reopen = await s.invoke<ActionView>(s.owner, 'periods.reopen.request', {
      month: '2026-12',
      reason: 'Corectăm o înregistrare de sfârșit de an',
    });
    expect(
      (reopen.preview as { findings: { code: string }[] }).findings.map((item) => item.code),
    ).toContain('YEAR_CLOSED');

    // The 2027 opening is the closing, per account, open item and asset.
    const next = await s.invoke<{ id: string }>(s.owner, 'years.create', {
      kind: 'financial',
      label: '2027',
      from: '2027-01-01',
      to: '2027-12-31',
    });
    await s.book('deferrals.release', { month: '2027-01' });
    const opening = await s.invoke<{ matches: boolean; differences: unknown[]; closed: boolean }>(
      s.owner,
      'years.opening',
      { financialYearId: next.id },
    );
    expect(opening).toMatchObject({ closed: true, matches: true, differences: [] });
    // The closed year's result is not taken back from an open one: the year is reopened, or, once
    // its statements are filed, the error is corrected on 1174.
    const undone = await s.invoke<ProposalView>(s.owner, 'proposals.preview', {
      treatment: 'ledger.reverse',
      input: {
        entryId: closing.entry!.id,
        date: '2027-02-01',
        method: 'red',
        reason: 'Închidere de refăcut',
        evidenceId: decision,
      },
    });
    expect(undone.issues).toMatchObject([
      {
        code: 'YEAR_CLOSED',
        severity: 'block',
        message:
          'Exercițiul 2026 este închis. Dacă situațiile financiare nu au fost depuse, redeschideți exercițiul și lunile închise, apoi stornați la 31.12.2026. Dacă au fost depuse, înregistrarea nu se mai stornează: eroarea se corectează în exercițiul curent, pe seama rezultatului reportat (contul 1174).',
      },
    ]);
    // Nor is its expense taken back in 2027 without a person's word: a past year's error is
    // corrected on 1174 (OMFP nr. 1.802/2014 pct. 67).
    const prior = await s.invoke<ProposalView>(s.owner, 'proposals.preview', {
      treatment: 'ledger.reverse',
      input: {
        entryId: fx.entry!.id,
        date: '2027-02-01',
        method: 'red',
        reason: 'Reevaluare de refăcut',
        evidenceId: decision,
      },
    });
    expect(prior.issues).toMatchObject([
      {
        code: 'REVERSAL_PRIOR_YEAR',
        severity: 'ack',
        message:
          'Înregistrarea are cheltuieli sau venituri ale exercițiului 2026, iar stornarea la 01.02.2027 ar schimba rezultatul altui exercițiu. O eroare a unui exercițiu precedent se corectează pe seama rezultatului reportat (contul 1174). Confirmați stornarea la această dată numai dacă eroarea este nesemnificativă, iar politicile contabile aprobate permit corectarea ei pe seama contului de profit și pierdere.',
      },
    ]);
    // An opening entry (DESCHIDERE) would count the 2026 balances twice: the books opened with
    // 2026, so it is refused.
    const duplicate = await s.propose(
      'ledger.general',
      journal(
        (await s.evidence('deschidere-dubla.pdf')).id,
        [
          { account: '5121', side: 'D', amount: '23000.00' },
          { account: '1012', side: 'C', amount: '23000.00' },
        ],
        { date: '2027-01-01', purpose: 'opening' },
      ),
    );
    expect(codes(duplicate)).toEqual(['OPENING_EARLIER_YEAR']);
    await s.invoke(s.owner, 'proposals.withdraw', {
      proposalId: duplicate.id,
      reason: 'Registrele țin exercițiul 2026.',
    });

    // The locked year's register stays as its close recorded it: the laptop does not leave use
    // in 2026 any more, nor does an asset enter it. A card of 2027 and a new fiscal basis for the
    // laptop (the basis of the computations after it) leave the opening as it was.
    const record = (await s.evidence('pv-2027.pdf')).id;
    const card = (commissionedOn: string) => ({
      number: 'MF-2',
      name: 'Monitor',
      catalogCode: '2.2.9',
      account: '214',
      depreciationAccount: '2814',
      value: '1500.00',
      lifeMonths: 36,
      fiscalLifeMonths: 36,
      commissionedOn,
      evidenceId: record,
    });
    expect(
      (
        await s.refused(
          s.invoke(s.owner, 'assets.dispose', {
            assetId: laptop.id,
            date: '2026-12-20',
            evidenceId: record,
          }),
        )
      )?.code,
    ).toBe('YEAR_CLOSED');
    expect((await s.refused(s.invoke(s.owner, 'assets.register', card('2025-06-01'))))?.code).toBe(
      'YEAR_CLOSED',
    );
    await s.invoke(s.owner, 'assets.register', card('2027-01-10'));
    await s.invoke(s.owner, 'assets.recordFiscal', {
      assetId: laptop.id,
      method: 'linear',
      value: '6000.00',
      m1: false,
      evidenceId: record,
    });
    expect(await s.invoke(s.owner, 'years.opening', { financialYearId: next.id })).toMatchObject({
      closed: true,
      matches: true,
      differences: [],
      openings: [],
    });
    // The contract ended with 2026: January 2027 has no payroll to run.
    await s.invoke(s.owner, 'payroll.contracts.record', {
      ...contract,
      effectiveFrom: '2026-12-31',
      endDate: '2026-12-31',
    });
    await s.book('assets.depreciate', { month: '2027-01' });
    await s.confirm('2027-01', 'STATEMENT_MISSING', 'Contul în euro nu a avut mișcări.');
    const january = await s.closeApproved('2027-01');
    expect(january.status).toBe('executed');

    // FY2026's statements wait on ANAF's package (FORMAT_GAP); FY2025's path is unchanged
    // (s1005.integration.test.ts).
    const prepared = await s.refused(
      s.invoke(s.owner, 'declarations.prepare', {
        kind: 'S1005',
        period: '2026',
        options: {
          entity: {
            tradeRegister: 'J17/123/2010',
            ownership: 35,
            caen: '6210',
            caenActual: '6210',
            caenVersion: 2025,
            largeTaxpayer: false,
            branch: false,
            economicInterestGroup: false,
            netAssetsBelowHalfCapital: false,
            phone: '0236000000',
          },
          administrator: 'Popescu Ana',
          preparer: { name: 'Ionescu Maria', quality: 22, membership: '12345', cif: '14399840' },
          approved: true,
          rows: {},
        },
      }),
    );
    expect(prepared?.code).toBe('FORMAT_GAP');

    // Reopening the year, with its reason, unlocks its months again.
    const reopenYear = await s.invoke<ActionView>(s.owner, 'years.reopen.request', {
      financialYearId: s.year.id,
      reason: 'Hotărârea AGA cere o corectură înainte de aprobare',
    });
    await s.invoke(s.reviewer, 'actions.approve', {
      id: reopenYear.id,
      previewHash: reopenYear.previewHash,
    });
    await s.invoke(s.reviewer, 'actions.execute', { id: reopenYear.id });
    const again = await s.invoke<ActionView>(s.owner, 'periods.reopen.request', {
      month: '2026-12',
      reason: 'Corectăm o înregistrare de sfârșit de an',
    });
    expect(
      (again.preview as { findings: { code: string }[] }).findings.map((item) => item.code),
    ).not.toContain('YEAR_CLOSED');
  }, 120_000);
});

describe('the books’ years, their opening and the locked year', () => {
  const year = (label: string, from: string, to: string) => ({
    kind: 'financial',
    label,
    from,
    to,
  });
  /** A PFA's 2026 closed and locked (the shortest year-end the review allows), and its 2027. */
  async function closedYear(lastYearResult = '0.00') {
    const s = await scenario({ clock: at('2027-02-20') });
    open.push(s);
    await s.invoke(s.owner, 'profile.record', {
      axis: 'entity.form',
      value: 'pfa',
      effectiveFrom: '2026-01-01',
      evidenceId: (await s.evidence('entity.form.pdf')).id,
    });
    await s.book(
      'ledger.general',
      journal(
        (await s.evidence('deschidere.pdf')).id,
        [
          { account: '5121', side: 'D', amount: '8000.00' },
          ...(lastYearResult === '0.00'
            ? [{ account: '1012', side: 'C' as const, amount: '8000.00' }]
            : [
                { account: '1012', side: 'C' as const, amount: '7000.00' },
                { account: '121', side: 'C' as const, amount: lastYearResult },
              ]),
        ],
        { date: '2026-01-01', purpose: 'opening' },
      ),
    );
    const list = await s.invoke<{ id: string }>(s.owner, 'evidence.record', {
      filename: 'inventar.txt',
      mediaType: 'text/plain',
      base64: Buffer.from('Inventar 31.12.2026').toString('base64'),
    });
    await s.invoke(s.owner, 'documents.record', {
      evidenceId: list.id,
      kind: 'inventory.list',
      body: {
        title: 'Registrul-inventar 2026',
        company: { name: 'Pilot PFA', taxId: '12345678' },
        date: '2026-12-31',
        commission: { decision: '1', decisionDate: '2026-12-15', members: ['Popescu Ana'] },
        bank: [{ account: '5121', currency: 'RON', balance: '8000.00' }],
      },
    });
    for (let month = 1; month <= 12; month++)
      await s.closeApproved(`2026-${String(month).padStart(2, '0')}`);
    const request = await s.invoke<ActionView>(s.owner, 'years.close.request', {
      financialYearId: s.year.id,
    });
    await s.invoke(s.reviewer, 'actions.approve', {
      id: request.id,
      previewHash: request.previewHash,
    });
    await s.invoke(s.reviewer, 'actions.execute', { id: request.id });
    const next = await s.invoke<{ id: string }>(
      s.owner,
      'years.create',
      year('2027', '2027-01-01', '2027-12-31'),
    );
    return { s, next };
  }

  // 2025's 1,000 taken over on 121 and never transferred, with 2026 locked: the transfer goes on 1
  // January 2027 (a double-entry company's case; these books refuse it as single-entry ones). Once
  // 2026 is reopened it goes on 1 January 2026.
  test('a result left on 121 through a locked year is carried on the first open year’s first day', async () => {
    const { s } = await closedYear('1000.00');
    const input = {
      yearEnd: '2025-12-31',
      evidenceId: (await s.evidence('nota-preluare.pdf')).id,
    };
    const late = await s.propose('year.transferResult', input);
    expect(late.effect?.date).toBe('2027-01-01');
    expect(codes(late)).toContain('RESULT_LATE');
    const reopening = await s.invoke<ActionView>(s.owner, 'years.reopen.request', {
      financialYearId: s.year.id,
      reason: 'Rezultatul anului 2025 nu a fost preluat',
    });
    await s.invoke(s.reviewer, 'actions.approve', {
      id: reopening.id,
      previewHash: reopening.previewHash,
    });
    await s.invoke(s.reviewer, 'actions.execute', { id: reopening.id });
    const reopened = await s.revise('year.transferResult', late, input);
    expect(reopened.effect?.date).toBe('2026-01-01');
    expect(codes(reopened)).not.toContain('RESULT_LATE');
  }, 60_000);

  // The closing snapshot's assets come from the register, which the year lock now guards too: an
  // asset in use by the locked year's end would change its register and closing, and every month
  // of the next year would be refused (YEAR_OPENING_DIFFERS), with no way out once the statements
  // are filed (STATEMENTS_FILED).
  test('an asset commissioned by the end of a locked year is refused; the opening stays the closing', async () => {
    const { s, next } = await closedYear();
    const opening = () =>
      s.invoke<{ matches: boolean | null }>(s.owner, 'years.opening', {
        financialYearId: next.id,
      });
    expect((await opening()).matches).toBe(true);
    const record = (await s.evidence('pv.pdf')).id;
    const card = (number: string, commissionedOn: string) => ({
      number,
      name: 'Laptop',
      catalogCode: '2.2.9',
      account: '214',
      depreciationAccount: '2814',
      expenseAccount: '6811',
      value: '3000.00',
      lifeMonths: 36,
      fiscalLifeMonths: 36,
      commissionedOn,
      evidenceId: record,
    });
    // Before the locked year (the books do not keep 2025) or within it: both are in use at its end.
    for (const date of ['2025-06-01', '2026-12-31'])
      expect(
        (await s.refused(s.invoke(s.owner, 'assets.register', card('MF-1', date))))?.code,
      ).toBe('YEAR_CLOSED');
    const { id } = await s.invoke<{ id: string }>(
      s.owner,
      'assets.register',
      card('MF-1', '2027-01-01'),
    );
    await s.invoke(s.owner, 'assets.dispose', {
      assetId: id,
      date: '2027-03-31',
      evidenceId: record,
    });
    expect((await opening()).matches).toBe(true);
  }, 60_000);

  // An opening entry (DESCHIDERE) on the first day of a year whose previous year the books keep
  // would count every balance twice: the books open once, with their first year.
  test('an opening entry is refused while the previous year is kept', async () => {
    const s = await scenario({ clock: at('2027-02-20') });
    open.push(s);
    const opening = async (date: string) =>
      journal(
        (await s.evidence(`deschidere-${date}.pdf`)).id,
        [
          { account: '5121', side: 'D', amount: '5000.00' },
          { account: '1012', side: 'C', amount: '5000.00' },
        ],
        { date, purpose: 'opening' },
      );
    const first = await s.book('ledger.general', await opening('2026-01-01'));
    await s.invoke(s.owner, 'years.create', year('2027', '2027-01-01', '2027-12-31'));
    const again = await s.propose('ledger.general', await opening('2027-01-01'));
    expect(codes(again)).toEqual(['OPENING_EARLIER_YEAR']);
    expect(again.issues[0]!.severity).toBe('block');
    // A year before the first would turn its opening into a later year's: refused while it
    // stands, as a year that overlaps another or leaves a gap is.
    const refused = async (input: ReturnType<typeof year>) =>
      (await s.refused(s.invoke(s.owner, 'years.create', input)))?.code;
    expect(await refused(year('2025', '2025-01-01', '2025-12-31'))).toBe('YEAR_BEFORE_OPENING');
    expect(await refused(year('2027b', '2027-07-01', '2028-06-30'))).toBe('YEAR_OVERLAP');
    expect(await refused(year('2029', '2029-01-01', '2029-12-31'))).toBe('YEAR_GAP');
    expect(await refused(year('2024', '2024-01-01', '2024-12-31'))).toBe('YEAR_GAP');
    // Once the opening is reversed, the earlier year is the books' first.
    await s.book('ledger.reverse', {
      entryId: first.entry!.id,
      date: '2026-02-01',
      reason: 'Soldurile vin din exercițiul 2025, ținut în registre.',
      evidenceId: (await s.evidence('storno-deschidere.pdf')).id,
      method: 'red',
    });
    await s.invoke(s.owner, 'years.create', year('2025', '2025-01-01', '2025-12-31'));
    expect(codes(await s.propose('ledger.general', await opening('2025-01-01')))).toEqual([]);
  });
});

test('a corrected inventory list stands for the one it corrects, twice over', async () => {
  const s = await scenario({ clock: at('2027-02-20') });
  open.push(s);
  await s.invoke(s.owner, 'profile.record', {
    axis: 'income_tax',
    value: 'profit',
    effectiveFrom: '2026-01-01',
    evidenceId: (await s.evidence('impozit.pdf')).id,
  });
  await s.book(
    'ledger.general',
    journal(
      (await s.evidence('numerar.pdf')).id,
      [
        { account: '5311', side: 'D', amount: '1000.00' },
        { account: '1012', side: 'C', amount: '1000.00' },
      ],
      { date: '2026-06-20' },
    ),
  );
  const body = (counted: string) => ({
    title: 'Lista de inventariere la 31.12.2026',
    company: { name: 'Pilot SRL', taxId: '12345678' },
    date: '2026-12-31',
    commission: { decision: '45', decisionDate: '2026-12-01', members: ['Pop Ion'] },
    cash: [{ account: '5311', currency: 'RON', counted }],
  });
  const compared = () =>
    s.invoke<{ lists: string[]; differences: { kind: string }[]; gaps: unknown[] }>(
      s.owner,
      'inventory.compare',
      { date: '2026-12-31' },
    );
  expect((await compared()).gaps).toMatchObject([
    { code: 'INVENTORY_CASH_UNCOUNTED', account: { account: '5311', currency: 'RON' } },
  ]);
  const evidenceId = (await s.evidence('lista.pdf')).id;
  const first = await s.invoke<{ id: string }>(s.owner, 'documents.record', {
    evidenceId,
    kind: 'inventory.list',
    body: body('1000.00'),
  });
  // The same list photographed again is a copy: the first one stands for both.
  await s.invoke(s.owner, 'documents.record', {
    evidenceId: (await s.evidence('lista-foto.pdf')).id,
    kind: 'inventory.list',
    body: body('1000.00'),
  });
  expect((await compared()).lists).toEqual([first.id]);
  // Each correction has the date and title of what it corrects, so it joins the same group.
  let last = first.id;
  for (const counted of ['850.00', '960.00']) {
    const corrected = await s.invoke<{ id: string }>(s.owner, 'documents.supersede', {
      documentId: last,
      body: body(counted),
    });
    last = corrected.id;
    const now = await compared();
    expect(now.lists).toEqual([last]);
    expect(now.gaps).toEqual([]);
    expect(now.differences.map(({ kind }) => kind)).toEqual(['cash']);
  }
  const checks = (await review(s)).items.map((item) => item.check);
  expect(checks).not.toContain('inventory.lists');
  expect(checks).toContain('inventory.differences');
  const proposal = await s.invoke<ProposalView>(s.owner, 'proposals.preview', {
    treatment: 'inventory.differences',
    input: { date: '2026-12-31', documentIds: [last], evidenceId },
  });
  expect(lines(proposal)).toContain('C 5311 40.00');
});

/** Books a proposal with every warning acknowledged. */
async function acknowledged(s: Scenario, treatment: string, input: Record<string, unknown>) {
  const proposal = await s.propose(treatment, input);
  return s.post(
    await s.approve(
      proposal,
      s.reviewer,
      proposal.issues.filter((issue) => issue.severity === 'ack').map((issue) => issue.code),
    ),
  );
}

describe('a list corrected after its differences were booked', () => {
  /** A company with 900.00 lei in cash, and its list of 31.12.2026. */
  async function counted(
    assets?: { number: string; name: string; found: boolean; value?: string }[],
  ) {
    const s = await scenario({ clock: at('2027-02-20') });
    open.push(s);
    for (const [axis, value] of [
      ['vat.status', 'non_vat'],
      ['income_tax', 'micro'],
      ['employer', 'no'],
      ['policy.assets.disposal_month', 'excluded'],
    ])
      await s.invoke(s.owner, 'profile.record', {
        axis,
        value,
        effectiveFrom: '2026-01-01',
        evidenceId: (await s.evidence(`${axis}.pdf`)).id,
      });
    const evidenceId = (await s.evidence('lista.pdf')).id;
    await s.book(
      'ledger.general',
      journal(
        evidenceId,
        [
          { account: '5311', side: 'D', amount: '900.00' },
          { account: '1012', side: 'C', amount: '900.00' },
        ],
        { date: '2026-06-20' },
      ),
    );
    const body = (amount: string, rows = assets) => ({
      title: 'Listă de inventariere',
      company: { name: 'Pilot SRL', taxId: '12345678' },
      date: '2026-12-31',
      commission: { decision: '3', decisionDate: '2026-12-15', members: ['Pop Ion'] },
      assets: rows ?? [],
      cash: [{ account: '5311', currency: 'RON', counted: amount }],
    });
    const record = (amount: string) =>
      s.invoke<{ id: string }>(s.owner, 'documents.record', {
        evidenceId,
        kind: 'inventory.list',
        body: body(amount),
      });
    const correct = (documentId: string, amount: string, rows = assets) =>
      s.invoke<{ id: string }>(s.owner, 'documents.supersede', {
        documentId,
        body: body(amount, rows),
      });
    const differences = async () =>
      (await review(s)).items.filter((item) => item.check === 'inventory.differences');
    const card = (number: string, name: string, value: string, commissionedOn: string) =>
      s.invoke<{ id: string }>(s.owner, 'assets.register', {
        number,
        name,
        catalogCode: '2.2.9',
        account: '214',
        depreciationAccount: '2814',
        value,
        lifeMonths: 36,
        fiscalLifeMonths: 36,
        commissionedOn,
        evidenceId,
      });
    const bought = (amount: string, date: string) =>
      s.book(
        'ledger.general',
        journal(
          evidenceId,
          [
            { account: '214', side: 'D', amount },
            { account: '1012', side: 'C', amount },
          ],
          { date },
        ),
      );
    return { s, evidenceId, record, correct, differences, card, bought };
  }

  test('blocks the year until the booking is reversed and made again from the list in force', async () => {
    const { s, evidenceId, record, correct, differences } = await counted();
    const first = await record('850.00');
    expect((await differences()).map((item) => item.id)).toEqual([
      'inventory.differences|unbooked',
    ]);
    const booking = await acknowledged(s, 'inventory.differences', {
      date: '2026-12-31',
      documentIds: [first.id],
      evidenceId,
    });
    expect(await differences()).toEqual([]);

    const second = await correct(first.id, '200.00');
    const [outdated, ...others] = await differences();
    expect(others).toEqual([]);
    expect(outdated).toMatchObject({
      id: 'inventory.differences|outdated',
      severity: 'block',
      details: {
        differences: [{ kind: 'cash', book: '850.00', found: '200.00' }],
        reverse: [{ entryId: booking.entry!.id, date: '2026-12-31' }],
      },
    });
    expect(outdated!.message).toContain('850,00 lei în registre și 200,00 lei pe listă');
    const request = await s.invoke<ActionView>(s.owner, 'years.close.request', {
      financialYearId: s.year.id,
    });
    expect((request.preview as { findings: unknown[] }).findings).toContainEqual(
      expect.objectContaining({
        code: 'YEAR_END_INVENTORY_DIFFERENCES',
        severity: 'block',
        message: outdated!.message,
      }),
    );

    // The step the worklist gives works: the storno, then the differences of the list in force.
    const [item] = (await s.work(s.owner, { kinds: ['yearend.review'], limit: 200 })).filter(
      ({ subject }) => subject.id === '2026|inventory.differences|outdated',
    );
    const [step, then] = item!.next;
    expect(step).toMatchObject({
      operation: 'proposals.propose',
      inputHint: { treatment: 'ledger.reverse', input: { entryId: booking.entry!.id } },
    });
    const storno = {
      ...(step!.inputHint.input as Record<string, unknown>),
      method: 'red',
      reason: 'Lista de inventariere a fost corectată',
      evidenceId,
    };
    // Dated later, it would leave the first booking in the year beside the second.
    const late = await s.invoke<ProposalView>(s.owner, 'proposals.preview', {
      treatment: 'ledger.reverse',
      input: { ...storno, date: '2027-02-20' },
    });
    expect(late.issues).toContainEqual(
      expect.objectContaining({ code: 'REVERSAL_YEAR_DATE', severity: 'block', path: 'date' }),
    );
    const input = storno;
    const before = await s.invoke<{ held: unknown }>(s.owner, 'proposals.preview', {
      treatment: 'ledger.reverse',
      input,
    });
    expect(before.held).toBeNull();
    const reversed = await acknowledged(s, 'ledger.reverse', input);
    // Asked again, the preview says the proposal is the one already booked.
    expect(
      await s.invoke<{ held: unknown }>(s.owner, 'proposals.preview', {
        treatment: 'ledger.reverse',
        input,
      }),
    ).toMatchObject({ held: { id: reversed.id, status: 'posted' } });
    expect((await differences()).map((left) => left.id)).toEqual([
      'inventory.differences|unbooked',
    ]);
    expect(then!.inputHint).toMatchObject({ input: { documentIds: [second.id] } });
    const again = await acknowledged(s, 'inventory.differences', {
      ...(then!.inputHint.input as Record<string, unknown>),
      evidenceId,
    });
    expect(lines(again)).toContain('C 5311 700.00');
    expect(await differences()).toEqual([]);
  });

  test('blocks the year when the asset booked as missing is found', async () => {
    const missing = [{ number: 'MF-7', name: 'Monitor', found: false }];
    const { s, evidenceId, record, correct, differences, card, bought } = await counted(missing);
    await bought('3600.00', '2026-12-10');
    const { id: assetId } = await card('MF-7', 'Monitor', '3600.00', '2026-12-10');
    const first = await record('850.00');
    // The register still holds it: nothing covers the difference.
    expect(await differences()).toMatchObject([
      { id: 'inventory.differences|unbooked', severity: 'block' },
    ]);
    await s.invoke(s.owner, 'assets.dispose', {
      assetId,
      date: '2026-12-31',
      evidenceId,
    });
    // Out of use on its card, it is still on 214: its derecognition is the step.
    expect(await differences()).toContainEqual(
      expect.objectContaining({
        id: `inventory.differences|derecognition:${assetId}`,
        severity: 'block',
        message: expect.stringContaining('încă în contul 214'),
      }),
    );
    const request = await s.invoke<ActionView>(s.owner, 'years.close.request', {
      financialYearId: s.year.id,
    });
    expect((request.preview as { findings: unknown[] }).findings).toContainEqual(
      expect.objectContaining({
        code: 'YEAR_END_INVENTORY_DIFFERENCES',
        severity: 'block',
        message: expect.stringContaining('încă în contul 214'),
      }),
    );
    const [item] = (await s.work(s.owner, { kinds: ['yearend.review'], limit: 200 })).filter(
      ({ subject }) => subject.id === `2026|inventory.differences|derecognition:${assetId}`,
    );
    expect(item!.next[0]!.inputHint).toEqual({
      treatment: 'assets.derecognize',
      input: { assetId },
    });
    await acknowledged(s, 'assets.derecognize', { assetId });
    expect(await differences()).not.toContainEqual(
      expect.objectContaining({ id: `inventory.differences|derecognition:${assetId}` }),
    );
    await acknowledged(s, 'inventory.differences', {
      date: '2026-12-31',
      documentIds: [first.id],
      evidenceId,
    });
    expect(await differences()).toEqual([]);
    await correct(first.id, '850.00', [{ ...missing[0]!, found: true }]);
    const [found] = await differences();
    expect(found).toMatchObject({
      id: 'inventory.differences|outdated',
      severity: 'block',
      details: { found: ['MF-7'] },
    });
  });

  test('warns of an asset out of the accounts nobody answers for, and of one found after all', async () => {
    const missing = [{ number: 'MF-7', name: 'Monitor', found: false }];
    const { s, evidenceId, record, correct, differences, card, bought } = await counted(missing);
    await bought('3600.00', '2026-12-10');
    const { id: assetId } = await card('MF-7', 'Monitor', '3600.00', '2026-12-10');
    const first = await record('900.00');
    await s.invoke(s.owner, 'assets.dispose', { assetId, date: '2026-12-31', evidenceId });
    await acknowledged(s, 'assets.derecognize', { assetId });
    expect(await differences()).toMatchObject([
      { id: 'inventory.differences|imputation', severity: 'warn' },
    ]);
    await correct(first.id, '900.00', [{ ...missing[0]!, found: true }]);
    expect(await differences()).toMatchObject([
      { id: 'inventory.differences|disposed', severity: 'warn', details: { numbers: ['MF-7'] } },
    ]);
  });

  test('an asset with only its card may be a purchase: no step names it a surplus', async () => {
    const found = [
      { number: 'MF-8', name: 'Birou', found: true },
      { number: 'MF-9', name: 'Scaun', found: true, value: '500.00' },
    ];
    const { s, evidenceId, record, differences, card, bought } = await counted(found);
    // Received on the last day, its invoice booked in January; the cash desk is 50 lei short.
    await s.invoke(s.owner, 'years.create', {
      kind: 'financial',
      label: '2027',
      from: '2027-01-01',
      to: '2027-12-31',
    });
    await bought('3000.00', '2027-01-10');
    const { id: purchase } = await card('MF-8', 'Birou', '3000.00', '2026-12-31');
    const { id: surplusId } = await card('MF-9', 'Scaun', '500.00', '2026-12-31');
    await record('850.00');
    const items = await differences();
    expect(items).toMatchObject([
      { id: 'inventory.differences|unbooked', severity: 'block' },
      { id: 'inventory.differences|surplus', severity: 'warn' },
    ]);
    expect(items[1]!.message).toContain('MF-9 (contul 214, 500,00 lei)');
    expect(items[1]!.message).toContain('achiziție');
    expect(items[1]!.message).toContain('decembrie 2026, prin contul 408');
    expect(items[1]!.message).toContain('plus de inventar');
    const steps = (await s.work(s.owner, { kinds: ['yearend.review'], limit: 200 }))
      .filter(({ subject }) => subject.id.startsWith('2026|inventory.differences|'))
      .flatMap(({ next }) => next.map(({ inputHint }) => inputHint.input));
    expect(steps).toHaveLength(2);
    for (const input of steps) expect(input).not.toHaveProperty('surplus');
    // The cash difference is booked as it is given, though the list has no value for MF-8.
    const preview = (surplus?: { number: string; assetId: string }[]) =>
      s.invoke<ProposalView>(s.owner, 'proposals.preview', {
        treatment: 'inventory.differences',
        input: { ...(steps[0] as object), evidenceId, ...(surplus ? { surplus } : {}) },
      });
    const given = await preview();
    expect(lines(given)).toEqual(['D 6588 50.00', 'C 5311 50.00']);

    // Booked in December, the purchase leaves the finding, and is no surplus even if named.
    await bought('3000.00', '2026-12-31');
    expect((await differences())[1]!.message).not.toContain('MF-8');
    const { blocking } = await preview([{ number: 'MF-8', assetId: purchase }]).then(
      ({ issues }) => ({ blocking: issues.some(({ severity }) => severity === 'block') }),
    );
    expect(blocking).toBe(true);
    // A person names the surplus.
    const surplus = [{ number: 'MF-9', assetId: surplusId }];
    await acknowledged(s, 'inventory.differences', {
      ...(steps[0] as object),
      evidenceId,
      surplus,
    }).then((booking) =>
      expect(lines(booking)).toEqual(
        expect.arrayContaining(['D 214 500.00', 'C 4754 500.00', 'D 6588 50.00']),
      ),
    );
    expect(await differences()).toEqual([]);
  });

  test('a surplus its account already holds is refused', async () => {
    const found = [{ number: 'MF-9', name: 'Scaun', found: true, value: '500.00' }];
    const { s, evidenceId, record, card, bought } = await counted(found);
    await bought('500.00', '2026-12-31');
    const { id: assetId } = await card('MF-9', 'Scaun', '500.00', '2026-12-31');
    const { id } = await record('900.00');
    const preview = await s.invoke<ProposalView>(s.owner, 'proposals.preview', {
      treatment: 'inventory.differences',
      input: {
        date: '2026-12-31',
        documentIds: [id],
        evidenceId,
        surplus: [{ number: 'MF-9', assetId }],
      },
    });
    expect(preview.issues).toContainEqual(
      expect.objectContaining({ code: 'INVENTORY_SURPLUS_BOOKED', severity: 'block' }),
    );
  });
});

test('an entry booked after the result was closed names what to reverse, in order', async () => {
  const s = await scenario({ clock: at('2027-02-20') });
  open.push(s);
  const evidenceId = (await s.evidence('nota.pdf')).id;
  const receipt = (amount: string, date: string) =>
    s.book(
      'ledger.general',
      journal(
        evidenceId,
        [
          { account: '5311', side: 'D', amount },
          { account: '7588', side: 'C', amount },
        ],
        { date },
      ),
    );
  await receipt('900.00', '2026-06-20');
  type Closing = Record<'result' | 'legalReserve' | 'transfer', { entryId: string } | null>;
  const read = async () => {
    const { items, closing } = (await review(s)) as unknown as {
      items: { id: string; message: string; details: Record<string, unknown> }[];
      closing: Closing;
    };
    return { closing, result: items.find((item) => item.id === 'result|close') };
  };
  const before = await read();
  expect(before.closing).toEqual({ result: null, legalReserve: null, transfer: null });
  expect(before.result!.details).not.toHaveProperty('reverse');
  const closing = await acknowledged(s, 'year.closeResult', { yearEnd: '2026-12-31', evidenceId });
  const reserve = await acknowledged(s, 'year.legalReserve', {
    yearEnd: '2026-12-31',
    amount: '45.00',
    evidenceId,
  });
  expect(await read()).toMatchObject({
    closing: {
      result: { entryId: closing.entry!.id },
      legalReserve: { entryId: reserve.entry!.id },
      transfer: null,
    },
  });
  await receipt('100.00', '2026-12-20');
  const { result } = await read();
  expect(result!.details).toMatchObject({
    reverse: [{ entryId: reserve.entry!.id }, { entryId: closing.entry!.id }],
  });
  expect(result!.message).toContain('Stornați, în această ordine:');
  for (const entryId of [reserve.entry!.id, closing.entry!.id])
    await acknowledged(s, 'ledger.reverse', {
      entryId,
      date: '2026-12-31',
      method: 'red',
      reason: 'Rezultatul se închide din nou',
      evidenceId,
    });
  expect((await read()).result!.details).not.toHaveProperty('reverse');
  const again = await acknowledged(s, 'year.closeResult', { yearEnd: '2026-12-31', evidenceId });
  expect(lines(again)).toEqual(['D 7588 1000.00', 'C 121 1000.00']);
  expect((await read()).result).toBeUndefined();

  // January asks for the result to be carried over: its worklist step is that treatment.
  await s.invoke(s.owner, 'years.create', {
    kind: 'financial',
    label: '2027',
    from: '2027-01-01',
    to: '2027-12-31',
  });
  const transfer = (await s.work(s.owner, { kinds: ['close.finding'], limit: 200 })).find(
    ({ message }) => message.includes('preluați-l în contul 1171'),
  );
  expect(transfer?.next[0]).toMatchObject({
    operation: 'proposals.propose',
    inputHint: { treatment: 'year.transferResult', input: { yearEnd: '2026-12-31' } },
  });
});

test('a currency entry booked after the revaluation is revalued in the next round', async () => {
  const s = await scenario({ clock: at('2027-02-20') });
  open.push(s);
  const evidenceId = (await s.evidence('nota.pdf')).id;
  const rates = await s.invoke<{ id: string }>(s.owner, 'evidence.record', {
    filename: 'bnr.xml',
    mediaType: 'application/xml',
    base64: Buffer.from(
      `<?xml version="1.0" encoding="utf-8"?>
<DataSet xmlns="http://www.bnr.ro/xsd"><Header><Publisher>National Bank of Romania</Publisher><PublishingDate>2026-12-31</PublishingDate><MessageType>DR</MessageType></Header>
<Body><Subject>Reference rates</Subject><OrigCurrency>RON</OrigCurrency>
<Cube date="2025-12-31"><Rate currency="EUR">5.0800</Rate></Cube>
<Cube date="2026-12-31"><Rate currency="EUR">5.1000</Rate></Cube></Body></DataSet>`,
    ).toString('base64'),
  });
  await s.invoke(s.owner, 'fx.importBnr', { evidenceId: rates.id });
  await s.invoke(s.owner, 'treasury.createAccount', {
    kind: 'bank',
    name: 'Cont în euro',
    iban: 'RO66BBBB1B31007593840001',
    currency: 'EUR',
    ledgerAccount: '5124',
    openedOn: '2026-01-01',
  });
  const paid = (amount: string, eur: string, date: string) =>
    s.book(
      'ledger.general',
      journal(
        evidenceId,
        [
          {
            account: '5124',
            side: 'D',
            amount,
            currency: { code: 'EUR', amount: eur, rate: '5.0800', rateId: 'BNR/EUR/2025-12-31' },
          },
          { account: '1012', side: 'C', amount },
        ],
        { date },
      ),
    );
  const hint = async () =>
    (await s.work(s.owner, { kinds: ['yearend.review'], limit: 200 })).find(
      ({ subject }) => subject.id === '2026|cutoff|fx',
    )?.next[0]!.inputHint;
  await paid('5080.00', '1000.00', '2026-01-02');
  expect(await hint()).toEqual({ treatment: 'fx.revalue', input: { date: '2026-12-31' } });
  await s.book('fx.revalue', { date: '2026-12-31' });
  expect(await hint()).toBeUndefined();
  await paid('508.00', '100.00', '2026-12-20');
  const again = await hint();
  expect(again).toEqual({ treatment: 'fx.revalue', input: { date: '2026-12-31', round: 2 } });
  expect(lines(await s.book('fx.revalue', again!.input as Record<string, unknown>))).toEqual([
    'D 5124 2.00',
    'C 7651 2.00',
  ]);
  expect(await hint()).toBeUndefined();
});

test('the review and the list a person wrote down are told as a person reads them', async () => {
  const s = await scenario({ clock: at('2027-02-20') });
  open.push(s);
  const evidenceId = (await s.evidence('lista.pdf')).id;
  await s.book(
    'ledger.general',
    journal(
      evidenceId,
      [
        { account: '5311', side: 'D', amount: '38400.00' },
        { account: '7588', side: 'C', amount: '38400.00' },
      ],
      { date: '2026-06-20' },
    ),
  );
  // No operation or treatment id, no question kind, no ISO date, no amount of the data, no id.
  const forAgents =
    /\b[a-z]+[A-Za-z]*\.[a-z][A-Za-z]+\b|\d{4}-\d{2}(-\d{2})?|\d\.\d{2}\b(?!\.)|UNSUPPORTED|[A-Z]{4,}_|[0-9a-f]{8}-/;
  const said = async () => (await review(s)).items.map((item) => item.message);
  for (const message of await said()) expect(message).not.toMatch(forAgents);
  const list = await s.invoke<{ id: string; checks: { code: string; status: string }[] }>(
    s.owner,
    'documents.record',
    {
      evidenceId,
      kind: 'inventory.list',
      body: {
        title: 'Listă de inventariere',
        company: { name: 'Pilot SRL', taxId: '12345678' },
        date: '2026-12-31',
        commission: { decision: '3', decisionDate: '2026-12-15', members: ['Pop Ion'] },
        assets: [],
        cash: [{ account: '5311', currency: 'RON', counted: '38000.00' }],
      },
    },
  );
  expect(list.checks.find(({ code }) => code === 'CITATIONS')?.status).toBe('skipped');
  const messages = await said();
  for (const message of messages) expect(message).not.toMatch(forAgents);
  expect(messages).toContain(
    'Inventarierea la 31.12.2026 a constatat 1 diferență neînregistrată: casieria 5311, 38.400,00 lei în registre și 38.000,00 lei pe listă.',
  );
  const proposal = await s.propose('inventory.differences', {
    date: '2026-12-31',
    documentIds: [list.id],
    evidenceId,
  });
  const source = proposal.issues.find(({ code }) => code === 'SOURCE_EXTRACTED');
  expect(source).toMatchObject({ severity: 'ack' });
  expect(source!.message).toStartWith(
    'Documentul din 31.12.2026 (listă de inventariere) a fost completat în aplicație de o persoană: confirmați câmpurile față de original.',
  );
  for (const { message } of proposal.issues) expect(message).not.toMatch(forAgents);
});

describe('a PFA year-end', () => {
  test('single entry: the inventory of its register, no allowances or provisions, the year closed', async () => {
    const s = await scenario({ clock: at('2027-02-20') });
    open.push(s);
    const fact = async (axis: string, value: string) =>
      s.invoke(s.owner, 'profile.record', {
        axis,
        value,
        effectiveFrom: '2026-01-01',
        evidenceId: (await s.evidence(`${axis}.pdf`)).id,
      });
    await fact('entity.form', 'pfa');
    await s.book(
      'ledger.general',
      journal(
        (await s.evidence('registru-inventar-deschidere.pdf')).id,
        [
          { account: '5121', side: 'D', amount: '8000.00' },
          { account: '1012', side: 'C', amount: '8000.00' },
        ],
        { date: '2026-01-01', purpose: 'opening' },
      ),
    );
    const before = await review(s);
    expect(before.items.map((item) => item.check)).toEqual(['inventory.lists']);
    const evidence = await s.invoke<{ id: string }>(s.owner, 'evidence.record', {
      filename: 'inventar-pfa.txt',
      mediaType: 'text/plain',
      base64: Buffer.from('Inventar 31.12.2026').toString('base64'),
    });
    await s.invoke(s.owner, 'documents.record', {
      evidenceId: evidence.id,
      kind: 'inventory.list',
      body: {
        title: 'Registrul-inventar 2026',
        company: { name: 'Pilot PFA', taxId: '12345678' },
        date: '2026-12-31',
        commission: { decision: '1', decisionDate: '2026-12-15', members: ['Popescu Ana'] },
        bank: [{ account: '5121', currency: 'RON', balance: '8000.00' }],
      },
    });
    expect((await review(s)).items).toEqual([]);
    const inventory = await s.invoke<{ date: string; sections: unknown[] }>(
      s.owner,
      'pfa.inventory',
      { occasion: 'year_end', year: 2026 },
    );
    expect(inventory.date).toBe('2026-12-31');
    // Allowances and provisions are double entry's.
    expect(
      codes(
        await s.propose('impairment.receivables', {
          yearEnd: '2026-12-31',
          evidenceId: evidence.id,
        }),
      ),
    ).toContain('SINGLE_ENTRY_EXCLUDED');
    for (let month = 1; month <= 12; month++)
      expect((await s.closeApproved(`2026-${String(month).padStart(2, '0')}`)).status).toBe(
        'executed',
      );
    const request = await s.invoke<ActionView>(s.owner, 'years.close.request', {
      financialYearId: s.year.id,
    });
    await s.invoke(s.reviewer, 'actions.approve', {
      id: request.id,
      previewHash: request.previewHash,
    });
    expect(
      (await s.invoke<ActionView>(s.reviewer, 'actions.execute', { id: request.id })).status,
    ).toBe('executed');
  }, 60_000);
});

describe('the year-end on the worklist', () => {
  test('warns through the year’s last month and blocks once the year has ended', async () => {
    let today = '2026-12-02';
    const s = await scenario({ clock: () => Date.parse(`${today}T10:00:00Z`) });
    open.push(s);
    await s.book(
      'ledger.general',
      journal(
        (await s.evidence('balanta-deschidere.pdf')).id,
        [
          { account: '5121', side: 'D', amount: '1000.00' },
          { account: '1012', side: 'C', amount: '1000.00' },
        ],
        { date: '2026-01-01', purpose: 'opening' },
      ),
    );
    const severities = async () =>
      new Set((await s.work(s.owner, { kinds: ['yearend.review'] })).map((item) => item.severity));
    // On 2 December the inventory at 31 December and the year's result cannot be done yet.
    expect(await severities()).toEqual(new Set(['warn']));
    today = '2027-01-04';
    expect(await severities()).toContain('block');
  });
});

describe('agent-ready', () => {
  test('its detector is a worklist kind, its questions question kinds', () => {
    expect(workKinds as readonly string[]).toContain('yearend.review');
    for (const detector of yearEndAgent.detectors)
      expect(workKinds as readonly string[]).toContain(detector.kind);
    for (const question of yearEndAgent.questions)
      expect(questionKindIds as readonly string[]).toContain(question.kind);
    expect(yearEndAgent.documentTypes.map((item) => item.id)).toContain('inventory.list');
  });
});
