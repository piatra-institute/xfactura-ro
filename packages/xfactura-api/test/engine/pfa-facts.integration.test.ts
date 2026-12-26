import { afterAll, describe, expect, test } from 'bun:test';
import type { Actor } from '../../source/engine/kernel/commands';
import type { ProposalView } from '../../source/engine/kernel/views';
import { iban } from './fixtures/bank';
import { invoiceXml, type XmlInput } from './fixtures/invoice';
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
) {
  const s = await scenario({
    year,
    cui: '18547290',
    clock: () => Date.parse(`${year + 1}-01-20T10:00:00Z`),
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
    nonCash: [{ label: 'Decont de cheltuieli, 2026-03-10', amount: '-1000.00' }],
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
      'Versiunea 1, cu pierdere de 15000.00 lei',
      'Versiunea 2, cu pierdere de 19000.00 lei',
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
