import { afterAll, describe, expect, spyOn, test } from 'bun:test';
import { RuleContext, RuleGapError } from 'xfactura-core/rules';
import type { Actor } from '../../source/engine/kernel/commands';
import type { ProposalView } from '../../source/engine/kernel/views';
import { iban } from './fixtures/bank';
import { invoiceXml, type XmlInput } from './fixtures/invoice';
import { everything, plain, withoutRandomIds } from './reads';
import { scenario, type Scenario } from './scenario';

/**
 * The facts the fiscal register of a PFA, II or IF waits for, and what it does once a person states
 * them: who used a car and when, where a fixed asset came from, what the holder paid from their own
 * money. All data is synthetic.
 */
const open: Scenario[] = [];
afterAll(async () => void (await Promise.all(open.map((s) => s.dispose()))));

type Id = { id: string };
type Issue = { code: string; severity: string; message: string; details?: unknown };
type Line = { nature: string; amount: string };
type Register = {
  final: boolean;
  issues: Issue[];
  sources: {
    register: { rows: { nr: string; element: string; value: string }[] };
    totals: { gross: string; deductible: string; net: string; loss: string };
    losses: { available: string; carried: { year: number; amount: string }[] };
    excluded: Line[];
  }[];
};
type Movement = { date: string; amount: string; text: string; account?: string };
const treasury = 'RO12TREZ2161234567890123';
const codes = (view: { issues: Issue[] }) => view.issues.map((issue) => issue.code);
const opened = (proposal: ProposalView) => proposal.effect!.openItems[0]!.id;

/** A camt.053 statement of a year, opening at `start` lei. */
function statement(year: number, movements: Movement[], start = 0) {
  const end = movements.reduce(
    (sum, item) => sum + Math.round(Number(item.amount) * 100),
    start * 100,
  );
  const balance = (code: string, date: string, bani: number) =>
    `<Bal><Tp><CdOrPrtry><Cd>${code}</Cd></CdOrPrtry></Tp><Amt Ccy="RON">${(bani / 100).toFixed(2)}</Amt><CdtDbtInd>CRDT</CdtDbtInd><Dt><Dt>${date}</Dt></Dt></Bal>`;
  const entries = movements.map((item, index) => {
    const paid = item.amount.startsWith('-');
    const amount = `<Amt Ccy="RON">${item.amount.replace('-', '')}</Amt>`;
    const role = paid ? 'Cdtr' : 'Dbtr';
    const party = item.account
      ? `<RltdPties><${role}><Nm>X</Nm></${role}><${role}Acct><Id><IBAN>${item.account}</IBAN></Id></${role}Acct></RltdPties>`
      : '';
    return `<Ntry>${amount}<CdtDbtInd>${paid ? 'DBIT' : 'CRDT'}</CdtDbtInd><Sts>BOOK</Sts><BookgDt><Dt>${item.date}</Dt></BookgDt><ValDt><Dt>${item.date}</Dt></ValDt><AcctSvcrRef>${year}-${index}</AcctSvcrRef><BkTxCd><Domn><Cd>PMNT</Cd><Fmly><Cd>ICDT</Cd><SubFmlyCd>DMCT</SubFmlyCd></Fmly></Domn></BkTxCd><NtryDtls><TxDtls><Refs><EndToEndId>${year}E${index}</EndToEndId></Refs><AmtDtls><TxAmt>${amount}</TxAmt></AmtDtls>${party}<RmtInf><Ustrd>${item.text}</Ustrd></RmtInf></TxDtls></NtryDtls><AddtlNtryInf>${item.text}</AddtlNtryInf></Ntry>`;
  });
  return `<?xml version="1.0" encoding="UTF-8"?><Document xmlns="urn:iso:std:iso:20022:tech:xsd:camt.053.001.02"><BkToCstmrStmt><GrpHdr><MsgId>M${year}</MsgId><CreDtTm>${year}-12-31T00:30:00+02:00</CreDtTm></GrpHdr><Stmt><Id>S${year}</Id><Acct><Id><IBAN>${iban}</IBAN></Id><Ccy>RON</Ccy></Acct>${balance('OPBD', `${year}-01-01`, start * 100)}${balance('CLBD', `${year}-12-31`, end)}${entries.join('')}</Stmt></BkToCstmrStmt></Document>`;
}

/** A PFA in the real system from the start of `year`, not registered for VAT unless said. */
async function start(
  year = 2026,
  more: Record<string, string> = {},
  source: Record<string, unknown> = { method: 'sistem_real', realBasis: 'required' },
  today = `${year + 1}-01-20`,
) {
  const s = await scenario({
    year,
    cui: '18547290',
    clock: () => Date.parse(`${today}T10:00:00Z`),
  });
  open.push(s);
  const owner = s.owner;
  const from = `${year}-01-01`;
  for (const [axis, value] of Object.entries({
    'entity.form': 'pfa',
    'vat.status': 'non_vat',
    employer: 'no',
    'cas.status': 'liable',
    'cass.exception': 'none',
    ...more,
  }))
    await s.invoke(owner, 'profile.record', { axis, value, effectiveFrom: from });
  const certificate = (await s.evidence('certificat.pdf')).id;
  const { sourceId } = await s.invoke<{ sourceId: string }>(owner, 'pfa.sources.record', {
    effectiveFrom: from,
    name: 'Consultanță',
    caen: '7022',
    place: 'Cluj-Napoca',
    county: 'CJ',
    authorization: { number: 'F12/345', date: `${year - 1}-12-20` },
    startedOn: from,
    liberal: false,
    evidenceId: certificate,
    ...source,
  });
  await s.invoke(owner, 'treasury.createAccount', {
    kind: 'bank',
    name: 'Cont curent',
    iban,
    currency: 'RON',
    ledgerAccount: '5121',
    openedOn: from,
  });
  const holder = (
    await s.invoke<Id>(owner, 'parties.create', {
      kind: 'ro_individual',
      country: 'RO',
      name: 'Popescu Ion',
    })
  ).id;
  const file = (xml: string) =>
    s.invoke<Id>(owner, 'evidence.record', {
      filename: 'fisier.xml',
      mediaType: 'application/xml',
      base64: Buffer.from(xml).toString('base64'),
    });
  const movement = async (amount: string) =>
    (await s.list<Id & { amount: string }>(owner, 'bank.movements')).find(
      (item) => item.amount === amount,
    )!.id;
  return {
    s,
    certificate,
    holder,
    sourceId,
    async bank(of: number, movements: Movement[], opening = 0) {
      const years = await s.list<Id & { from: string }>(owner, 'years.list');
      await s.invoke(owner, 'bank.import', {
        evidenceId: (await file(statement(of, movements, opening))).id,
        financialYearId: years.find((item) => item.from === `${of}-01-01`)!.id,
      });
    },
    async invoice(input: XmlInput) {
      const { id } = await file(invoiceXml({ company: '18547290', ...input }));
      return (await s.invoke<Id>(owner, 'invoices.import', { evidenceId: id })).id;
    },
    line: async (amount: string, ...lines: [account: string, amount: string][]) =>
      s.book('bank.settle', {
        movementId: await movement(amount),
        lines: lines.map(([account, value]) => ({ account, amount: value })),
      }),
    settle: async (amount: string, openItem: string) =>
      s.book('bank.settle', {
        movementId: await movement(amount),
        allocations: [{ openItem, amount: amount.replace('-', '') }],
      }),
    /** An entry between an account and the holder's own (4551), without a supplier's document. */
    byHolder: (account: string, amount: string, date: string, side: 'D' | 'C' = 'D') =>
      s.book('ledger.general', {
        date,
        purpose: 'general',
        reference: `TIT-${account}-${date}`,
        description: 'Bon GEORGESCU ELENA',
        evidenceId: certificate,
        lines: [
          { account, side, amount },
          { account: '4551', side: side === 'D' ? 'C' : 'D', amount, newItem: 'titular' },
        ],
        newItems: [
          { ref: 'titular', partyId: holder, ...(side === 'C' ? { mayReverse: true } : {}) },
        ],
      }),
    card: (account: string, value: string, more: Record<string, unknown> = {}) =>
      s.invoke<Id>(owner, 'assets.register', {
        depreciationAccount: account.startsWith('2133') ? '2813' : '2814',
        evidenceId: certificate,
        commissionedOn: `${year}-01-10`,
        number: 'MF-1',
        name: 'Bun',
        account,
        catalogCode: '2.2.9',
        value,
        lifeMonths: 36,
        fiscalLifeMonths: 36,
        ...more,
      }),
    async answer(
      kind: string,
      subject: { kind: string; id: string },
      params: unknown,
      value: unknown,
    ) {
      const question = await s.invoke<Id>(owner, 'questions.ask', { kind, subject, params });
      return s.invoke(owner, 'questions.answer', { questionId: question.id, value });
    },
    register: (input: Record<string, unknown> = {}) =>
      s.invoke<Register>(owner, 'pfa.fiscalRegister', { year, ...input }),
  };
}
/** The question an issue asks, as the worklist hands it over. */
const question = (issue: Issue) =>
  (
    issue.details as {
      question: { kind: string; subject: { kind: string; id: string }; params: unknown };
    }
  ).question;
const deductible = (register: Register) => register.sources[0]!.totals.deductible;
const net = (register: Register) => register.sources[0]!.totals.net;

describe('What the holder paid or brought from their own', () => {
  test('a receipt the holder paid is an expense that day, and money they collected is income', async () => {
    const b = await start();
    await b.byHolder('604', '1210.00', '2026-04-10');
    await b.byHolder('704', '300.00', '2026-05-10', 'C');
    const register = await b.register();
    expect(register).toMatchObject({ final: true, issues: [] });
    expect(register.sources[0]!.totals).toMatchObject({ gross: '300.00', deductible: '1210.00' });
    // The text of the entry may name a person: the register does not repeat it.
    expect(JSON.stringify(register)).not.toContain('GEORGESCU');
  });

  test('a cost the holder paid is asked about as one the business paid', async () => {
    const b = await start();
    await b.byHolder('604', '7000.00', '2026-04-10');
    await b.byHolder('635', '900.00', '2026-05-25');
    await b.byHolder('6022', '200.00', '2026-05-26');
    expect(codes(await b.register()).sort()).toEqual([
      'PIT_ASSET_EXPENSE',
      'PIT_OWNER_PAYMENT',
      'PIT_VEHICLE_UNNAMED',
    ]);
  });

  test('an asset the holder brought or paid is asked about (art. 68 alin. (7) lit. k1))', async () => {
    const b = await start();
    await b.byHolder('214', '7200.00', '2026-01-10');
    const asset = await b.card('214', '7200.00');
    // The entry is the same for a laptop bought in a shop with their own card and for one from home.
    const open = await b.register();
    expect(open.final).toBe(false);
    expect(open.issues).toEqual([
      expect.objectContaining({ code: 'PIT_ASSET_ORIGIN', severity: 'block' }),
    ]);
    expect(open.issues[0]!.message).toContain('nu reiese');
    expect(deductible(open)).toBe('0.00');
    expect((await b.s.work(b.s.owner)).filter((item) => item.kind === 'pit.open')).toHaveLength(1);
    const asked = question(open.issues[0]!);
    expect(asked.subject).toEqual({ kind: 'asset', id: asset.id });
    await b.answer(asked.kind, asked.subject, asked.params, { origin: 'personal' });
    const personal = await b.register();
    expect(personal.final).toBe(true);
    expect(personal.issues).toEqual([
      expect.objectContaining({ code: 'PIT_ASSET_PERSONAL', severity: 'info' }),
    ]);
    expect(personal.issues[0]!.message).toContain('potrivit răspunsului primit');
    expect(deductible(personal)).toBe('0.00');
    await b.answer(asked.kind, asked.subject, asked.params, { origin: 'purchased' });
    const purchased = await b.register();
    expect(purchased).toMatchObject({ final: true, issues: [] });
    // 11 months of 200 lei.
    expect(deductible(purchased)).toBe('2200.00');
  });

  test('a CNP in the name of an asset is masked in the messages, the question and the worklist', async () => {
    const b = await start();
    const cnp = '2800911170044';
    await b.byHolder('214', '7200.00', '2026-01-10');
    await b.byHolder('2133', '9000.00', '2026-01-11');
    await b.card('214', '7200.00', { name: `Bun CNP ${cnp}` });
    const car = await b.card('2133', '9000.00', { number: 'MF-2', name: `Bun CNP ${cnp}` });
    // The asset register keeps the name whole for one who may read it.
    const grant = await b.s.invoke<{ token: string }>(b.s.reviewer, 'agents.issue', {
      name: 'Asistent',
      scopes: ['assets.list'],
      expiresAt: b.s.expiresIn(7),
    });
    const agent = await b.s.engine.agents.authenticate(grant.token, b.s.company.id);
    const names = async (actor: Actor) =>
      (await b.s.list<{ name: string }>(actor, 'assets.list')).map((asset) => asset.name);
    for (const actor of [b.s.owner, b.s.reviewer])
      expect(await names(actor)).toEqual([`Bun CNP ${cnp}`, `Bun CNP ${cnp}`]);
    for (const actor of [b.s.viewer, agent])
      expect(await names(actor)).toEqual(['Bun CNP *************', 'Bun CNP *************']);
    const masked = async (...expected: string[]) => {
      const register = await b.register();
      expect(codes(register).sort()).toEqual(expected);
      expect(register.issues[0]!.message).toContain('Bun CNP *************');
      const shown = JSON.stringify([
        register,
        await b.s.invoke(b.s.viewer, 'work.list', {}),
        await b.s.invoke(b.s.viewer, 'questions.list', {}),
      ]);
      expect(shown).not.toContain(cnp);
      return register;
    };
    const { issues } = await masked('PIT_ASSET_ORIGIN', 'PIT_ASSET_ORIGIN');
    for (const issue of issues) {
      const { kind, subject, params } = question(issue);
      const origin = subject.id === car.id ? 'purchased' : 'personal';
      await b.answer(kind, subject, params, { origin });
    }
    await masked('PIT_ASSET_FISCAL', 'PIT_ASSET_PERSONAL');
  });

  test('two laptops of the holder in one entry leave a bought one of the same price open too', async () => {
    const b = await start();
    await b.bank(2026, [
      { date: '2026-01-05', amount: '60000.00', text: 'Incasari' },
      { date: '2026-01-06', amount: '-4500.00', text: 'Imprimanta' },
    ]);
    await b.line('60000.00', ['704', '60000.00']);
    await b.line('-4500.00', ['214', '4500.00']);
    await b.byHolder('214', '9000.00', '2026-01-10');
    const cards = [];
    for (let index = 0; index < 3; index++)
      cards.push(await b.card('214', '4500.00', { number: `MF-${index}` }));
    const open = await b.register();
    expect(codes(open)).toEqual(['PIT_ASSET_ORIGIN', 'PIT_ASSET_ORIGIN', 'PIT_ASSET_ORIGIN']);
    expect(deductible(open)).toBe('0.00');
    for (const issue of open.issues) {
      const asked = question(issue);
      await b.answer(asked.kind, asked.subject, asked.params, {
        origin: asked.subject.id === cards[2]!.id ? 'purchased' : 'personal',
      });
    }
    const settled = await b.register();
    expect(settled.final).toBe(true);
    // One laptop's 11 months of 125 lei.
    expect(deductible(settled)).toBe('1375.00');
  });

  test('an asset whose origin the books do not show is asked about and deducts nothing', async () => {
    const b = await start();
    await b.card('214', '7200.00');
    const unknown = await b.register();
    expect(unknown.final).toBe(false);
    expect(codes(unknown)).toEqual(['PIT_ASSET_ORIGIN']);
    expect(deductible(unknown)).toBe('0.00');
    const asked = question(unknown.issues[0]!);
    await b.answer(asked.kind, asked.subject, asked.params, { origin: 'personal' });
    expect(codes(await b.register())).toEqual(['PIT_ASSET_PERSONAL']);
  });
});

describe('Assets that are not depreciable (art. 28 alin. (4))', () => {
  test('land asks for no card, does not depreciate, and its cost is named when it is sold', async () => {
    const b = await start();
    await b.bank(2026, [
      { date: '2026-01-05', amount: '60000.00', text: 'Incasari' },
      { date: '2026-02-01', amount: '-20000.00', text: 'Teren' },
      { date: '2026-02-02', amount: '-5000.00', text: 'Fond comercial' },
    ]);
    await b.line('60000.00', ['704', '60000.00']);
    await b.line('-20000.00', ['2111', '20000.00']);
    await b.line('-5000.00', ['2071', '5000.00']);
    const held = await b.register();
    expect(held).toMatchObject({ final: true, issues: [] });
    // A card changes nothing, and needs no answer about where the land came from.
    await b.card('2111', '20000.00');
    const carded = await b.register();
    expect(carded).toMatchObject({ final: true, issues: [] });
    expect([deductible(held), deductible(carded)]).toEqual(['0.00', '0.00']);
    await b.s.book('ledger.general', {
      date: '2026-09-01',
      purpose: 'general',
      reference: 'V-1',
      description: 'Descărcarea terenului vândut',
      evidenceId: b.certificate,
      lines: [
        { account: '6583', side: 'D', amount: '20000.00' },
        { account: '2111', side: 'C', amount: '20000.00' },
      ],
    });
    const sold = await b.register();
    expect(sold.issues).toEqual([
      expect.objectContaining({
        code: 'PIT_LAND_SOLD',
        severity: 'info',
        details: { account: '2111', amount: '20000.00', adjustment: 'undepreciated_sold' },
      }),
    ]);
  });
});

test('an expense report against an advance shows its date, not the text of its entry', async () => {
  const b = await start();
  await b.bank(2026, [
    { date: '2026-01-05', amount: '60000.00', text: 'Incasari' },
    { date: '2026-03-05', amount: '-1000.00', text: 'Avans' },
  ]);
  await b.line('60000.00', ['704', '60000.00']);
  const advance = await b.s.book('bank.settle', {
    movementId: (await b.s.list<Id & { amount: string }>(b.s.owner, 'bank.movements')).find(
      (item) => item.amount === '-1000.00',
    )!.id,
    opens: [{ account: '542', partyId: b.holder, amount: '1000.00' }],
  });
  await b.s.book('ledger.general', {
    date: '2026-03-10',
    purpose: 'general',
    reference: 'DEC-1',
    description: 'Decont GEORGESCU ELENA CNP 2800911170044',
    evidenceId: b.certificate,
    lines: [
      { account: '625', side: 'D', amount: '1000.00' },
      { account: '542', side: 'C', amount: '1000.00', openItem: opened(advance) },
    ],
  });
  await b.card('214', '7200.00', { name: 'Laptop 2800911170044' });
  const register = await b.register();
  expect(register.sources[0]).toMatchObject({
    nonCash: [{ label: 'Decont de cheltuieli, 10.03.2026', amount: '-1000.00' }],
  });
  const [asked] = register.issues;
  await b.answer('pit.origin', question(asked!).subject, question(asked!).params, {
    origin: 'purchased',
  });
  const text = JSON.stringify(
    (await b.register()).sources.map(
      (source) => (source as unknown as { nonCash: unknown }).nonCash,
    ),
  );
  expect(text).toContain('Amortizare fiscală MF-1 Laptop');
  expect(text).not.toMatch(/GEORGESCU|2800911170044/);
});

describe('One car a person (art. 68 alin. (5) lit. j))', () => {
  test('a replaced car and its late invoice are settled by the periods of use', async () => {
    const b = await start();
    await b.bank(2026, [
      { date: '2026-01-05', amount: '60000.00', text: 'Incasari' },
      { date: '2026-06-10', amount: '-1210.00', text: 'A' },
      { date: '2026-06-20', amount: '-2420.00', text: 'B' },
    ]);
    await b.line('60000.00', ['704', '60000.00']);
    for (const [plate, date, amount, gross] of [
      ['CJ-12-NEW', '2026-06-01', '1000.00', '1210.00'],
      ['CJ-11-OLD', '2026-05-05', '2000.00', '2420.00'],
    ] as const) {
      const documentId = await b.invoice({
        number: plate,
        date,
        net: amount,
        tax: gross === '1210.00' ? '210.00' : '420.00',
        gross,
      });
      const booked = await b.s.book('invoices.recognize', {
        documentId,
        account: '6022',
        vehicle: plate,
      });
      await b.settle(`-${gross}`, opened(booked));
      await b.answer(
        'vehicle.use',
        { kind: 'vehicle', id: plate },
        {},
        { use: 'mixed', from: '2026-01-01' },
      );
    }
    const asked = await b.register();
    expect(codes(asked)).toEqual(['PIT_VEHICLE_PERSON', 'PIT_VEHICLE_PERSON']);
    const say = (plate: string, value: Record<string, unknown>) =>
      b.answer('pit.car', { kind: 'vehicle', id: plate }, {}, { user: 'owner', ...value });
    await say('CJ-11-OLD', { passengerCar: true, from: '2025-01-01', until: '2026-06-01' });
    await say('CJ-12-NEW', { passengerCar: true, from: '2026-05-01' });
    const both = await b.register();
    expect(codes(both)).toEqual(['PIT_VEHICLES_PER_PERSON']);
    expect(both.issues[0]!.message).toContain('CJ11OLD și CJ12NEW');
    await say('CJ-12-NEW', { passengerCar: true, from: '2026-01-01' });
    expect(codes(await b.register())).toEqual(['PIT_VEHICLES_PER_PERSON']);
    // It is a van: held by the 50% alone.
    await say('CJ-12-NEW', { passengerCar: false, from: '2026-01-01' });
    const settled = await b.register();
    expect(settled).toMatchObject({ final: true, issues: [] });
    expect(deductible(settled)).toBe('1815.00');
  });
});

test('invoices of a car the holder pays together are each of their own day', async () => {
  const b = await start();
  await b.bank(2026, [{ date: '2026-01-05', amount: '60000.00', text: 'Incasari' }]);
  await b.line('60000.00', ['704', '60000.00']);
  const lines = [];
  for (const [plate, date] of [
    ['CJ-11-OLD', '2026-01-10'],
    ['CJ-12-NEW', '2026-02-10'],
    ['CJ-12-NEW', '2026-08-20'],
  ] as const) {
    const documentId = await b.invoice({
      number: `${plate}-${date}`,
      date,
      net: '1000.00',
      tax: '210.00',
      gross: '1210.00',
    });
    const booked = await b.s.book('invoices.recognize', {
      documentId,
      account: '6022',
      vehicle: plate,
    });
    lines.push({ account: '401', side: 'D', amount: '1210.00', openItem: opened(booked) });
  }
  await b.s.book('ledger.general', {
    date: '2026-08-25',
    purpose: 'general',
    reference: 'TIT-1',
    description: 'Plătite de titular',
    evidenceId: b.certificate,
    lines: [...lines, { account: '4551', side: 'C', amount: '3630.00', newItem: 'titular' }],
    newItems: [{ ref: 'titular', partyId: b.holder }],
  });
  const cars = { 'CJ-11-OLD': { until: '2026-07-01' }, 'CJ-12-NEW': { from: '2026-07-01' } };
  for (const [id, more] of Object.entries(cars)) {
    const subject = { kind: 'vehicle', id };
    await b.answer('vehicle.use', subject, {}, { use: 'mixed', from: '2026-01-01' });
    const value = { passengerCar: true, user: 'owner', from: '2025-01-01', ...more };
    await b.answer('pit.car', subject, {}, value);
  }
  const register = await b.register();
  expect(codes(register)).toEqual(['PIT_VEHICLE_PERSON']);
  expect(question(register.issues[0]!).params).toEqual({ date: '2026-02-10' });
});

describe('Questions one answer settles', () => {
  test('the costs of a vehicle are one question; the answer holds from its own day', async () => {
    const b = await start();
    const fuel = Array.from({ length: 12 }, (_, month) => ({
      date: `2026-${String(month + 1).padStart(2, '0')}-15`,
      amount: `-${200 + month}.00`,
      text: 'OMV PETROM',
    }));
    await b.bank(2026, [{ date: '2026-01-05', amount: '60000.00', text: 'Incasari' }, ...fuel]);
    await b.line('60000.00', ['704', '60000.00']);
    for (const item of fuel) await b.line(item.amount, ['6022', item.amount.slice(1)]);
    const register = await b.register();
    expect(codes(register)).toEqual(['PIT_VEHICLE_UNNAMED']);
    const asked = question(register.issues[0]!);
    expect(asked.subject).toEqual({ kind: 'company', id: 'company' });
    expect((await b.s.work(b.s.owner)).filter((item) => item.kind === 'pit.open')).toHaveLength(1);
    await b.answer(
      'vehicle.use',
      { kind: 'vehicle', id: 'CJ-12-ABC' },
      {},
      { use: 'mixed', from: '2026-01-01' },
    );
    // Without a day the answer is refused: it would reach back over years already declared.
    expect(
      await b.s.refused(
        b.answer(asked.kind, asked.subject, asked.params, { vehicle: 'CJ-12-ABC' }),
      ),
    ).toBeDefined();
    await b.answer(asked.kind, asked.subject, asked.params, {
      vehicle: 'CJ-12-ABC',
      from: '2026-02-01',
    });
    // January's is still open.
    const later = await b.register();
    expect(question(later.issues[0]!).params).toMatchObject({ amount: '200.00' });
    await b.answer(asked.kind, asked.subject, asked.params, {
      vehicle: 'CJ-12-ABC',
      from: '2026-01-01',
    });
    const settled = await b.register();
    expect(settled).toMatchObject({ final: true, issues: [] });
    // Half of 2,466 lei.
    expect(deductible(settled)).toBe('1233.00');
  });

  test('one answer on a van covers its insurance, inspection, tax and repairs, not another’s', async () => {
    const b = await start();
    const costs = [
      ['2026-02-01', '980.00', 'Asigurare RCA', '613'],
      ['2026-02-02', '200.00', 'ITP', '628'],
      ['2026-02-03', '150.00', 'Rovinieta', '635'],
      ['2026-02-10', '300.00', 'OMV 4312 CLUJ', '6022'],
      ['2026-03-31', '310.00', 'Impozit auto CJ01VAN', '635'],
      ['2026-04-02', '1460.00', 'Service auto revizie', '611'],
      ['2026-05-02', '12.00', 'Parcare', '628'],
      ['2026-06-02', '700.00', 'Asigurare RCA B 123 ABC', '613'],
    ] as const;
    await b.bank(2026, [
      { date: '2026-01-05', amount: '60000.00', text: 'Incasari' },
      ...costs.map(([date, amount, text]) => ({
        date,
        amount: `-${amount}`,
        text,
        ...(text.startsWith('Impozit') ? { account: treasury } : {}),
      })),
    ]);
    await b.line('60000.00', ['704', '60000.00']);
    for (const [, amount, , account] of costs) await b.line(`-${amount}`, [account, amount]);
    const register = await b.register();
    expect(codes(register)).toEqual(['PIT_VEHICLE_UNNAMED']);
    const asked = question(register.issues[0]!);
    expect(asked.params).toMatchObject({ amount: '4112.00' });
    await b.answer(asked.kind, asked.subject, asked.params, {
      vehicle: 'CJ-01-VAN',
      from: '2026-01-01',
    });
    await b.answer(
      'vehicle.use',
      { kind: 'vehicle', id: 'CJ-01-VAN' },
      {},
      { use: 'mixed', from: '2026-01-01' },
    );
    const other = await b.register();
    expect(codes(other)).toEqual(['PIT_VEHICLE_UNNAMED']);
    const alone = question(other.issues[0]!);
    expect(alone.subject.kind).toBe('entry');
    expect(alone.params).toMatchObject({ amount: '700.00' });
    await b.answer(alone.kind, alone.subject, alone.params, { note: 'Polița clientului' });
    const settled = await b.register();
    expect(settled).toMatchObject({ final: true, issues: [] });
    // Half of the van's 3,412 lei, and the 700 lei whole.
    expect(deductible(settled)).toBe('2406.00');
  });

  test('the common answer leaves a machine, its repair and a mixed tax to be asked about', async () => {
    const b = await start();
    const costs = [
      ['2026-04-01', '200.00', 'OMV', '6022'],
      ['2026-04-02', '1000.00', 'Reparatie masina de cusut', '611'],
      ['2026-04-03', '9000.00', 'Masina de cusut industriala', '603'],
      ['2026-04-04', '5000.00', 'ANAF CUI RO 123 ABC', '635'],
      ['2026-04-05', '300.00', 'Impozit auto si impozit', '635'],
    ] as const;
    await b.bank(2026, [
      { date: '2026-01-05', amount: '60000.00', text: 'Incasari' },
      ...costs.map(([date, amount, text, account]) => ({
        date,
        amount: `-${amount}`,
        text,
        ...(account === '635' ? { account: treasury } : {}),
      })),
    ]);
    await b.line('60000.00', ['704', '60000.00']);
    for (const [, amount, , account] of costs) await b.line(`-${amount}`, [account, amount]);
    const amounts = (register: Register) =>
      register.issues
        .map((issue) => [issue.code, (question(issue).params as { amount: string }).amount])
        .sort();
    const alone = [
      ['PIT_ASSET_EXPENSE', '9000.00'],
      ['PIT_OWNER_PAYMENT', '300.00'],
      ['PIT_OWNER_PAYMENT', '5000.00'],
      ['PIT_VEHICLE_UNNAMED', '1000.00'],
      ['PIT_VEHICLE_UNNAMED', '300.00'],
    ];
    expect(amounts(await b.register())).toEqual(
      [...alone, ['PIT_VEHICLE_UNNAMED', '200.00']].sort(),
    );
    const vehicle = { vehicle: 'CJ-12-ABC', from: '2026-01-01' };
    const all = { account: '6022', amount: '200.00', date: '2026-04-01', covers: 'costs' };
    await b.answer('pit.vehicle', { kind: 'company', id: 'company' }, all, vehicle);
    await b.answer(
      'vehicle.use',
      { kind: 'vehicle', id: 'CJ-12-ABC' },
      {},
      { use: 'mixed', from: '2026-01-01' },
    );
    const register = await b.register();
    expect(register.final).toBe(false);
    expect(amounts(register)).toEqual(alone);
    // Only the fuel is halved.
    expect(deductible(register)).toBe('15400.00');
  });

  test('a line of many pieces is compared by the price of one', async () => {
    const b = await start();
    const bill = async (
      number: string,
      quantity: string,
      net: string,
      tax: string,
      gross: string,
    ) =>
      b.s.book('invoices.recognize', {
        documentId: await b.invoice({
          number,
          date: '2026-04-01',
          net,
          tax,
          gross,
          lines: [{ rate: '21', net, name: 'Plăci', quantity }],
        }),
        account: '6028',
      });
    await b.bank(2026, [
      { date: '2026-01-05', amount: '60000.00', text: 'Incasari' },
      { date: '2026-04-15', amount: '-6050.00', text: 'placi' },
      { date: '2026-04-16', amount: '-6171.00', text: 'generator' },
    ]);
    await b.line('60000.00', ['704', '60000.00']);
    await b.settle('-6050.00', opened(await bill('A', '100', '5000.00', '1050.00', '6050.00')));
    expect(codes(await b.register())).toEqual([]);
    await b.settle('-6171.00', opened(await bill('B', '1', '5100.00', '1071.00', '6171.00')));
    expect(codes(await b.register())).toEqual(['PIT_ASSET_EXPENSE']);
  });

  test('an answer about a payment leaves the bank fee of the same movement deductible', async () => {
    const b = await start();
    await b.bank(2026, [
      { date: '2026-01-05', amount: '60000.00', text: 'Incasari' },
      { date: '2026-05-25', amount: '-1005.00', text: 'ANAF impozit', account: treasury },
    ]);
    await b.line('60000.00', ['704', '60000.00']);
    await b.line('-1005.00', ['635', '1000.00'], ['627', '5.00']);
    const register = await b.register();
    expect(codes(register)).toEqual(['PIT_OWNER_PAYMENT']);
    const asked = question(register.issues[0]!);
    expect(asked.params).toMatchObject({ account: '635', amount: '1000.00' });
    await b.answer(asked.kind, asked.subject, asked.params, { paid: 'own_income_tax' });
    const settled = await b.register();
    expect(settled).toMatchObject({ final: true, issues: [] });
    expect(deductible(settled)).toBe('5.00');
  });
});

describe('Card takings over the year’s end', () => {
  test('are not mentioned to a business on a norm, whose income they do not change', async () => {
    const b = await start(
      2026,
      { 'vat.status': 'normal_vat', 'vat.period': 'quarterly', 'vat.cash': 'no' },
      { method: 'norma' },
    );
    const { s } = b;
    await s.invoke(s.owner, 'treasury.createAccount', {
      kind: 'cash',
      name: 'Casa',
      currency: 'RON',
      ledgerAccount: '5311',
      openedOn: '2026-01-01',
    });
    const report = await s.invoke<Id>(s.owner, 'documents.record', {
      evidenceId: (await s.evidence('z.pdf')).id,
      kind: 'zreport',
      body: {
        seller: { name: s.company.name, taxId: 'RO18547290', country: 'RO' },
        register: '4400099999',
        number: '1',
        issueDate: '2026-12-30',
        receipts: 3,
        currency: 'RON',
        taxes: [{ rate: '21', gross: '1210.00', tax: '210.00' }],
        totals: { gross: '1210.00', tax: '210.00' },
        payments: [
          { method: 'cash', amount: '10.00', currency: 'RON' },
          { method: 'card', amount: '1200.00', currency: 'RON' },
        ],
      },
    });
    const proposal = await s.propose('retail.zReport', {
      documentId: report.id,
      cash: '5311',
      card: '5125',
      account: '704',
    });
    await s.post(await s.approve(proposal, s.reviewer, codes(proposal)));
    const register = await b.register({
      norms: [{ sourceId: b.sourceId, norm: '60000', evidenceId: b.certificate }],
    });
    expect(register.final).toBe(true);
    expect(codes(register)).not.toContain('PIT_CARDS_YEAR_END');
  });
});

describe('The Registrul-jurnal to a reader without personal data', () => {
  test('shows the bank’s text without the CNPs it prints, and whole to one who may read them', async () => {
    const b = await start();
    const { s } = b;
    const cnp = '1800101400016';
    const holder = await s.invoke<Id>(s.owner, 'parties.create', {
      kind: 'ro_individual',
      country: 'RO',
      name: 'Ionescu Ana',
      taxId: cnp,
    });
    await b.bank(2026, [
      { date: '2026-01-05', amount: '60000.00', text: `Incasari CNP ${cnp}` },
      { date: '2026-02-05', amount: '-500.00', text: `Retragere nr1${cnp}` },
    ]);
    await b.line('60000.00', ['704', '60000.00']);
    // Glued to other digits, it is known by the partner the entry names.
    await s.book('bank.settle', {
      movementId: (await s.list<Id & { amount: string }>(s.owner, 'bank.movements')).find(
        (item) => item.amount === '-500.00',
      )!.id,
      opens: [{ account: '4551', partyId: holder.id, amount: '500.00' }],
    });
    type Row = {
      document: { number: string | null };
      explanation: string;
      receipts: unknown;
      redacted?: true;
    };
    const read = async (actor: Actor) =>
      (await s.invoke<{ rows: Row[] }>(actor, 'pfa.journal', { year: 2026 })).rows;
    const agent = async (...more: string[]) => {
      const grant = await s.invoke<{ token: string }>(s.reviewer, 'agents.issue', {
        name: 'Asistent',
        scopes: ['pfa.journal', ...more],
        expiresAt: s.expiresIn(7),
      });
      return s.engine.agents.authenticate(grant.token, s.company.id);
    };
    const whole = await read(s.owner);
    expect(whole.map((row) => row.explanation.split(cnp).length - 1)).toEqual([1, 1]);
    expect(whole.map((row) => row.document.number?.includes(cnp))).toEqual([true, true]);
    expect(await read(s.reviewer)).toEqual(whole);
    expect(await read(await agent('questions.list'))).toEqual(whole);
    const masked = JSON.parse(JSON.stringify(whole).replaceAll(cnp, '*************')) as Row[];
    for (const actor of [s.viewer, await agent()]) {
      const rows = await read(actor);
      expect(rows).toEqual(masked);
      // As in the other registers, `redacted` is for a row withheld, not for a masked text.
      expect(rows.some((row) => row.redacted)).toBe(false);
    }
  });
});

describe('A year and the ones after it', () => {
  test('the purchases of 2025 are asked about at once, without a value to compare with, and block 2026', async () => {
    const b = await start(2025);
    await b.bank(2025, [
      { date: '2025-02-01', amount: '6000.00', text: 'Incasari' },
      { date: '2025-03-05', amount: '-11900.00', text: 'Laptop' },
      { date: '2025-03-06', amount: '10000.00', text: 'Titular' },
    ]);
    await b.line('6000.00', ['704', '6000.00']);
    await b.line('-11900.00', ['604', '11900.00']);
    await b.s.book('bank.settle', {
      movementId: (await b.s.list<Id & { amount: string }>(b.s.owner, 'bank.movements')).find(
        (item) => item.amount === '10000.00',
      )!.id,
      opens: [{ account: '4551', partyId: b.holder, amount: '10000.00' }],
    });
    await b.s.invoke(b.s.owner, 'years.create', {
      kind: 'financial',
      label: '2026',
      from: '2026-01-01',
      to: '2026-12-31',
    });
    const register = await b.register();
    expect(register.final).toBe(false);
    expect(codes(register)).toEqual(['PIT_ASSET_EXPENSE']);
    expect(register.issues[0]!.message).toContain('nu le poate compara');
    // The loss of an open year is not carried as if it were settled.
    const next = await b.register({ year: 2026 });
    expect(codes(next)).toEqual(['PIT_PRIOR_YEAR']);
    expect(next.issues[0]!.message).not.toMatch(/PIT_|[a-z]\.[a-z]+[A-Z(]/);
    expect(next.sources[0]!.losses.available).toBe('0.00');
    // Unless the person takes the year as declared.
    const declared = await b.register({
      year: 2026,
      openingLosses: [
        { sourceId: b.sourceId, year: 2025, amount: '5900', evidenceId: b.certificate },
      ],
    });
    expect(codes(declared)).toEqual([]);
    expect(declared.sources[0]!.losses.available).toBe('5900.00');
    const asked = question(register.issues[0]!);
    expect(asked.subject).toEqual({ kind: 'year', id: '2025' });
    // One of them is: each is then asked about.
    const say = (value: Record<string, unknown>) =>
      b.answer(asked.kind, asked.subject, asked.params, { note: 'Servicii', ...value });
    await say({ asset: true, until: '2025-12-31' });
    expect(question((await b.register()).issues[0]!).subject.kind).toBe('entry');
    // An answer up to a day leaves what was bought after it open.
    await say({ asset: false, until: '2025-03-04' });
    expect(question((await b.register()).issues[0]!).subject.kind).toBe('entry');
    await say({ asset: false, until: '2025-12-31' });
    expect((await b.register({ year: 2026 })).sources[0]!.losses.available).toBe('5900.00');
  });

  test('an answer about a year’s purchases leaves one booked later to be asked, whatever its date', async () => {
    const b = await start(2025);
    await b.bank(2025, [
      { date: '2025-01-05', amount: '60000.00', text: 'Incasari' },
      { date: '2025-02-01', amount: '-300.00', text: 'Papetarie' },
      { date: '2025-05-20', amount: '-11900.00', text: 'Server' },
    ]);
    await b.line('60000.00', ['704', '60000.00']);
    await b.line('-300.00', ['604', '300.00']);
    const first = question((await b.register()).issues[0]!);
    expect(first.params).toMatchObject({ amount: '300.00' });
    const none = { asset: false, note: 'Papetărie', until: '2025-06-30' };
    await b.answer(first.kind, first.subject, first.params, none);
    expect(await b.register()).toMatchObject({ final: true, issues: [] });
    await b.line('-11900.00', ['604', '11900.00']);
    const later = await b.register();
    expect(later.final).toBe(false);
    expect(codes(later)).toEqual(['PIT_ASSET_EXPENSE']);
    const second = question(later.issues[0]!);
    expect(second.params).toMatchObject({ amount: '11900.00', date: '2025-05-20' });
    // It is a question of its own: the earlier answer does not come back for it.
    const { subject, params } = second;
    const asked = await b.s.invoke<{ reused: boolean }>(b.s.owner, 'questions.ask', {
      kind: 'pit.asset',
      subject,
      params,
    });
    expect(asked.reused).toBe(false);
    await b.answer(second.kind, subject, params, { ...none, note: 'Servicii' });
    expect(await b.register()).toMatchObject({ final: true, issues: [] });
  });

  test('the year after a filed loss carries what was filed, or asks once the books changed', async () => {
    const b = await start(2025);
    const { s } = b;
    await b.bank(2025, [
      { date: '2025-02-01', amount: '30000.00', text: 'Incasari' },
      { date: '2025-03-01', amount: '-20000.00', text: 'Chirie' },
    ]);
    // A subsidy outside the income leaves a year of expenses only.
    await b.line('30000.00', ['7582', '30000.00']);
    await b.line('-20000.00', ['612', '20000.00']);
    await s.invoke(s.owner, 'years.create', {
      kind: 'financial',
      label: '2026',
      from: '2026-01-01',
      to: '2026-12-31',
    });
    await s.invoke(s.owner, 'parties.recordCnp', { partyId: b.holder, cnp: '1781105170030' });
    await b.answer(
      'pit.holder',
      { kind: 'company', id: 'company' },
      {},
      { lastName: 'Popescu', firstName: 'Ion', address: 'Str. Zorilor 1' },
    );
    const adjustments = (amount: string) => [
      {
        sourceId: b.sourceId,
        kind: 'in_kind',
        amount,
        description: 'Venit în natură GEORGESCU',
        evidenceId: b.certificate,
      },
    ];
    const prepare = (amount: string) =>
      s.invoke<Id>(s.owner, 'declarations.prepare', {
        kind: 'D212',
        period: '2025',
        options: {
          holderPartyId: b.holder,
          register: { adjustments: adjustments(amount) },
        },
      });
    const stale = async (artifactId: string) =>
      (
        await s.invoke<{ preview: { findings: Issue[] } }>(
          s.owner,
          'declarations.authorize.request',
          { artifactId },
        )
      ).preview.findings.some((item) => item.code === 'STALE');
    const sent = await prepare('5000.00');
    // What is said of 2026 changes nothing in the return of 2025.
    await b.answer(
      'vehicle.use',
      { kind: 'vehicle', id: 'CJ-99-NOU' },
      {},
      { use: 'mixed', from: '2026-06-01' },
    );
    expect(await stale(sent.id)).toBe(false);
    const file = (registrationNumber: string, submittedOn = '2026-01-15') =>
      b.answer(
        'obligation.filed',
        { kind: 'obligation', id: 'D212/2025' },
        { kind: 'D212', period: '2025' },
        { registrationNumber, submittedOn, evidenceId: b.certificate },
      );
    await file('INTERNT-1');
    const losses = async (more: Record<string, unknown> = {}) => {
      const next = await b.register({ year: 2026, ...more });
      return [next.final, codes(next), next.sources[0]!.losses.available];
    };
    expect(await losses()).toEqual([true, [], '15000.00']);
    // A corrected number, with no newer version prepared, is the same return.
    await file('INTERNT-11');
    expect(await losses()).toEqual([true, [], '15000.00']);
    // One prepared later is not the one filed; recorded with another number for the same day, it
    // may be, so the person says which version was filed.
    await prepare('1000.00');
    expect(await losses()).toEqual([true, [], '15000.00']);
    await file('INTERNT-12');
    expect(await losses()).toEqual([false, ['PIT_FILED_VERSION'], '15000.00']);
    expect((await s.work(s.owner)).filter((item) => item.kind === 'pit.open')).toHaveLength(1);
    const which = question((await b.register({ year: 2026 })).issues[0]!);
    const { options } = which.params as { options: { value: string; label: string }[] };
    expect(options.map((item) => item.label)).toEqual([
      'Versiunea 1, cu pierdere de 15.000,00 lei',
      'Versiunea 2, cu pierdere de 19.000,00 lei',
    ]);
    const version = (index: number) =>
      b.answer(which.kind, which.subject, which.params, { value: options[index]!.value });
    await version(1);
    expect(await losses()).toEqual([true, [], '19000.00']);
    // The newest version was chosen: another number for that day can only correct it.
    await file('INTERNT-13');
    expect(await losses()).toEqual([true, [], '19000.00']);
    // Not the newest: what was said of one number says nothing of the next.
    await version(0);
    expect(await losses()).toEqual([false, ['PIT_FILED_VERSION'], '15000.00']);
    const next = question((await b.register({ year: 2026 })).issues[0]!);
    expect(next.subject.id).toBe('D212/2025/INTERNT-13');
    await b.answer(next.kind, next.subject, next.params, { value: options[0]!.value });
    expect(await losses()).toEqual([true, [], '15000.00']);
    // The year itself says what it leaves out, and asks for no rectifying return.
    const own = await b.register();
    expect(own.final).toBe(true);
    expect(codes(own)).toEqual(['PIT_FILED_ADJUSTED']);
    expect(own.issues[0]!.message).not.toContain('rectificativ');
    const given = await b.register({ adjustments: adjustments('5000.00') });
    expect(codes(given)).toEqual([]);
    // Another filing, on another day, is the version that stood then.
    await file('INTERNT-20', '2026-01-18');
    expect(await losses()).toEqual([true, [], '19000.00']);
    // The books change: the person says which loss holds.
    await b.byHolder('612', '700.00', '2025-05-10');
    const changed = await b.register({ year: 2026 });
    expect(changed.final).toBe(false);
    expect(changed.issues).toEqual([
      expect.objectContaining({
        code: 'PIT_FILED_DIFFERS',
        severity: 'block',
        details: {
          year: 2025,
          filed: { net: '0.00', loss: '19000.00' },
          computed: { net: '0.00', loss: '19700.00' },
          // What each carries to the next year, by year of loss.
          carried: {
            filed: [{ year: 2025, amount: '19000.00' }],
            computed: [{ year: 2025, amount: '19700.00' }],
          },
          question: {
            kind: 'pit.losses',
            subject: { kind: 'sourceYear', id: `2025/${b.sourceId}` },
            params: { name: 'Consultanță' },
          },
        },
      }),
    ]);
    const chosen = {
      openingLosses: [
        { sourceId: b.sourceId, year: 2025, amount: '19000.00', evidenceId: b.certificate },
      ],
    };
    expect(await losses(chosen)).toEqual([true, [], '19000.00']);
    expect(codes(await b.register())).toEqual(['PIT_FILED_DIFFERS']);
    // Stated as a fact, it is what the return filed says or a rectifying return says otherwise.
    const state = (amount: string) =>
      b.answer(
        'pit.losses',
        { kind: 'sourceYear', id: `2025/${b.sourceId}` },
        {},
        { losses: [{ year: 2025, amount }], evidenceId: b.certificate },
      );
    const refused = await s.refused(state('19700.00'));
    expect(refused?.code).toBe('PIT_LOSS_CONTRADICTED');
    expect(refused?.message).toContain('19.000,00 lei din 2025');
    await state('19000.00');
    expect(await losses()).toEqual([true, [], '19000.00']);
    // A return filed afterwards with another loss contradicts what was stated before it.
    await prepare('4000.00');
    await file('INTERNT-30', '2026-01-19');
    expect(await losses()).toEqual([false, ['PIT_LOSS_CONTRADICTED'], '19000.00']);
  });

  test('a D212 is the same from the year’s stated facts as from the options', async () => {
    const b = await start(2025);
    const { s } = b;
    await b.bank(2025, [{ date: '2025-02-01', amount: '120000.00', text: 'Incasari' }]);
    await b.line('120000.00', ['704', '120000.00']);
    await s.invoke(s.owner, 'parties.recordCnp', { partyId: b.holder, cnp: '1781105170030' });
    const holder = { lastName: 'Popescu', firstName: 'Ion', address: 'Str. Zorilor 1' };
    const company = { kind: 'company', id: 'company' };
    await b.answer('pit.holder', company, {}, holder);
    const evidenceId = b.certificate;
    const read = () => s.invoke<{ holder: unknown }>(s.owner, 'pfa.holder', {});
    expect((await read()).holder).toMatchObject({ partyId: null, cnpRecorded: false });
    expect(
      (await s.refused(b.answer('pit.holder', company, {}, { ...holder, partyId: b.sourceId })))
        ?.code,
    ).toBe('PIT_HOLDER_PARTY');
    await b.answer('pit.holder', company, {}, { ...holder, partyId: b.holder });
    expect(await read()).toEqual({
      form: 'pfa',
      holder: { partyId: b.holder, lastName: 'Popescu', firstName: 'Ion', cnpRecorded: true },
      members: [],
    } as never);

    const adjustment = {
      sourceId: b.sourceId,
      kind: 'in_kind',
      amount: '2000.00',
      description: 'Servicii primite în natură',
      evidenceId,
    };
    const rent = {
      kind: 'rent',
      amount: '30000.00',
      cassWithheld: '0',
      taxSettled: true,
      description: 'Chirie apartament',
      evidenceId,
    };
    const eurAnnualRate = { rate: '5.0400', evidenceId };
    const register = {
      eurAnnualRate,
      casIncome: '100000.00',
      adjustments: [adjustment],
      declaredIncome: [rent],
      openingLosses: [{ sourceId: b.sourceId, year: 2024, amount: '10000.00', evidenceId }],
    };
    const prepare = (options: Record<string, unknown> = {}) =>
      s.invoke<Id & { xmlHash: string }>(s.owner, 'declarations.prepare', {
        kind: 'D212',
        period: '2025',
        options: { holderPartyId: b.holder, ...options },
      });
    const xml = async (artifact: { xmlHash: string }) =>
      new TextDecoder().decode(await s.objects.get(s.company.id, artifact.xmlHash));
    const before = await xml(await prepare());
    const passed = await prepare({ register });
    const read2025 = await b.register(register);

    const year = { kind: 'year', id: '2025' };
    const losses = { kind: 'sourceYear', id: `2024/${b.sourceId}` };
    await b.answer('pit.eurRate', year, {}, eurAnnualRate);
    await b.answer('pit.adjustments', year, {}, { items: [adjustment] });
    await b.answer('pit.income', year, {}, { declared: [rent] });
    await b.answer('pit.choices', year, {}, { casIncome: '100000.00' });
    const lost = (amount: string) => ({ losses: [{ year: 2024, amount }], evidenceId });
    await b.answer('pit.losses', losses, {}, lost('9000.00'));
    await b.answer('pit.losses', losses, {}, lost('10000.00'));
    const stored = await prepare();
    expect(await xml(stored)).toBe(await xml(passed));
    expect(await xml(stored)).not.toBe(before);
    expect(await b.register()).toEqual(read2025);
    // What the caller gives comes first.
    const { sources } = await b.register({
      openingLosses: [{ sourceId: b.sourceId, year: 2024, amount: '1.00', evidenceId }],
    });
    expect(sources[0]!.losses.available).toBe('1.00');

    // Every answer is kept: the last is in force.
    const facts = await s.invoke<{ items: { kind: string; value: unknown; versions: number }[] }>(
      s.owner,
      'pfa.facts',
      { year: 2024 },
    );
    expect(facts.items).toEqual([
      expect.objectContaining({
        kind: 'pit.losses',
        subject: losses,
        sourceId: b.sourceId,
        partyId: null,
        value: lost('10000.00'),
        versions: 2,
      }),
    ]);
    const stale = async () =>
      (
        await s.invoke<{ preview: { findings: Issue[] } }>(
          s.owner,
          'declarations.authorize.request',
          { artifactId: stored.id },
        )
      ).preview.findings.some((item) => item.code === 'STALE');
    // A fact of the next year does not reach this return; a changed one of its own does.
    await b.answer('pit.eurRate', { kind: 'year', id: '2026' }, {}, eurAnnualRate);
    expect(await stale()).toBe(false);
    await b.answer('pit.choices', year, {}, { casIncome: '105000.00' });
    expect(await stale()).toBe(true);

    // What does not fit is refused.
    for (const [kind, subject, value, code] of [
      [
        'pit.norm',
        { kind: 'sourceYear', id: `2025/${b.holder}` },
        { norm: '1', evidenceId },
        'INCOME_SOURCE',
      ],
      ['pit.eurRate', { kind: 'year', id: '25' }, eurAnnualRate, 'QUESTION_SUBJECT'],
      [
        'pit.losses',
        losses,
        { losses: [{ year: 2025, amount: '1' }], evidenceId },
        'PIT_LOSS_YEAR',
      ],
    ] as const)
      expect([kind, (await s.refused(b.answer(kind, subject, {}, value)))?.code]).toEqual([
        kind,
        code,
      ]);
  });

  test('an unexplained settlement of an earlier year blocks its loss too', async () => {
    const b = await start(2025);
    const booked = await b.s.book('invoices.recognize', {
      documentId: await b.invoice({
        number: 'C',
        date: '2025-04-01',
        rate: '19',
        net: '100.00',
        tax: '19.00',
        gross: '119.00',
      }),
      account: '628',
    });
    await b.s.book('ledger.general', {
      date: '2025-05-01',
      purpose: 'general',
      reference: 'CP-1',
      description: 'Compensare GEORGESCU ELENA',
      evidenceId: b.certificate,
      lines: [
        { account: '401', side: 'D', amount: '119.00', openItem: opened(booked) },
        { account: '7588', side: 'C', amount: '119.00' },
      ],
    });
    await b.s.invoke(b.s.owner, 'years.create', {
      kind: 'financial',
      label: '2026',
      from: '2026-01-01',
      to: '2026-12-31',
    });
    const register = await b.register();
    expect(codes(register)).toEqual(['PIT_NONCASH_SETTLEMENT']);
    expect(register.issues[0]!.message).not.toContain('GEORGESCU');
    expect(codes(await b.register({ year: 2026 }))).toEqual(['PIT_PRIOR_YEAR']);
    // Nothing of 2025 is listed, so the year after says what it waits for.
    const waiting = (await b.s.work(b.s.owner)).filter((item) => item.kind === 'pit.open');
    expect(waiting.map((item) => (item.details as { code: string }).code)).toEqual([
      'PIT_PRIOR_YEAR',
    ]);
  });

  test('a passenger car of 2025 depreciates within 1,500 lei a month', async () => {
    const b = await start(2025);
    const documentId = await b.invoice({
      number: 'AUTO',
      date: '2025-01-05',
      rate: '19',
      net: '100000.00',
      tax: '19000.00',
      gross: '119000.00',
    });
    await b.s.book('invoices.recognize', { documentId, account: '2133', vehicle: 'CJ-12-ABC' });
    const asset = await b.card('2133', '119000.00', {
      documentId,
      catalogCode: '2.3.2.1.1',
      lifeMonths: 48,
      fiscalLifeMonths: 48,
    });
    await b.s.invoke(b.s.owner, 'assets.recordFiscal', {
      assetId: asset.id,
      method: 'linear',
      value: '119000.00',
      m1: true,
      evidenceId: b.certificate,
    });
    const register = await b.register();
    expect(register.final).toBe(true);
    expect(codes(register)).toEqual(['PIT_CAR_LIMIT']);
    expect(deductible(register)).toBe('16500.00');
  });

  test('a measuring device on the accelerated method keeps its deduction and asks what it is', async () => {
    const b = await start(2025);
    const documentId = await b.invoice({
      number: 'APARAT',
      date: '2025-01-05',
      rate: '19',
      net: '10000.00',
      tax: '1900.00',
      gross: '11900.00',
    });
    await b.s.book('invoices.recognize', { documentId, account: '2132' });
    const asset = await b.card('2132', '11900.00', {
      documentId,
      depreciationAccount: '2813',
      catalogCode: '2.2.1',
      lifeMonths: 60,
      fiscalLifeMonths: 60,
    });
    await b.s.invoke(b.s.owner, 'assets.recordFiscal', {
      assetId: asset.id,
      method: 'accelerated',
      firstYearPercent: '50',
      value: '11900.00',
      m1: false,
      evidenceId: b.certificate,
    });
    const register = await b.register();
    expect(register.issues).toEqual([
      expect.objectContaining({ code: 'FISCAL_METHOD_EQUIPMENT', severity: 'ack' }),
    ]);
    // Half of 11.900 lei in the first year of use, for its 11 months of 2025, in whole lei.
    expect(deductible(register)).toBe('5454.00');
    // Nothing in single-entry books asks for the confirmation, so whoever authorizes the return
    // reads it; it stops nothing.
    await b.s.invoke(b.s.owner, 'parties.recordCnp', { partyId: b.holder, cnp: '1781105170030' });
    await b.answer(
      'pit.holder',
      { kind: 'company', id: 'company' },
      {},
      { lastName: 'Popescu', firstName: 'Ion', address: 'Str. Zorilor 1' },
    );
    const { id: artifactId } = await b.s.invoke<Id>(b.s.owner, 'declarations.prepare', {
      kind: 'D212',
      period: '2025',
      options: { holderPartyId: b.holder },
    });
    const { preview } = await b.s.invoke<{ preview: { findings: Issue[]; notices?: Issue[] } }>(
      b.s.owner,
      'declarations.authorize.request',
      { artifactId },
    );
    expect(preview.findings.map((item) => item.code)).toEqual(['NOT_VALIDATED']);
    // What the preparation found comes first, then what nobody stated about the year.
    expect(preview.notices?.[0]).toEqual({
      code: 'FISCAL_METHOD_EQUIPMENT',
      message: register.issues[0]!.message,
    } as Issue);
    expect(preview.notices?.slice(1).map((item) => item.code)).toEqual([
      'D212_UNSTATED',
      'D212_UNSTATED',
      'D212_UNSTATED',
    ]);
  });

  test('a prepared D212 goes stale with an answer, and one filed is compared with the books', async () => {
    const b = await start(2025);
    const { s } = b;
    await b.bank(2025, [
      { date: '2025-02-01', amount: '120000.00', text: 'Incasari' },
      { date: '2025-04-10', amount: '-11900.00', text: 'A' },
    ]);
    await b.line('120000.00', ['704', '120000.00']);
    const booked = await s.book('invoices.recognize', {
      documentId: await b.invoice({
        number: 'A',
        date: '2025-04-01',
        rate: '19',
        net: '10000.00',
        tax: '1900.00',
        gross: '11900.00',
      }),
      account: '6022',
      vehicle: 'CJ-11-AAA',
    });
    await b.settle('-11900.00', opened(booked));
    const use = (value: Record<string, unknown>) =>
      b.answer('vehicle.use', { kind: 'vehicle', id: 'CJ-11-AAA' }, {}, value);
    await use({ use: 'business_only', from: '2025-01-01', logEvidenceId: b.certificate });
    await s.invoke(s.owner, 'parties.recordCnp', { partyId: b.holder, cnp: '1781105170030' });
    const holder = (address: string) =>
      b.answer(
        'pit.holder',
        { kind: 'company', id: 'company' },
        {},
        { lastName: 'Popescu', firstName: 'Ion', address },
      );
    await holder('Str. Zorilor 1');
    const prepare = () =>
      s.invoke<Id>(s.owner, 'declarations.prepare', {
        kind: 'D212',
        period: '2025',
        options: { holderPartyId: b.holder },
      });
    const findings = async (artifactId: string) =>
      (
        await s.invoke<{ preview: { findings: Issue[] } }>(
          s.owner,
          'declarations.authorize.request',
          { artifactId },
        )
      ).preview.findings.map((item) => item.code);
    const first = (await prepare()).id;
    expect(await findings(first)).toEqual(['NOT_VALIDATED']);
    await holder('Str. Zorilor 2');
    expect(await findings(first)).toEqual(['NOT_VALIDATED', 'STALE']);
    const second = (await prepare()).id;
    // Filed through ANAF's form, as the person records it.
    await b.answer(
      'obligation.filed',
      { kind: 'obligation', id: 'D212/2025' },
      { kind: 'D212', period: '2025' },
      { registrationNumber: 'INTERNT-1', submittedOn: '2026-01-15', evidenceId: b.certificate },
    );
    expect(codes(await b.register())).toEqual([]);
    await use({ use: 'mixed', from: '2025-01-01' });
    expect(await findings(second)).toEqual(['NOT_VALIDATED', 'STALE']);
    const changed = await b.register();
    expect(changed.final).toBe(true);
    expect(net(changed)).toBe('114050.00');
    expect(changed.issues).toEqual([
      expect.objectContaining({
        code: 'PIT_FILED_DIFFERS',
        severity: 'info',
        details: {
          year: 2025,
          filed: { net: '108100.00', loss: '0.00' },
          computed: { net: '114050.00', loss: '0.00' },
        },
      }),
    ]);
    // Said again by the year that carries it.
    await s.invoke(s.owner, 'years.create', {
      kind: 'financial',
      label: '2026',
      from: '2026-01-01',
      to: '2026-12-31',
    });
    expect(codes(await b.register({ year: 2026 }))).toEqual(['PIT_FILED_DIFFERS']);
  });
});

describe('What a filed D212 carries to the next years', () => {
  type Year = { year: number; from: string };
  /** Books of 2025 and 2026: a net income of 10,000 lei, then one of 100,000. */
  async function twoYears() {
    const b = await start(2025);
    const { s } = b;
    await s.invoke(s.owner, 'years.create', {
      kind: 'financial',
      label: '2026',
      from: '2026-01-01',
      to: '2026-12-31',
    } satisfies Partial<Year> & Record<string, unknown>);
    await b.bank(2025, [{ date: '2025-02-01', amount: '10000.00', text: 'Incasari' }]);
    await b.line('10000.00', ['704', '10000.00']);
    await b.bank(2026, [{ date: '2026-02-01', amount: '100000.00', text: 'Incasari' }], 10_000);
    await b.line('100000.00', ['704', '100000.00']);
    await s.invoke(s.owner, 'parties.recordCnp', { partyId: b.holder, cnp: '1781105170030' });
    await b.answer(
      'pit.holder',
      { kind: 'company', id: 'company' },
      {},
      { lastName: 'Popescu', firstName: 'Ion', address: 'Str. Zorilor 1' },
    );
    const evidenceId = b.certificate;
    let filings = 0;
    return {
      ...b,
      evidenceId,
      prepare: (options: Record<string, unknown> = {}) =>
        s.invoke<Id>(s.owner, 'declarations.prepare', {
          kind: 'D212',
          period: '2025',
          options: { holderPartyId: b.holder, ...options },
        }),
      given: (amount: string) => ({
        register: { openingLosses: [{ sourceId: b.sourceId, year: 2024, amount, evidenceId }] },
      }),
      file: () =>
        b.answer(
          'obligation.filed',
          { kind: 'obligation', id: 'D212/2025' },
          { kind: 'D212', period: '2025' },
          {
            registrationNumber: `INTERNT-${++filings}`,
            submittedOn: `2026-01-${10 + filings}`,
            evidenceId,
          },
        ),
      state: (at: number, ...losses: [year: number, amount: string][]) =>
        b.answer(
          'pit.losses',
          { kind: 'sourceYear', id: `${at}/${b.sourceId}` },
          {},
          { losses: losses.map(([year, amount]) => ({ year, amount })), evidenceId },
        ),
      async next(input: Record<string, unknown> = {}) {
        const read = (await b.register({ year: 2026, ...input })) as Register & {
          tax: { total: string };
        };
        const blocks = read.issues.filter((issue) => issue.severity === 'block');
        return [read.sources[0]!.losses.available, read.tax.total, blocks.map((i) => i.code)];
      },
    };
  }

  test('a loss given to the return of 2025 is recovered in 2026 without being given again', async () => {
    const b = await twoYears();
    await b.prepare(b.given('40000.00'));
    await b.file();
    expect(await b.next()).toEqual(['33000.00', '3270.00', []]);
    // Given for 2026 as it was for 2025, it is the same; otherwise both figures are named.
    const again = (amount: string) => b.given(amount).register;
    expect(await b.next(again('40000.00'))).toEqual(['33000.00', '3270.00', []]);
    expect(await b.next(again('60000.00'))).toEqual(['33000.00', '3270.00', ['PIT_FILED_DIFFERS']]);
    const { issues } = await b.register({ year: 2026, ...again('60000.00') });
    const [differs] = issues.filter((issue) => issue.code === 'PIT_FILED_DIFFERS');
    expect(differs!.message).toContain('33.000,00 lei din 2024');
    expect(differs!.message).toContain('53.000,00 lei din 2024');
    expect(differs!.details).toMatchObject({
      carried: {
        filed: [{ year: 2024, amount: '33000.00' }],
        computed: [{ year: 2024, amount: '53000.00' }],
      },
      question: { kind: 'pit.losses', subject: { id: `2025/${b.sourceId}` } },
    });
  });

  test('a loss stated again for the year before a filed return is refused; a rectifying return changes it', async () => {
    const b = await twoYears();
    await b.state(2024, [2024, '40000.00']);
    await b.prepare();
    await b.file();
    expect(await b.next()).toEqual(['33000.00', '3270.00', []]);
    const refused = await b.s.refused(b.state(2024, [2024, '60000.00']));
    expect(refused?.code).toBe('PIT_LOSS_CONTRADICTED');
    expect(refused?.message).toContain('33.000,00 lei din 2024');
    expect(refused?.message).toContain('53.000,00 lei din 2024');
    expect(refused?.message).toContain('declarație rectificativă pentru 2025');
    expect(await b.next()).toEqual(['33000.00', '3270.00', []]);
    // The same loss again changes nothing the return carries.
    await b.state(2024, [2024, '40000.00']);
    // Out of it: the rectifying return is given the right loss and filed, then the fact follows.
    await b.prepare(b.given('60000.00'));
    await b.file();
    expect(await b.next()).toEqual(['53000.00', '1270.00', ['PIT_FILED_DIFFERS']]);
    await b.state(2024, [2024, '60000.00']);
    expect(await b.next()).toEqual(['53000.00', '1270.00', []]);
  });

  test('a loss is stated, or refused, without a rule of the year: the filed return holds what it needs', async () => {
    const b = await twoYears();
    await b.state(2024, [2024, '40000.00']);
    await b.prepare();
    await b.file();
    const read: string[] = [];
    const missing = spyOn(RuleContext.prototype, 'param').mockImplementation((key, axis, date) => {
      read.push(key);
      throw new RuleGapError({ key, axis, date, scope: {}, reason: 'NO_VERSION' });
    });
    try {
      const refused = await b.s.refused(b.state(2024, [2024, '60000.00']));
      expect(refused?.code).toBe('PIT_LOSS_CONTRADICTED');
      expect(refused?.message).toContain('33.000,00 lei din 2024');
      expect(refused?.message).toContain('53.000,00 lei din 2024');
      await b.state(2024, [2024, '40000.00']);
      // A loss of a year the return does not reach.
      await b.state(2026, [2026, '500.00']);
      expect(read).toEqual([]);
    } finally {
      missing.mockRestore();
    }
    expect(await b.next()).toEqual(['33000.00', '3270.00', []]);
  });

  test('a loss of before a year the books hold but nobody filed is taken, though that year has no rules', async () => {
    const b = await start(2024, {}, undefined, '2026-01-20');
    const { s, certificate: evidenceId } = b;
    for (const year of [2025, 2026])
      await s.invoke(s.owner, 'years.create', {
        kind: 'financial',
        label: String(year),
        from: `${year}-01-01`,
        to: `${year}-12-31`,
      });
    await s.invoke(s.owner, 'parties.recordCnp', { partyId: b.holder, cnp: '1781105170030' });
    const state = (amount: string) =>
      b.answer(
        'pit.losses',
        { kind: 'sourceYear', id: `2023/${b.sourceId}` },
        {},
        { losses: [{ year: 2023, amount }], evidenceId },
      );
    await s.invoke(s.owner, 'declarations.prepare', {
      kind: 'D212',
      period: '2025',
      options: {
        holderPartyId: b.holder,
        // The return was told what 2024 left to recover.
        register: {
          openingLosses: [{ sourceId: b.sourceId, year: 2024, amount: '40000.00', evidenceId }],
        },
        taxpayer: { lastName: 'Popescu', firstName: 'Ion', address: 'Str. Zorilor 1' },
      },
    });
    await b.answer(
      'obligation.filed',
      { kind: 'obligation', id: 'D212/2025' },
      { kind: 'D212', period: '2025' },
      { registrationNumber: 'I-1', submittedOn: '2026-01-10', evidenceId },
    );
    const next = async () => {
      const read = await b.register({ year: 2026 });
      const blocks = read.issues.filter((issue) => issue.severity === 'block');
      return [read.sources[0]!.losses.available, blocks.map((issue) => issue.code)];
    };
    expect(await next()).toEqual(['40000.00', []]);
    await state('60000.00');
    expect(await next()).toEqual(['40000.00', []]);
  });

  test('a loss stated again before the return was recorded as filed blocks the next year', async () => {
    const b = await twoYears();
    await b.state(2024, [2024, '40000.00']);
    await b.prepare();
    await b.state(2024, [2024, '60000.00']);
    await b.file();
    expect(await b.next()).toEqual(['33000.00', '3270.00', ['PIT_FILED_DIFFERS']]);
    const items = (await b.s.work(b.s.owner)).filter((item) => item.kind === 'pit.open');
    expect(items.map((item) => (item.details as { code: string }).code)).toContain(
      'PIT_FILED_DIFFERS',
    );
    // What the return says is confirmed by year of loss.
    await b.state(2025, [2024, '33000.00']);
    expect(await b.next()).toEqual(['33000.00', '3270.00', []]);
    expect((await b.s.work(b.s.owner)).filter((item) => item.kind === 'pit.open')).toEqual([]);
  });

  test('a return goes stale from the facts it reads, and an answer that there is none ends its notice', async () => {
    const b = await twoYears();
    const { id: artifactId } = await b.prepare();
    const preview = async () =>
      (
        await b.s.invoke<{
          preview: {
            findings: Issue[];
            notices?: { code: string; details: { question: { kind: string } } }[];
          };
        }>(b.s.owner, 'declarations.authorize.request', { artifactId })
      ).preview;
    const stale = async () =>
      (await preview()).findings.some((finding) => finding.code === 'STALE');
    const unstated = async () =>
      (await preview()).notices?.map((notice) => notice.details.question.kind);
    expect(await unstated()).toEqual(['pit.income', 'pit.adjustments', 'pit.choices']);
    const year = (of: number) => ({ kind: 'year', id: String(of) });
    const rate = { rate: '4.9465', evidenceId: b.evidenceId };
    await b.answer('pit.eurRate', year(2023), {}, rate);
    await b.answer('pit.eurRate', year(2024), {}, rate);
    expect(await stale()).toBe(false);
    // Nobody had other income, adjustments or choices: the return is the same, and says so.
    await b.answer('pit.income', year(2025), {}, { declared: [] });
    await b.answer('pit.adjustments', year(2025), {}, { items: [] });
    expect(await unstated()).toEqual(['pit.choices']);
    await b.answer('pit.choices', year(2025), {}, {});
    expect(await unstated()).toBeUndefined();
    expect(await stale()).toBe(false);
    await b.state(2024, [2024, '1000.00']);
    expect(await stale()).toBe(true);
  });

  test('a loss whose years ran out, or whose source closed, is said', async () => {
    const b = await twoYears();
    const notes = async (input: Record<string, unknown>) =>
      (await b.register(input)).issues
        .filter((issue) => issue.code.startsWith('PIT_LOSS_'))
        .map((issue) => [issue.code, issue.severity, issue.message]);
    const old = {
      openingLosses: [
        { sourceId: b.sourceId, year: 2018, amount: '40000.00', evidenceId: b.evidenceId },
      ],
    };
    expect(await notes(old)).toEqual([
      ['PIT_LOSS_EXPIRED', 'info', expect.stringContaining('33.000,00 lei din 2018')],
    ]);
    expect(await notes(b.given('5000.00').register)).toEqual([]);
    await b.s.invoke(b.s.owner, 'pfa.sources.record', {
      sourceId: b.sourceId,
      effectiveFrom: '2025-11-01',
      name: 'Consultanță',
      caen: '7022',
      place: 'Cluj-Napoca',
      county: 'CJ',
      authorization: { number: 'F12/345', date: '2024-12-20' },
      startedOn: '2025-01-01',
      endedOn: '2025-11-30',
      liberal: false,
      method: 'sistem_real',
      realBasis: 'required',
      evidenceId: b.evidenceId,
    });
    expect(await notes(b.given('40000.00').register)).toEqual([
      ['PIT_LOSS_SOURCE_CLOSED', 'info', expect.stringContaining('33.000,00 lei din 2024')],
    ]);
  });

  test('what the holder said of themselves is withheld from who may not read it, with what is due on it', async () => {
    const b = await twoYears();
    const { s, evidenceId } = b;
    const cnp = '1781105170030';
    const year = { kind: 'year', id: '2025' };
    const rent = {
      kind: 'rent',
      amount: '30000.00',
      cassWithheld: '101.00',
      taxSettled: true,
      description: `Chirie ${cnp}`,
      evidenceId,
    };
    await b.answer('pit.income', year, {}, { declared: [rent] });
    await b.answer(
      'pit.adjustments',
      year,
      {},
      {
        items: [
          {
            sourceId: b.sourceId,
            kind: 'in_kind',
            amount: '200.00',
            description: `Primit de la ${cnp}`,
            evidenceId,
          },
        ],
      },
    );
    await b.prepare();
    const agent = async (...scopes: string[]) => {
      const { token } = await s.invoke<{ token: string }>(s.owner, 'agents.issue', {
        name: 'Asistent',
        scopes,
        expiresAt: s.expiresIn(7),
      });
      return s.engine.agents.authenticate(token, s.company.id);
    };
    const reader = await agent('pfa.fiscalRegister', 'pfa.facts', 'declarations.list');
    type Read = Register & {
      declared: unknown[];
      redacted?: true;
      tax: { total: string };
      contributions: {
        cumulated: string | null;
        cas: { due: string };
        cass: { due: string; cumulated: string | null };
        cassOther: Record<string, unknown> | null;
      };
    };
    const register = (actor: Actor) => s.invoke<Read>(actor, 'pfa.fiscalRegister', { year: 2025 });
    const summary = async (actor: Actor) => {
      const [artifact] = await s.list<{ steps: { state: string; detail: string }[] }>(
        actor,
        'declarations.list',
      );
      return JSON.parse(artifact!.steps[0]!.detail) as Record<string, unknown>;
    };
    const full = await register(s.owner);
    expect(full.declared).toHaveLength(1);
    expect(JSON.stringify(full)).not.toContain(cnp);
    expect(full.contributions.cassOther).toMatchObject({
      cumulated: '30000.00',
      due: '2430.00',
      withheld: '101.00',
      plus: '2329.00',
    });
    const declared = await summary(s.owner);
    expect(declared).toMatchObject({
      cassOther: '2430.00',
      cassOtherWithheld: '101.00',
      cassOtherToPay: '2329.00',
    });
    for (const actor of [reader, s.viewer]) {
      const shown = await register(actor);
      const text = JSON.stringify([shown, await summary(actor)]);
      for (const secret of [cnp, '30000.00', '101.00', '2329.00', 'Chirie'])
        expect([secret, text.includes(secret)]).toEqual([secret, false]);
      // The figures the rent enters could give it away; the business's own stay.
      expect(shown).toMatchObject({ declared: [], redacted: true, tax: { total: null } });
      expect(shown.contributions).toMatchObject({ cassOther: null, cass: { due: null } });
      expect(await summary(actor)).toMatchObject({
        net: declared.net,
        ...Object.fromEntries(['tax', 'cas', 'cass', 'cassOther'].map((key) => [key, null])),
        redacted: true,
      });
      const facts = await s.invoke<{ items: { kind: string; value: unknown }[] }>(
        actor,
        'pfa.facts',
        { year: 2025 },
      );
      expect(JSON.stringify(facts)).not.toContain(cnp);
      expect(facts.items.find((item) => item.kind === 'pit.income')!.value).toBeNull();
      expect(facts.items.find((item) => item.kind === 'pit.adjustments')!.value).toMatchObject({
        items: [{ amount: '200.00' }],
      });
    }
    // Other activities and rights, with the holder's salaries: neither the amounts nor the status.
    await b.answer(
      'pit.income',
      year,
      {},
      {
        declared: [{ ...rent, kind: 'intellectual_property', amount: '7777.00' }],
        activities: { amount: '3333.00', evidenceId },
        status: { salaries: true, pension: false },
      },
    );
    expect((await register(s.owner)).contributions.cumulated).toBe('13533.00');
    const shown = await register(reader);
    expect(shown.contributions).toMatchObject({ cumulated: null, cass: { cumulated: null } });
    // The ids and hashes are random digits, which may spell an amount.
    expect(withoutRandomIds(shown)).not.toMatch(/7777|3333|13533|venituri din salarii/);
  });

  test('what stated facts leave blocked is on the worklist', async () => {
    const b = await twoYears();
    const { s, evidenceId } = b;
    const waiting = async () =>
      (await s.work(s.owner))
        .filter((item) => item.kind === 'pit.open')
        .map((item) => [(item.details as { code: string }).code, item.subject.id]);
    expect(await waiting()).toEqual([]);
    const income = (status?: Record<string, boolean>) =>
      b.answer(
        'pit.income',
        { kind: 'year', id: '2026' },
        {},
        {
          declared: [
            {
              kind: 'intellectual_property',
              amount: '5000.00',
              cassWithheld: '0',
              taxSettled: true,
              description: 'Drepturi de autor',
              evidenceId,
            },
          ],
          ...(status ? { status } : {}),
        },
      );
    await income();
    expect(await waiting()).toEqual([['PIT_IP_STATUS', '2026']]);
    await income({ salaries: false, pension: false });
    expect(await waiting()).toEqual([]);
    // A loss stated before the return that says otherwise was filed.
    await b.state(2025, [2024, '1.00']);
    await b.prepare(b.given('40000.00'));
    await b.file();
    expect(await waiting()).toEqual([['PIT_LOSS_CONTRADICTED', `2025/${b.sourceId}`]]);
  });
});

test('a norm set in a month whose minimum wage is not held is checked on the wage a person states', async () => {
  const b = await start(2025, {}, { method: 'norma' });
  const { s, certificate: evidenceId } = b;
  const state = (more: Record<string, unknown>) =>
    b.answer(
      'pit.norm',
      { kind: 'sourceYear', id: `2025/${b.sourceId}` },
      {},
      { norm: '44000.00', evidenceId, ...more },
    );
  const blocks = async () =>
    (await b.register()).issues.filter((issue) => issue.severity === 'block');
  const waiting = async () =>
    (await s.work(s.owner))
      // The year that runs asks for its own norm.
      .filter((item) => item.kind === 'pit.open' && item.period === '2025')
      .map((item) => (item.details as { code: string }).code);
  await state({});
  expect((await blocks()).map((issue) => issue.code)).toEqual(['PIT_NORM_SET_DATE']);
  expect(await waiting()).toEqual(['PIT_NORM_SET_DATE']);
  await state({ setOn: '2024-12-16' });
  const [wage, ...others] = await blocks();
  expect(others).toEqual([]);
  expect(wage!.code).toBe('PIT_NORM_WAGE');
  expect(wage!.message).toContain('16.12.2024');
  expect(wage!.message).not.toMatch(/NO_VERSION|ro\.payroll/);
  expect(question(wage!)).toMatchObject({ kind: 'pit.norm', params: { name: 'Consultanță' } });
  expect(await waiting()).toEqual(['PIT_NORM_WAGE']);
  // 12 wages of 3,700 lei are 44,400 lei.
  const minimumWage = { amount: '3700.00', evidenceId };
  await state({ setOn: '2024-12-16', minimumWage });
  expect((await blocks()).map((issue) => issue.code)).toEqual(['PIT_NORM_FLOOR']);
  expect(await waiting()).toEqual(['PIT_NORM_FLOOR']);
  await state({ setOn: '2024-12-16', minimumWage, norm: '44400.00' });
  expect(await blocks()).toEqual([]);
  // A month the engine holds is not taken from the answer: 12 wages of 4,050 lei are 48,600 lei.
  await state({ setOn: '2025-01-10', minimumWage, norm: '44400.00' });
  expect((await blocks()).map((issue) => issue.code)).toEqual(['PIT_NORM_FLOOR']);
});

describe('What a reader without personal data can work out', () => {
  const period = { kind: 'year', id: '2025' };
  /** A PFA with a net income of 90,000 lei in its books, and what its holder stated. */
  async function holder(income: unknown, choices: unknown, prepared: boolean) {
    const b = await start(2025);
    const { s, certificate: evidenceId } = b;
    await b.bank(2025, [{ date: '2025-02-01', amount: '90000.00', text: 'Incasari' }]);
    await b.line('90000.00', ['704', '90000.00']);
    await s.invoke(s.owner, 'parties.recordCnp', { partyId: b.holder, cnp: '1781105170030' });
    await b.answer(
      'pit.holder',
      { kind: 'company', id: 'company' },
      {},
      { lastName: 'Popescu', firstName: 'Ion', address: 'Str. Zorilor 1' },
    );
    const cited = JSON.parse(
      JSON.stringify(income ?? null).replaceAll('"doc"', `"${evidenceId}"`),
    ) as unknown;
    if (cited) await b.answer('pit.income', period, {}, cited);
    if (choices) await b.answer('pit.choices', period, {}, choices);
    const { token } = await s.invoke<{ token: string }>(s.owner, 'agents.issue', {
      name: 'Asistent',
      scopes: ['pfa.fiscalRegister', 'pfa.facts', 'declarations.list', 'declarations.prepare'],
      expiresAt: s.expiresIn(7),
    });
    const agent = await s.engine.agents.authenticate(token, s.company.id);
    const tried = async (supersedesId?: string) => {
      const input = {
        kind: 'D212',
        period: '2025',
        options: { holderPartyId: b.holder },
        ...(supersedesId ? { supersedesId } : {}),
      };
      try {
        return await s.invoke(agent, 'declarations.prepare', input);
      } catch (error) {
        return s.refused(Promise.reject(error));
      }
    };
    const answer = await tried();
    if (prepared)
      await s.invoke(s.owner, 'declarations.authorize.request', {
        artifactId: (answer as Id).id,
      });
    return {
      b,
      viewer: plain({ answer, read: await everything(s, s.viewer) }),
      agent: plain({ answer, read: await everything(s, agent) }),
    };
  }
  const declared = (kind: string, amount: string, cassWithheld = '0') => ({
    kind,
    amount,
    cassWithheld,
    taxSettled: true,
    description: 'Venit declarat',
    evidenceId: 'doc',
  });
  const incomes: Record<
    string,
    { states: [income: unknown, choices?: unknown][]; prepared: boolean }
  > = {
    // Below 6 minimum wages, between 6 and 12, 12 and 24, and above, some with CASS withheld.
    'rent and dividends': {
      states: [
        [{ declared: [declared('rent', '1000.00')] }],
        [{ declared: [declared('rent', '24299.00', '500.00')] }],
        [{ declared: [declared('rent', '30000.00')] }],
        [{ declared: [declared('rent', '60000.00', '7000.00')] }],
        [{ declared: [declared('dividends', '400000.00')] }],
      ],
      prepared: true,
    },
    'other activities': {
      states: ['1.00', '12345.00', '500000.00'].map((amount) => [
        { declared: [], activities: { amount, evidenceId: 'doc' } },
      ]),
      prepared: false,
    },
    'intellectual property': {
      states: [
        ['100.00', false],
        ['23456.00', false],
        ['23456.00', true],
        ['300000.00', false],
      ].map(([amount, salaries]) => [
        {
          declared: [declared('intellectual_property', amount as string)],
          status: { salaries, pension: false },
        },
      ]),
      prepared: false,
    },
    'an income chosen for CAS': {
      states: ['97200.00', '97201.00', '150000.00'].map((casIncome) => [null, { casIncome }]),
      prepared: true,
    },
  };
  for (const [name, { states, prepared }] of Object.entries(incomes))
    test(`${name}: every read is the same whatever the amount`, async () => {
      const [first, ...others] = await Promise.all(
        states.map(([income, choices]) => holder(income, choices, prepared)),
      );
      expect(first!.viewer).toContain('"redacted": true');
      for (const other of others) {
        expect(other.viewer).toBe(first!.viewer);
        expect(other.agent).toBe(first!.agent);
      }
    });

  test('the figures a stated amount enters are withheld; those of the books stay', async () => {
    const { b } = await holder(
      { declared: [], activities: { amount: '12345.00', evidenceId: 'doc' } },
      null,
      false,
    );
    const { s } = b;
    const read = (actor: Actor, more: Record<string, unknown> = {}) =>
      s.invoke<Record<string, unknown>>(actor, 'pfa.fiscalRegister', { year: 2025, ...more });
    const withheld = {
      redacted: true,
      declared: [],
      contributions: {
        cumulated: null,
        cas: { status: 'liable', base: null, due: null, deductible: null },
        cass: { cumulated: null, base: null, due: null, minimumDifference: null, deductible: null },
        cassOther: null,
      },
      tax: { recalculated: '90000.00', taxable: null, real: null, norma: '0.00', total: null },
      sources: [{ totals: { gross: '90000.00', net: '90000.00' } }],
    };
    expect(await read(s.owner)).toMatchObject({
      contributions: { cass: { base: '102345.00' } },
    });
    expect(await read(s.viewer)).toMatchObject(withheld);
    const zero = { otherIncome: { amount: '0', evidenceId: b.certificate } };
    expect(await read(s.viewer, zero)).toMatchObject(withheld);
    // An empty answer states nothing: the figures are the books' alone.
    await b.answer('pit.income', period, {}, { declared: [] });
    const shown = await read(s.viewer);
    expect(shown).toMatchObject({ contributions: { cass: { base: '90000.00' } } });
    expect(shown.redacted).toBeUndefined();
    // What the reader gives is theirs, when nothing was stated.
    expect(
      await read(s.viewer, { otherIncome: { amount: '10.00', evidenceId: b.certificate } }),
    ).toMatchObject({ contributions: { cass: { base: '90010.00' } } });
  });

  test('CASS to recover is in the summary, and a description’s CNP is not given with its file', async () => {
    const { b } = await holder({ declared: [declared('rent', '24299.00', '500.00')] }, null, true);
    const { s } = b;
    const summary = async (actor: Actor) => {
      const [artifact] = await s.list<{ steps: { detail: string }[] }>(actor, 'declarations.list');
      return JSON.parse(artifact!.steps[0]!.detail) as Record<string, unknown>;
    };
    expect(await summary(s.owner)).toMatchObject({
      cassOther: '0.00',
      cassOtherWithheld: '500.00',
      cassOtherToPay: '0.00',
      cassOtherToRecover: '500.00',
    });
    expect(await summary(s.viewer)).toMatchObject({
      cas: null,
      cass: null,
      tax: null,
      cassOther: null,
      cassOtherWithheld: null,
      cassOtherToPay: null,
      cassOtherToRecover: null,
      net: '90000.00',
      redacted: true,
    });
    const file = async (description: string) => {
      const items = [
        {
          sourceId: b.sourceId,
          kind: 'in_kind',
          amount: '200.00',
          description,
          evidenceId: b.certificate,
        },
      ];
      await b.answer('pit.adjustments', period, {}, { items });
      const facts = await s.invoke<{ items: { kind: string; evidenceId: string }[] }>(
        s.owner,
        'pfa.facts',
        { year: 2025 },
      );
      return facts.items.find((item) => item.kind === 'pit.adjustments')!.evidenceId;
    };
    const named = await file('Primit de la 1781105170030');
    expect((await s.refused(s.engine.evidence.read(s.viewer, named)))?.code).toBe('EVIDENCE_CLASS');
    expect(await s.engine.evidence.read(s.owner, named)).toBeDefined();
    const bare = await file('Primit de la un client');
    expect(await s.engine.evidence.read(s.viewer, bare)).toBeDefined();
  });
});

describe('Which version a corrected filing was', () => {
  test('the same number and date again are the version they were first recorded for', async () => {
    const b = await filedYears();
    await b.file('I-1', '2026-01-10');
    expect(await b.next()).toEqual(['33000.00', '3270.00', []]);
    await b.prepare('60000.00');
    await b.file('I-2', '2026-01-12');
    expect(await b.next()).toEqual(['53000.00', '1270.00', []]);
    await b.file('I-1', '2026-01-10');
    expect(await b.next()).toEqual(['33000.00', '3270.00', []]);
    // And forth again.
    await b.file('I-2', '2026-01-12');
    expect(await b.next()).toEqual(['53000.00', '1270.00', []]);
  });

  test('a number known with another date asks which version it is', async () => {
    const b = await filedYears();
    await b.file('I-1', '2026-01-10');
    await b.prepare('60000.00');
    await b.file('I-1', '2026-01-11');
    expect(await b.next()).toEqual(['33000.00', '3270.00', ['PIT_FILED_VERSION']]);
    const { issues } = await b.register({ year: 2026 });
    const asked = issues.find((issue) => issue.code === 'PIT_FILED_VERSION')!;
    const { params, subject } = (
      asked.details as {
        question: {
          params: { options: { value: string }[] };
          subject: { kind: string; id: string };
        };
      }
    ).question;
    await b.answer('choice', subject, params, { value: params.options[1]!.value });
    expect(await b.next()).toEqual(['53000.00', '1270.00', []]);
  });
});

/** Books of 2025 (a net income of 10,000 lei) and 2026 (100,000), with a D212 of 2025 prepared with
 * a loss of 40,000 lei of 2024, to be recorded as filed. */
async function filedYears() {
  const b = await start(2025);
  const { s, certificate: evidenceId } = b;
  await s.invoke(s.owner, 'years.create', {
    kind: 'financial',
    label: '2026',
    from: '2026-01-01',
    to: '2026-12-31',
  });
  await b.bank(2025, [{ date: '2025-02-01', amount: '10000.00', text: 'Incasari' }]);
  await b.line('10000.00', ['704', '10000.00']);
  await b.bank(2026, [{ date: '2026-02-01', amount: '100000.00', text: 'Incasari' }], 10_000);
  await b.line('100000.00', ['704', '100000.00']);
  await s.invoke(s.owner, 'parties.recordCnp', { partyId: b.holder, cnp: '1781105170030' });
  await b.answer(
    'pit.holder',
    { kind: 'company', id: 'company' },
    {},
    { lastName: 'Popescu', firstName: 'Ion', address: 'Str. Zorilor 1' },
  );
  const prepare = (amount: string) =>
    s.invoke<Id>(s.owner, 'declarations.prepare', {
      kind: 'D212',
      period: '2025',
      options: {
        holderPartyId: b.holder,
        register: { openingLosses: [{ sourceId: b.sourceId, year: 2024, amount, evidenceId }] },
      },
    });
  await prepare('40000.00');
  return {
    ...b,
    prepare,
    file: (registrationNumber: string, submittedOn: string) =>
      b.answer(
        'obligation.filed',
        { kind: 'obligation', id: 'D212/2025' },
        { kind: 'D212', period: '2025' },
        { registrationNumber, submittedOn, evidenceId },
      ),
    async next() {
      const read = (await b.register({ year: 2026 })) as Register & { tax: { total: string } };
      const blocks = read.issues.filter((issue) => issue.severity === 'block');
      return [read.sources[0]!.losses.available, read.tax.total, blocks.map((i) => i.code)];
    },
  };
}

test('a norm set after its year, or a minimum wage of zero, is not accepted', async () => {
  const b = await start(2025, {}, { method: 'norma' });
  const { s, certificate: evidenceId } = b;
  const state = (more: Record<string, unknown>) =>
    b.answer(
      'pit.norm',
      { kind: 'sourceYear', id: `2025/${b.sourceId}` },
      {},
      { norm: '48600.00', evidenceId, ...more },
    );
  const wage = (amount: string) => ({ minimumWage: { amount, evidenceId } });
  for (const amount of ['0', '0.00'])
    expect((await s.refused(state({ setOn: '2024-12-16', ...wage(amount) })))?.code).toBe(
      'VALIDATION',
    );
  const late = await s.refused(state({ setOn: '2030-12-20', ...wage('1.00') }));
  expect(late?.code).toBe('PIT_NORM_SET_DATE');
  expect(late?.message).toContain('31.12.2025');
  // Given with the call, the same.
  const register = await b.register({
    norms: [
      { sourceId: b.sourceId, norm: '48600.00', evidenceId, setOn: '2030-12-20', ...wage('1.00') },
    ],
  });
  expect(register.final).toBe(false);
  expect(codes(register)).toContain('PIT_NORM_SET_DATE');
  await state({ setOn: '2025-12-31' });
  expect((await b.register()).issues.filter((issue) => issue.severity === 'block')).toEqual([]);
});
