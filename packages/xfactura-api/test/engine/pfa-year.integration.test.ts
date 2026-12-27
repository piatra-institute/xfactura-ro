import { afterAll, describe, expect, test } from 'bun:test';
import { pitVersions } from 'xfactura-core/ro/pit';
import { profitVersions } from 'xfactura-core/ro/profit';
import type { ProposalView } from '../../source/engine/kernel/views';
import type { ActionView } from '../../source/engine/kernel/actions';
import { FakeEFactura } from './fakes/efactura';
import { iban } from './fixtures/bank';
import { invoiceXml, type XmlInput } from './fixtures/invoice';
import { scenario, type Scenario } from './scenario';

/**
 * What a PFA or an II gets from its two inputs, bank statements and ANAF e-Factura messages, through
 * the ordinary public operations. Each step is recorded with who has to do it and what they typed
 * although the books already held it; the table is printed at the end.
 *
 * The assertions state what the engine does today. Those marked GAP hold a shortfall in place, so
 * the test fails, and is rewritten, when the shortfall is built. All data is synthetic.
 */
type Who = 'automatic' | 'agent' | 'person' | 'impossible';
type Step = { step: string; who: Who; operations: string; typed: string };
const steps = new Map<string, Step[]>();
const recorder = (scenarioName: string) => {
  const rows: Step[] = [];
  steps.set(scenarioName, rows);
  return (step: string, who: Who, operations: string, typed = '') =>
    void rows.push({ step, who, operations, typed });
};

const open: Scenario[] = [];
afterAll(async () => {
  await Promise.all(open.map((s) => s.dispose()));
  for (const [name, rows] of steps) {
    console.log(`\n${name}`);
    for (const row of rows)
      console.log(
        `  ${row.who.padEnd(10)} | ${row.step} | ${row.operations}${row.typed ? ` | typed: ${row.typed}` : ''}`,
      );
  }
});

/** Synthetic personal codes. */
const cnps = ['2800911170044', '2800911170052', '2800911170060', '2800911170079', '2800911170087'];
const treasury = 'RO12TREZ2161234567890123';
type Movement = { date: string; amount: string; text: string; name?: string; account?: string };

/** A camt.053 statement whose closing balance is the sum of its movements, opening at zero. */
function statement(id: string, from: string, to: string, movements: Movement[]) {
  let balance = 0;
  const entries = movements.map((movement, index) => {
    const paid = movement.amount.startsWith('-');
    const amount = movement.amount.replace('-', '');
    balance += Math.round(Number(movement.amount) * 100);
    const role = paid ? 'Cdtr' : 'Dbtr';
    const account = movement.account
      ? `<${role}Acct><Id><IBAN>${movement.account}</IBAN></Id></${role}Acct>`
      : '';
    const party = movement.name
      ? `<RltdPties><${role}><Nm>${movement.name}</Nm></${role}>${account}</RltdPties>`
      : '';
    return `<Ntry><Amt Ccy="RON">${amount}</Amt><CdtDbtInd>${paid ? 'DBIT' : 'CRDT'}</CdtDbtInd><Sts>BOOK</Sts><BookgDt><Dt>${movement.date}</Dt></BookgDt><ValDt><Dt>${movement.date}</Dt></ValDt><AcctSvcrRef>${id}-${index}</AcctSvcrRef><BkTxCd><Domn><Cd>PMNT</Cd><Fmly><Cd>ICDT</Cd><SubFmlyCd>DMCT</SubFmlyCd></Fmly></Domn></BkTxCd><NtryDtls><TxDtls><Refs><EndToEndId>${id}E${index}</EndToEndId></Refs><AmtDtls><TxAmt><Amt Ccy="RON">${amount}</Amt></TxAmt></AmtDtls>${party}<RmtInf><Ustrd>${movement.text}</Ustrd></RmtInf></TxDtls></NtryDtls><AddtlNtryInf>${movement.text}</AddtlNtryInf></Ntry>`;
  });
  const balanceXml = (code: string, date: string, bani: number) =>
    `<Bal><Tp><CdOrPrtry><Cd>${code}</Cd></CdOrPrtry></Tp><Amt Ccy="RON">${(bani / 100).toFixed(2)}</Amt><CdtDbtInd>CRDT</CdtDbtInd><Dt><Dt>${date}</Dt></Dt></Bal>`;
  return `<?xml version="1.0" encoding="UTF-8"?><Document xmlns="urn:iso:std:iso:20022:tech:xsd:camt.053.001.02"><BkToCstmrStmt><GrpHdr><MsgId>${id}</MsgId><CreDtTm>2026-12-31T00:30:00+02:00</CreDtTm></GrpHdr><Stmt><Id>${id}</Id><Acct><Id><IBAN>${iban}</IBAN></Id><Ccy>RON</Ccy></Acct>${balanceXml('OPBD', from, 0)}${balanceXml('CLBD', to, balance)}${entries.join('')}</Stmt></BkToCstmrStmt></Document>`;
}

type Id = { id: string };
type Issue = { code: string; severity: string; message: string };
type Item = { id: string; account: string; balance: string };
type Closure = { status: string; needs: { fact: string }[]; obligations: { kind: string }[] };
type Inventory = { issues: { code: string }[] };
type Register = {
  final: boolean;
  issues: Issue[];
  sources: {
    register: { rows: { nr: string; element: string; value: string }[] };
    norm?: { tax: string } | null;
  }[];
  contributions: { cas: { base: string; due: string }; cass: { due: string } };
  tax: { taxable: string; total: string };
};
type CashJournal = {
  rows: { date: string; natures: { nature: string; account: string; amount: string }[] }[];
  issues: Issue[];
};

const codes = (view: { issues: { code: string }[] }) => view.issues.map((issue) => issue.code);
const row = (register: Register, nr: string) =>
  register.sources[0]!.register.rows.find((item) => item.nr === nr)?.value;

/** The ordinary operations of one company, shortened. */
function books(s: Scenario) {
  const owner = s.owner;
  const b = {
    fact: (axis: string, value: string) =>
      s.invoke(owner, 'profile.record', { axis, value, effectiveFrom: '2026-01-01' }),
    async facts(values: Record<string, string>) {
      for (const [axis, value] of Object.entries(values)) await b.fact(axis, value);
    },
    source: (evidenceId: string, more: Record<string, unknown> = {}) =>
      s.invoke<{ sourceId: string }>(owner, 'pfa.sources.record', {
        effectiveFrom: '2026-01-01',
        name: 'Consultanță',
        caen: '7022',
        place: 'Cluj-Napoca',
        county: 'CJ',
        authorization: { number: 'F12/345/2025', date: '2025-12-20' },
        startedOn: '2026-01-01',
        liberal: false,
        method: 'sistem_real',
        realBasis: 'required',
        evidenceId,
        ...more,
      }),
    account: () =>
      s.invoke(owner, 'treasury.createAccount', {
        kind: 'bank',
        name: 'Cont curent',
        iban,
        currency: 'RON',
        ledgerAccount: '5121',
        openedOn: '2026-01-01',
      }),
    async import(xml: string) {
      const evidence = await s.invoke<Id>(owner, 'evidence.record', {
        filename: 'extras.xml',
        mediaType: 'application/xml',
        base64: Buffer.from(xml).toString('base64'),
      });
      return s.invoke(owner, 'bank.import', {
        evidenceId: evidence.id,
        financialYearId: s.year.id,
      });
    },
    async movement(amount: string) {
      const all = await s.list<Id & { amount: string }>(owner, 'bank.movements');
      return all.find((item) => item.amount === amount)!.id;
    },
    async document(number: string) {
      const all = await s.list<Id & { number: string }>(owner, 'documents.list', { limit: 100 });
      return all.find((item) => item.number === number)!.id;
    },
    preview: (treatment: string, input: unknown) =>
      s.invoke<{ issues: Issue[] }>(owner, 'proposals.preview', { treatment, input }),
    recognize: async (number: string, input: Record<string, unknown>) =>
      s.book('invoices.recognize', { documentId: await b.document(number), ...input }),
    /** A payment or receipt that settles whole open items. */
    settle: async (amount: string, items: { openItem: string; amount: string }[]) =>
      s.book('bank.settle', { movementId: await b.movement(amount), allocations: items }),
    line: async (amount: string, account: string) =>
      s.book('bank.settle', {
        movementId: await b.movement(amount),
        lines: [{ account, amount: amount.replace('-', '') }],
      }),
    item: async (account: string) =>
      (await s.list<Item>(owner, 'openItems.list')).find((item) => item.account === account)!,
    register: (input: Record<string, unknown> = {}) =>
      s.invoke<Register>(owner, 'pfa.fiscalRegister', { year: 2026, ...input }),
    journal: () => s.invoke<CashJournal>(owner, 'pfa.journal', { year: 2026 }),
    closure: () => s.invoke<Closure>(owner, 'closure.evaluate', { from: '2026-01', to: '2026-12' }),
    /** Every SPV message between two days, in the windows ANAF allows. */
    async sync(from: string, to: string) {
      const window = 50 * 86_400_000;
      for (let at = Date.parse(from); at < Date.parse(to); at += window)
        await s.invoke(owner, 'spv.sync', {
          from: new Date(at).toISOString(),
          to: new Date(Math.min(at + window, Date.parse(to))).toISOString(),
        });
    },
  };
  return b;
}
const opened = (proposal: ProposalView) => proposal.effect!.openItems[0]!.id;

/** Delivers invoices to ANAF's simulated SPV, each on its own date. */
const mailbox =
  (fake: FakeEFactura, company: string) =>
  (input: XmlInput & { date: string }, name = 'Servicii') => {
    fake.now = Date.parse(`${input.date}T12:00:00Z`);
    const xml = invoiceXml({
      company,
      lines: [{ rate: input.rate ?? '21', net: input.net ?? '100.00', name }],
      ...input,
    });
    if (input.direction === 'sale') fake.sentElsewhere(company, xml);
    else fake.deliver(company, xml);
  };

test('1. PFA in the real system, not registered for VAT', async () => {
  const note = recorder('1. PFA, sistem real, neplătitor de TVA');
  const company = '12345674';
  const fake = new FakeEFactura();
  const s = await scenario({
    name: 'Popescu Ion PFA',
    cui: company,
    efactura: fake,
    clock: () => fake.now,
  });
  open.push(s);
  const b = books(s);
  const certificate = (await s.evidence('certificat.pdf')).id;
  const holder = await s.invoke<Id>(s.owner, 'parties.create', {
    kind: 'ro_individual',
    country: 'RO',
    name: 'Popescu Ion',
  });
  {
    const deliver = mailbox(fake, company);
    deliver({
      number: 'PI-1',
      direction: 'sale',
      date: '2026-03-10',
      category: 'O',
      rate: '0',
      net: '120000.00',
      tax: '0.00',
      gross: '120000.00',
    });
    const purchase = (number: string, date: string, net: string, tax: string, gross: string) =>
      deliver({ number, date, net, tax, gross, counterparty: '29031773' }, number);
    purchase('LAP-1', '2026-03-12', '6000.00', '1260.00', '7260.00');
    purchase('AUTO-1', '2026-03-15', '100000.00', '21000.00', '121000.00');
    purchase('TEL-1', '2026-04-05', '100.00', '21.00', '121.00');
    purchase('FUEL-1', '2026-04-18', '500.00', '105.00', '605.00');
    fake.now = Date.parse('2027-01-20T10:00:00Z');
  }

  // Setup: the closure asks for what the year's return needs.
  {
    await b.facts({
      'entity.form': 'pfa',
      'vat.status': 'non_vat',
      'vat.eu': 'none',
      employer: 'no',
      'activity.goods': 'no',
      'regime.excluded': 'none',
    });
    note('Profile facts', 'person', 'profile.record', '6 facts, one call each');
    // The income source, the holder and their CAS and CASS situation are asked for.
    const closure = await b.closure();
    expect(closure.status).toBe('NEEDS_EVIDENCE');
    expect(closure.needs.map((need) => need.fact).sort()).toEqual([
      'cas.status',
      'cass.exception',
      'pfa.holder',
      'pfa.source',
    ]);
    expect([...new Set(closure.obligations.map((item) => item.kind))]).toEqual(['D212']);
    const setup = (await s.work(s.owner)).filter((item) => item.kind === 'closure.need');
    expect(setup.flatMap((item) => item.next.map((step) => step.operation))).toEqual(
      expect.arrayContaining(['questions.ask', 'profile.record', 'pfa.sources.record']),
    );
    expect((await s.refused(b.register()))?.code).toBe('INCOME_SOURCE');
    await b.source(certificate);
    const register = await b.register();
    expect(codes(register)).toEqual(['CAS_STATUS_UNSTATED', 'CASS_EXCEPTION_UNSTATED']);
    await b.facts({ 'cas.status': 'liable', 'cass.exception': 'none' });
    const holderIs = await s.invoke<Id>(s.owner, 'questions.ask', {
      kind: 'pit.holder',
      subject: { kind: 'company', id: 'company' },
      params: {},
    });
    await s.invoke(s.owner, 'questions.answer', {
      questionId: holderIs.id,
      value: { lastName: 'Popescu', firstName: 'Ion', address: 'Str. Exemplu 1, Cluj' },
    });
    expect(await b.closure()).toMatchObject({ status: 'ELIGIBLE', needs: [] });
    note(
      'Income source, holder, CAS and CASS situation',
      'person',
      'pfa.sources.record, profile.record',
      'activity, CAEN, place, method',
    );
  }

  // The two inputs come in, and nothing is proposed from them.
  {
    await b.sync('2025-12-31T00:00:00Z', '2027-01-19T00:00:00Z');
    note('e-Factura messages', 'agent', 'spv.sync (no schedule)', 'windows of at most 60 days');
    const xml = statement('S1', '2026-03-01', '2026-12-31', [
      { date: '2026-03-02', amount: '140000.00', text: 'Aport titular', name: 'POPESCU ION' },
      { date: '2026-03-20', amount: '120000.00', text: 'Plata factura PI-1' },
      { date: '2026-03-21', amount: '-7260.00', text: 'Factura LAP-1' },
      { date: '2026-03-22', amount: '-121000.00', text: 'Factura AUTO-1' },
      { date: '2026-04-10', amount: '-121.00', text: 'Factura TEL-1' },
      { date: '2026-04-20', amount: '-605.00', text: 'Factura FUEL-1' },
      { date: '2026-05-02', amount: '-5000.00', text: 'Retragere titular', name: 'POPESCU ION' },
      {
        date: '2026-05-25',
        amount: '-12150.00',
        text: 'CAS D212',
        name: 'ANAF',
        account: treasury,
      },
      { date: '2026-05-31', amount: '-15.00', text: 'Comision administrare cont' },
    ]);
    expect(await s.refused(b.import(xml))).toBeDefined();
    await b.account();
    await b.import(xml);
    note('Bank account', 'person', 'treasury.createAccount', 'IBAN and currency of the statement');
    note('Bank statement', 'agent', 'evidence.record, bank.import');

    // GAP: 5 documents and 9 movements wait for a proposal; none was composed, and the steps
    // name the document or the movement only.
    expect(await s.list(s.owner, 'proposals.list')).toEqual([]);
    const work = await s.work(s.owner);
    expect(work.filter((item) => item.kind === 'document.unproposed')).toHaveLength(5);
    expect(work.filter((item) => item.kind === 'bank.unexplained')).toHaveLength(9);
    const invoice = work.find((item) => item.kind === 'document.unproposed')!;
    expect(invoice.next[0]).toMatchObject({ by: 'agent', operation: 'proposals.propose' });
    expect(invoice.next[0]).toMatchObject({
      complete: false,
      missing: ['input.account', 'input.allocations'],
    });
  }

  // Invoices: every account and every VAT deduction is typed.
  {
    // The profile says the company is not registered, so nothing is deducted unless someone says
    // so, and then it is refused.
    const naive = await b.preview('invoices.recognize', {
      documentId: await b.document('TEL-1'),
      account: '626',
    });
    expect(naive.issues).toEqual([]);
    const stated = await b.preview('invoices.recognize', {
      documentId: await b.document('TEL-1'),
      account: '626',
      deduction: 'full',
    });
    expect(codes(stated)).toEqual(['DEDUCTION']);
    const sale = await b.recognize('PI-1', { account: '704' });
    const laptop = await b.recognize('LAP-1', { account: '2131' });
    const car = await b.recognize('AUTO-1', { account: '2133', vehicle: 'CJ-12-ABC' });
    const fuel = await b.recognize('FUEL-1', { account: '6022', vehicle: 'CJ-12-ABC' });
    note('Recognise invoices', 'agent', 'invoices.recognize.propose', 'account; vehicle');

    // The phone, 60% business: the private part needs an analytic only a person may open.
    const shares = [
      { account: '626', vat: 'S-21', amount: '60.00' },
      { account: '626.PERSONAL', vat: 'S-21', amount: '40.00' },
    ];
    const split = { documentId: await b.document('TEL-1'), allocations: shares };
    expect(codes(await b.preview('invoices.recognize', split))).toContain('ACCOUNT_UNKNOWN');
    await s.invoke(s.owner, 'accounts.create', {
      code: '626.PERSONAL',
      name: 'Telefonie, partea personală',
      validFrom: '2026-01-01',
    });
    const phone = await s.book('invoices.recognize', split);
    note(
      'Mixed-use expense',
      'person',
      'accounts.create, invoices.recognize.propose',
      'the share, each time; the analytic',
    );
    note('Approve and post', 'person', 'proposals.approve, ledger.post', 'every entry');

    for (const [amount, proposal] of [
      ['120000.00', sale],
      ['-7260.00', laptop],
      ['-121000.00', car],
      ['-605.00', fuel],
      ['-121.00', phone],
    ] as const)
      await b.settle(amount, [{ openItem: opened(proposal), amount: amount.replace('-', '') }]);
    await b.line('-15.00', '627');
    note(
      'Match payments, fees',
      'agent',
      'bank.settle.propose',
      'open item although the text names the invoice; account 627',
    );
  }

  // The owner: a withdrawal and their own contributions have no path of their own.
  {
    const contribution = await b.movement('140000.00');
    await s.book('bank.settle', {
      movementId: contribution,
      opens: [{ account: '4551', partyId: holder.id, amount: '140000.00' }],
    });
    note('Owner contribution', 'agent', 'bank.settle.propose', 'opens 4551 for the holder');

    // What the holder takes out, and what the account pays for them, are held on 4551 too.
    const withdrawal = await b.movement('-5000.00');
    const lines = [{ account: '4551', amount: '5000.00' }];
    expect(codes(await b.preview('bank.settle', { movementId: withdrawal, lines }))).toContain(
      'CONTROL_ACCOUNT',
    );
    await s.book('bank.settle', {
      movementId: withdrawal,
      opens: [{ account: '4551', partyId: holder.id, amount: '5000.00' }],
    });
    note('Owner withdrawal', 'agent', 'bank.settle.propose', 'opens 4551 for the holder');

    // The tax account of an individual is distributed by its own methodology, which nothing
    // covers: the worklist offers the settlement only, and tax.pay says why it refuses.
    const contributions = await b.movement('-12150.00');
    const waiting = (await s.work(s.owner)).find((item) => item.subject.id === contributions)!;
    expect(waiting.next).toHaveLength(1);
    expect(waiting.next[0]).toMatchObject({ inputHint: { treatment: 'bank.settle' } });
    const authority = await s.invoke<Id>(s.owner, 'parties.create', {
      kind: 'ro_public_institution',
      country: 'RO',
      name: 'ANAF',
    });
    const paid = { movementId: contributions, authorityId: authority.id, to: 'single' };
    expect(codes(await b.preview('tax.pay', paid))).toEqual(['TAX_ACCOUNT_INDIVIDUAL']);
    await s.book('bank.settle', {
      movementId: contributions,
      opens: [
        { account: '4551', partyId: holder.id, amount: '12150.00', purpose: 'own_contributions' },
      ],
    });
    note('Owner CAS, CASS, income tax: the tax account', 'impossible', 'tax.pay.propose');
    note('Owner CAS', 'agent', 'bank.settle.propose', 'opens 4551, purpose own_contributions');
  }

  // Assets: the laptop and the car are typed from their invoices.
  {
    const before = await b.register();
    expect(before.final).toBe(false);
    // An asset booked without a card would lose its depreciation, and nobody said how the car is
    // used: both hold the register open, and the worklist asks.
    expect(codes(before)).toEqual([
      'PIT_ASSETS_UNCARDED',
      'PIT_ASSETS_UNCARDED',
      'PIT_VEHICLE_USE',
    ]);
    expect(row(before, '2')).toBe('693.00'); // phone 72.60 + fuel 605.00 + fee 15.00, in whole lei
    const inventory = () =>
      s.invoke<Inventory>(s.owner, 'pfa.inventory', { occasion: 'year_end', year: 2026 });
    expect(codes(await inventory())).toContain('INVENTORY_ASSETS');

    const card = async (number: string, input: Record<string, unknown>) =>
      s.invoke<Id>(s.owner, 'assets.register', {
        documentId: await b.document(number),
        depreciationAccount: '2813',
        evidenceId: certificate,
        commissionedOn: '2026-03-20',
        ...input,
      });
    await card('LAP-1', {
      number: 'MF-1',
      name: 'Laptop',
      account: '2131',
      catalogCode: '2.2.9',
      value: '7260.00',
      lifeMonths: 36,
      fiscalLifeMonths: 36,
    });
    const car = await card('AUTO-1', {
      number: 'MF-2',
      name: 'Autoturism',
      account: '2133',
      catalogCode: '2.3.2.1.1',
      value: '121000.00',
      lifeMonths: 48,
      fiscalLifeMonths: 48,
    });
    // Whether the 1,500 lei a month bind the car is a fact of its own.
    expect(codes(await b.register())).toEqual(['PIT_ASSET_FISCAL', 'PIT_VEHICLE_USE']);
    const waiting = await s.work(s.owner);
    expect(waiting.find((item) => item.kind === 'asset.fiscalMissing')).toMatchObject({
      subject: { kind: 'asset', id: car.id },
      next: [{ operation: 'assets.recordFiscal' }],
    });
    await s.invoke(s.owner, 'assets.recordFiscal', {
      assetId: car.id,
      method: 'linear',
      value: '121000.00',
      m1: true,
      evidenceId: certificate,
    });
    note(
      'Asset cards',
      'agent',
      'assets.register, assets.recordFiscal',
      'name, value, date, account; catalogue code, life, M1',
    );
    expect(codes(await inventory())).not.toContain('INVENTORY_ASSETS');
  }

  // The use of the car is asked of a company not registered for VAT too.
  {
    const asked = (await s.work(s.owner)).find((item) => item.kind === 'pit.open')!;
    expect(asked).toMatchObject({
      subject: { kind: 'vehicle', id: 'CJ12ABC' },
      next: [{ operation: 'questions.ask', by: 'agent' }, { operation: 'questions.answer' }],
    });
    const question = await s.invoke<Id>(s.owner, 'questions.ask', asked.next[0]!.inputHint);
    await s.invoke(s.owner, 'questions.answer', {
      questionId: question.id,
      value: { use: 'mixed', from: '2026-01-01' },
    });
    expect((await s.work(s.owner)).filter((item) => item.kind === 'pit.open')).toEqual([]);
    note('Use of the car', 'person', 'questions.answer (vehicle.use)');
  }

  // Registers and D212.
  {
    const journal = await b.journal();
    expect(journal.issues).toEqual([]);
    expect(journal.rows).toHaveLength(9);
    const withdrawn = journal.rows
      .flatMap((item) => item.natures)
      .filter((item) => item.account === '4551' && item.amount.startsWith('-'));
    expect(withdrawn.map((item) => [item.nature, item.amount])).toEqual([
      ['excluded.withdrawal', '-5000.00'],
      ['excluded.owner_taxes', '-12150.00'],
    ]);
    note('Registrul-jurnal de încasări și plăți', 'automatic', 'pfa.journal');
    note('Registrul-inventar', 'automatic', 'pfa.inventory');

    const register = await b.register();
    // The car's limit is applied and said, with its articles; it leaves the register final.
    expect(register.final).toBe(true);
    expect(codes(register)).toEqual(['PIT_CAR_LIMIT']);
    expect(register.issues[0]!.message).toContain('9.187,50 lei');
    expect(register.issues[0]!.message).toContain('art. 68 alin. (4) lit. d)');
    // The car: 1,500 lei a month for 9 months, 13,500.00 (121,000 / 48 x 9 would be 22,687.50);
    // the laptop: 7,260 / 36 x 9 = 1,815.00; half of the fuel, 302.50; phone 72.60 and fee 15.00.
    expect(row(register, '1')).toBe('120000.00');
    expect(row(register, '2')).toBe('15705.00'); // 15,705.10, in whole lei
    // The net income of 104,295 lei is over 24 minimum wages.
    expect(register.contributions.cas).toMatchObject({ base: '97200.00', due: '24300.00' });
    note('Registrul de evidență fiscală', 'automatic', 'pfa.fiscalRegister');

    // The known gap: ANAF's D212 for 2026 income is not published.
    await s.invoke(s.owner, 'parties.recordCnp', { partyId: holder.id, cnp: '1781105170030' });
    const refused = await s.refused(
      s.invoke(s.owner, 'declarations.prepare', {
        kind: 'D212',
        period: '2026',
        options: { holderPartyId: holder.id },
      }),
    );
    expect(refused?.code).toBe('FORMAT_GAP');
    note('D212', 'impossible', 'declarations.prepare', 'holder, name, address, IBAN');
  }

  // Year end: twelve closes, the signed inventory, and the year.
  {
    const review = () =>
      s.invoke<{ items: { check: string }[] }>(s.owner, 'yearend.review', {
        financialYearId: s.year.id,
      });
    expect((await review()).items.map((item) => item.check)).toEqual(['inventory.lists']);
    // 260,000.00 in, 146,151.00 out.
    await s.invoke(s.owner, 'documents.record', {
      evidenceId: certificate,
      kind: 'inventory.list',
      body: {
        title: 'Lista de inventariere',
        company: { name: 'Popescu Ion PFA', taxId: company },
        date: '2026-12-31',
        commission: { decision: '1', decisionDate: '2026-12-01', members: ['Popescu Ion'] },
        assets: [
          { number: 'MF-1', name: 'Laptop', found: true },
          { number: 'MF-2', name: 'Autoturism', found: true },
        ],
        bank: [{ account: '5121', currency: 'RON', balance: '113849.00' }],
      },
    });
    note(
      'Inventory',
      'person',
      'documents.record (inventory.list)',
      'the whole signed list; no list is printed to fill in',
    );
    // The statement starts in March: a person says the account was quiet before it. Nothing else
    // stops a close: no depreciation, micro tax or closing to 121, which are a company's.
    const blocking: string[] = [];
    for (let number = 1; number <= 12; number++) {
      const month = `2026-${String(number).padStart(2, '0')}`;
      const { preview } = (await s.close(month)) as ActionView & {
        preview: { findings: Issue[] };
      };
      const stops = preview.findings.filter((finding) => finding.severity === 'block');
      blocking.push(...stops.map((finding) => `${month} ${finding.code}`));
      if (codes({ issues: stops }).includes('STATEMENT_MISSING')) {
        await s.confirm(
          month,
          'STATEMENT_MISSING',
          'Contul nu a avut mișcări în ianuarie și februarie.',
        );
        note('Quiet days without a statement', 'person', 'work.dispose', 'the reason');
      }
      const closed = await s.closeApproved(month);
      expect(closed.status).toBe('executed');
    }
    expect(blocking).toEqual(['2026-03 STATEMENT_MISSING']);
    note('Close twelve months', 'person', 'periods.close.request, actions.approve/execute');
    expect((await review()).items).toEqual([]);
    const year = await s.invoke<ActionView>(s.owner, 'years.close.request', {
      financialYearId: s.year.id,
    });
    await s.invoke(s.reviewer, 'actions.approve', { id: year.id, previewHash: year.previewHash });
    const closed = await s.invoke<ActionView>(s.reviewer, 'actions.execute', { id: year.id });
    expect(closed.status).toBe('executed');
    note('Close the year', 'person', 'years.close.request, actions.approve/execute');

    await s.invoke(s.owner, 'years.create', {
      kind: 'financial',
      label: '2027',
      from: '2027-01-01',
      to: '2027-12-31',
    });
    // The next year is computed once the rule register covers it, and is a gap before: first the
    // income tax's own rules, then those of the car's depreciation.
    const covers = (versions: typeof pitVersions, key: string) =>
      versions.some(
        (version) =>
          version.key === key &&
          version.from <= '2027-01-01' &&
          (version.to ?? version.reviewedThrough ?? '9999') >= '2027-01-01',
      );
    if (covers(pitVersions, 'ro.pit.rate')) {
      const next = await s.invoke<Register>(s.owner, 'pfa.fiscalRegister', { year: 2027 });
      const depreciation = covers(profitVersions, 'ro.profit.depreciation');
      expect(next.issues.map((issue) => issue.code)).toEqual(
        depreciation ? ['PIT_CAR_LIMIT'] : ['RULE_GAP'],
      );
      expect(next.issues[0]!.message).toContain(
        depreciation ? '12.250,00 lei' : 'ro.profit.depreciation la 2027-01-01',
      );
      expect(next.final).toBe(depreciation);
      note('Fiscal register of 2027', 'automatic', 'pfa.fiscalRegister');
    } else {
      const next = await s.refused(s.invoke(s.owner, 'pfa.fiscalRegister', { year: 2027 }));
      expect(next?.code).toBe('RULE_GAP');
      note('Fiscal register of 2027', 'impossible', 'pfa.fiscalRegister (RULE_GAP ro.pit.rate)');
    }
  }
});

describe('Probes on small books', () => {
  const small = async (facts: Record<string, string>) => {
    const s = await scenario({
      cui: '18547290',
      clock: () => Date.parse('2026-12-20T10:00:00Z'),
    });
    open.push(s);
    const b = books(s);
    await b.facts(facts);
    return { s, b, certificate: (await s.evidence('certificat.pdf')).id };
  };

  test("the owner's own CAS booked as an expense is asked about and never deducted", async () => {
    const { s, b, certificate } = await small({
      'entity.form': 'pfa',
      'vat.status': 'non_vat',
      employer: 'no',
      'cas.status': 'liable',
      'cass.exception': 'none',
    });
    await b.source(certificate);
    await b.account();
    await b.import(
      statement('C1', '2026-01-01', '2026-06-30', [
        { date: '2026-03-02', amount: '60000.00', text: 'Incasari' },
        { date: '2026-05-25', amount: '-12150.00', text: 'CAS D212', account: treasury },
      ]),
    );
    await b.line('60000.00', '704');
    await b.line('-12150.00', '635');
    const before = await b.register();
    expect(before.final).toBe(false);
    expect(codes(before)).toEqual(['PIT_OWNER_PAYMENT']);
    const asked = (await s.work(s.owner)).find((item) => item.kind === 'pit.open')!;
    const answer = async (paid: string) => {
      const question = await s.invoke<Id>(s.owner, 'questions.ask', asked.next[0]!.inputHint);
      await s.invoke(s.owner, 'questions.answer', { questionId: question.id, value: { paid } });
      return b.register();
    };
    // A town hall is paid into a Treasury account too: a tax of the business stays an expense.
    const local = await answer('business_tax');
    expect(local).toMatchObject({ final: true, issues: [] });
    expect(row(local, '2')).toBe('12150.00');
    // The contribution is deducted once, from the recalculated income (art. 118 alin. (2)).
    const own = await answer('own_contributions');
    expect(own).toMatchObject({ final: true, issues: [], tax: { taxable: '41850.00' } });
    expect(row(own, '2')).toBe('0.00');
    const paid = (await b.journal()).rows.flatMap((item) => item.natures);
    expect(paid.map((item) => item.nature)).toContain('excluded.owner_taxes');
  });

  const real = (more: Record<string, string> = {}) =>
    small({
      'entity.form': 'pfa',
      'vat.status': 'non_vat',
      employer: 'no',
      'cas.status': 'liable',
      'cass.exception': 'none',
      ...more,
    });
  const invoice = async (s: Scenario, input: XmlInput) => {
    const evidence = await s.invoke<Id>(s.owner, 'evidence.record', {
      filename: 'factura.xml',
      mediaType: 'application/xml',
      base64: Buffer.from(invoiceXml({ company: '18547290', ...input })).toString('base64'),
    });
    return s.invoke<Id>(s.owner, 'invoices.import', { evidenceId: evidence.id });
  };

  test('a laptop over the threshold on an expense account is asked about', async () => {
    const { s, b, certificate } = await real();
    await b.source(certificate);
    const document = await invoice(s, {
      net: '6000.00',
      tax: '1260.00',
      gross: '7260.00',
      number: 'LAP',
      date: '2026-03-10',
    });
    const booked = await s.book('invoices.recognize', { documentId: document.id, account: '604' });
    await b.account();
    await b.import(
      statement('L1', '2026-03-01', '2026-03-31', [
        { date: '2026-03-02', amount: '10000.00', text: 'Incasari' },
        { date: '2026-03-20', amount: '-7260.00', text: 'LAP' },
      ]),
    );
    await b.line('10000.00', '704');
    await b.settle('-7260.00', [{ openItem: opened(booked), amount: '7260.00' }]);
    // 7,260.00 is over the 5,000 lei of art. 28 alin. (2): a fixed asset, or something else?
    expect(codes(await b.register())).toEqual(['PIT_ASSET_EXPENSE']);
    const asked = (await s.work(s.owner)).find((item) => item.kind === 'pit.open')!;
    const question = await s.invoke<Id>(s.owner, 'questions.ask', asked.next[0]!.inputHint);
    const answer = async (value: unknown) => {
      await s.invoke(s.owner, 'questions.answer', { questionId: question.id, value });
      return b.register();
    };
    const asset = await answer({ asset: true, note: 'Un laptop.' });
    expect(asset.final).toBe(false);
    expect(codes(asset)).toEqual(['PIT_ASSET_EXPENSED']);
    const several = await answer({ asset: false, note: 'Trei telefoane, fiecare sub plafon.' });
    expect(several).toMatchObject({ final: true, issues: [] });
    expect(row(several, '2')).toBe('7260.00');
  });

  test('a sale refunded after its credit note is no income', async () => {
    const { s, b, certificate } = await real();
    await b.source(certificate);
    await b.account();
    const services = { category: 'O' as const, rate: '0', tax: '0.00', direction: 'sale' as const };
    const sale = await invoice(s, {
      ...services,
      number: 'V-1',
      date: '2026-03-10',
      net: '1000.00',
      gross: '1000.00',
    });
    const sold = await s.book('invoices.recognize', { documentId: sale.id, account: '704' });
    await b.import(
      statement('R1', '2026-03-01', '2026-06-30', [
        { date: '2026-03-20', amount: '1000.00', text: 'V-1' },
        { date: '2026-05-20', amount: '-200.00', text: 'Restituire V-1' },
      ]),
    );
    await b.settle('1000.00', [{ openItem: opened(sold), amount: '1000.00' }]);
    const credit = await invoice(s, {
      ...services,
      credit: true,
      number: 'NC-1',
      originalNumber: 'V-1',
      originalDate: '2026-03-10',
      date: '2026-05-10',
      net: '200.00',
      gross: '200.00',
    });
    const noted = await s.propose('invoices.credit', {
      documentId: credit.id,
      originalDocumentId: sale.id,
      account: '704',
    });
    const back = await s.post(await s.approve(noted, s.reviewer, ['CREDIT_REFUND']));
    expect(row(await b.register(), '1')).toBe('1000.00');
    await b.settle('-200.00', [{ openItem: opened(back), amount: '200.00' }]);
    const register = await b.register();
    expect(register).toMatchObject({ final: true, issues: [] });
    expect(row(register, '1')).toBe('800.00');
  });

  test('a year that begins on a norm depreciates in its real-system months only', async () => {
    const { s, b, certificate } = await real();
    const norm = { name: 'Croitorie', caen: '1413', place: 'Iași', county: 'IS' };
    const { sourceId } = await b.source(certificate, {
      ...norm,
      method: 'norma',
      realBasis: undefined,
    });
    const document = await invoice(s, {
      net: '10000.00',
      tax: '2100.00',
      gross: '12100.00',
      number: 'MAS-1',
      date: '2026-01-10',
    });
    await s.book('invoices.recognize', { documentId: document.id, account: '2131' });
    await s.invoke(s.owner, 'assets.register', {
      documentId: document.id,
      depreciationAccount: '2813',
      evidenceId: certificate,
      commissionedOn: '2026-01-15',
      number: 'MF-1',
      name: 'Mașină de cusut',
      account: '2131',
      catalogCode: '2.1.6.6.1',
      value: '12100.00',
      lifeMonths: 100,
      fiscalLifeMonths: 100,
    });
    await b.source(certificate, {
      ...norm,
      sourceId,
      effectiveFrom: '2026-07-01',
      realBasis: 'required',
    });
    const register = await b.register({
      norms: [{ sourceId, norm: '60000', evidenceId: certificate }],
    });
    // 121.00 a month, July to December; February to June are on the norm.
    expect(row(register, '2')).toBe('726.00');
  });

  test('cash the holder takes, and card takings by the day the bank receives them', async () => {
    const { s, b, certificate } = await real({
      'vat.status': 'normal_vat',
      'vat.period': 'quarterly',
      'vat.cash': 'no',
    });
    await b.source(certificate);
    await b.account();
    const holder = await s.invoke<Id>(s.owner, 'parties.create', {
      kind: 'ro_individual',
      country: 'RO',
      name: 'Popescu Ion',
    });
    const report = async (number: string, issueDate: string, cash: string, card: string) => {
      const document = await s.invoke<Id>(s.owner, 'documents.record', {
        evidenceId: (await s.evidence(`z-${number}.pdf`)).id,
        kind: 'zreport',
        body: {
          seller: { name: 'Popescu Ion PFA', taxId: 'RO18547290', country: 'RO' },
          register: '4400099999',
          number,
          issueDate,
          receipts: 3,
          currency: 'RON',
          taxes: [{ rate: '21', gross: '1210.00', tax: '210.00' }],
          totals: { gross: '1210.00', tax: '210.00' },
          payments: [
            { method: 'cash', amount: cash, currency: 'RON' },
            { method: 'card', amount: card, currency: 'RON' },
          ],
        },
      });
      const booked = await s.propose('retail.zReport', {
        documentId: document.id,
        cash: '5311',
        card: '5125',
        account: '704',
      });
      await s.post(await s.approve(booked, s.reviewer, codes(booked)));
      return document.id;
    };
    const first = await report('1', '2026-06-01', '242.00', '968.00');
    // The reviewer confirms that it is the holder who takes it.
    const taken = await s.propose('cash.record', {
      account: '5311',
      date: '2026-06-02',
      direction: 'payment',
      number: 'DP-1',
      partyId: holder.id,
      evidenceId: certificate,
      opens: [{ account: '4551', amount: '100.00' }],
    });
    await s.post(await s.approve(taken, s.reviewer, ['CASH_OWNER']));
    await b.import(
      statement('Z1', '2026-06-01', '2026-06-30', [
        { date: '2026-06-03', amount: '958.00', text: 'Decontare POS' },
      ]),
    );
    await s.book('bank.settle', {
      movementId: await b.movement('958.00'),
      cards: {
        account: '5125',
        settles: [{ documentId: first, amount: '968.00' }],
        fee: '10.00',
        feeAccount: '627',
      },
    });
    const natures = (await b.journal()).rows.map((item) =>
      item.natures.map((part) => `${part.nature} ${part.amount}`),
    );
    expect(natures).toEqual([
      ['income.activity 200.00', 'vat 42.00'],
      ['excluded.withdrawal -100.00'],
      ['income.activity 800.00', 'vat 168.00', 'expense.full -10.00'],
    ]);
    const register = await b.register();
    expect(register).toMatchObject({ final: true, issues: [] });
    expect([row(register, '1'), row(register, '2')]).toEqual(['1000.00', '10.00']);
    // Takings still in transit at the year's end follow the bank's day too: both readings are said.
    await report('2', '2026-12-18', '242.00', '968.00');
    const open = await b.register();
    expect(open.final).toBe(true);
    expect(open.issues).toEqual([
      expect.objectContaining({ code: 'PIT_CARDS_YEAR_END', severity: 'info' }),
    ]);
    expect(open.issues[0]!.message).toContain('968,00 lei');
    expect(open.issues[0]!.message).toContain('art. 282 pct. 26 alin. (12)');
    expect(open.issues[0]!.message).toContain('OMFP nr. 170/2015 cap. III pct. 19');
    expect(row(open, '1')).toBe('1200.00');
  });

  test('a company with associates opens no payment on 4551', async () => {
    const { s, b } = await small({ 'vat.status': 'normal_vat', employer: 'no' });
    await b.account();
    await b.import(
      statement('S9', '2026-03-01', '2026-03-31', [
        { date: '2026-03-02', amount: '9000.00', text: 'Incasari' },
        { date: '2026-03-20', amount: '-500.00', text: 'Plata asociat' },
      ]),
    );
    const associate = await s.invoke<Id>(s.owner, 'parties.create', {
      kind: 'ro_individual',
      country: 'RO',
      name: 'Popescu Ion',
    });
    const paid = async (more: Record<string, string>) =>
      codes(
        await b.preview('bank.settle', {
          movementId: await b.movement('-500.00'),
          opens: [{ account: '4551', partyId: associate.id, amount: '500.00', ...more }],
        }),
      );
    expect(await paid({})).toEqual(['DIRECTION']);
    expect(await paid({ purpose: 'own_income_tax' })).toEqual(['OWNER_PURPOSE', 'DIRECTION']);
  });

  test('an IF employs nobody, a PFA at most three people at once', async () => {
    const { s, b } = await small({ 'entity.form': 'if', 'vat.status': 'normal_vat' });
    const made: Record<string, { employeeId: string; contractId: string }> = {};
    const terms = (index: number, employeeId: string, startDate: string, endDate?: string) => ({
      employeeId,
      number: `CIM-${index}`,
      startDate,
      effectiveFrom: startDate,
      ...(endDate ? { endDate } : {}),
      dailyHours: 8,
      mainJob: true,
      occupation: '251201',
      baseSalary: '5000',
    });
    const hire = async (of: Scenario, index: number, startDate: string, endDate?: string) => {
      const employee = await of.invoke<Id>(of.owner, 'payroll.employees.record', {
        lastName: 'Georgescu',
        firstName: `Elena ${index}`,
        cnp: cnps[index]!,
        healthFund: 'RO-CJ',
      });
      return of.refused(
        of
          .invoke<{ contractId: string }>(
            of.owner,
            'payroll.contracts.record',
            terms(index, employee.id, startDate, endDate),
          )
          .then(({ contractId }) => (made[index] = { employeeId: employee.id, contractId })),
      );
    };
    const refused = await s.refused(b.fact('employer', 'yes'));
    expect(refused).toMatchObject({ code: 'EMPLOYEES_FORM' });
    expect(refused?.message).toContain('art. 28 alin. (4)');
    await b.fact('employer', 'no');
    expect((await hire(s, 0, '2026-03-01'))?.code).toBe('EMPLOYEES_FORM');

    const pfa = await small({
      'entity.form': 'pfa',
      'vat.status': 'non_vat',
      employer: 'yes',
    });
    expect((await pfa.s.refused(pfa.b.fact('entity.form', 'if')))?.code).toBe('EMPLOYEES_FORM');
    expect(await hire(pfa.s, 0, '2026-01-01', '2026-03-31')).toBeUndefined();
    expect(await hire(pfa.s, 1, '2026-01-01')).toBeUndefined();
    expect(await hire(pfa.s, 2, '2026-01-01')).toBeUndefined();
    // A fourth fits only once the first has left.
    const fourth = await hire(pfa.s, 3, '2026-03-31');
    expect(fourth).toMatchObject({ code: 'EMPLOYEES_CAP' });
    expect(fourth?.message).toContain('art. 17 alin. (1)');
    expect(await hire(pfa.s, 4, '2026-04-01')).toBeUndefined();
    // Keeping the first past that day would make four; ending it earlier never does.
    const move = (endDate: string) =>
      pfa.s.refused(
        pfa.s.invoke(pfa.s.owner, 'payroll.contracts.record', {
          ...terms(0, made[0]!.employeeId, '2026-01-01', endDate),
          contractId: made[0]!.contractId,
          effectiveFrom: '2026-02-01',
        }),
      );
    expect(await move('2026-12-31')).toMatchObject({ code: 'EMPLOYEES_CAP' });
    expect(await move('2026-02-28')).toBeUndefined();

    // An II with four people cannot become a PFA while they are employed.
    const ii = await small({ 'entity.form': 'ii', 'vat.status': 'non_vat', employer: 'yes' });
    for (const index of [0, 1, 2, 3])
      expect(await hire(ii.s, index, '2026-01-01', '2026-06-30')).toBeUndefined();
    const become = (effectiveFrom: string) =>
      ii.s.refused(
        ii.s.invoke(ii.s.owner, 'profile.record', {
          axis: 'entity.form',
          value: 'pfa',
          effectiveFrom,
        }),
      );
    expect(await become('2026-05-01')).toMatchObject({ code: 'EMPLOYEES_CAP' });
    expect(await become('2026-07-01')).toBeUndefined();
  });

  test('an invoice the holder pays from their own money is an expense that day', async () => {
    const { s, b, certificate } = await small({
      'entity.form': 'pfa',
      'vat.status': 'non_vat',
      employer: 'no',
      'cas.status': 'liable',
      'cass.exception': 'none',
    });
    await b.source(certificate);
    const holder = await s.invoke<Id>(s.owner, 'parties.create', {
      kind: 'ro_individual',
      country: 'RO',
      name: 'Popescu Ion',
    });
    const evidence = await s.invoke<Id>(s.owner, 'evidence.record', {
      filename: 'telefon.xml',
      mediaType: 'application/xml',
      base64: Buffer.from(
        invoiceXml({ company: '18547290', net: '100.00', tax: '21.00', gross: '121.00' }),
      ).toString('base64'),
    });
    const document = await s.invoke<Id>(s.owner, 'invoices.import', { evidenceId: evidence.id });
    const booked = await s.book('invoices.recognize', { documentId: document.id, account: '626' });
    expect(row(await b.register(), '2')).toBe('0.00');
    await s.book('ledger.general', {
      date: '2026-04-10',
      purpose: 'general',
      reference: 'TIT-1',
      description: 'Factura de telefon plătită de titular din banii proprii',
      evidenceId: certificate,
      lines: [
        { account: '401', side: 'D', amount: '121.00', openItem: opened(booked) },
        { account: '4551', side: 'C', amount: '121.00', newItem: 'titular' },
      ],
      newItems: [{ ref: 'titular', partyId: holder.id }],
    });
    const register = await b.register();
    expect(register).toMatchObject({ final: true, issues: [] });
    expect(row(register, '2')).toBe('121.00');
    // The bank and the cash desk did not move, so the Registrul-jurnal has no row.
    expect((await b.journal()).rows).toEqual([]);
  });
});

describe('2. PFA on a norm (norma de venit)', () => {
  const note = recorder('2. PFA, normă de venit');

  test('the year: income only, a norm typed from the published decision', async () => {
    const s = await scenario({
      name: 'Croitoria Ana PFA',
      cui: '12345674',
      clock: () => Date.parse('2027-01-20T10:00:00Z'),
    });
    open.push(s);
    const b = books(s);
    const certificate = (await s.evidence('certificat.pdf')).id;
    await b.facts({
      'entity.form': 'pfa',
      'vat.status': 'non_vat',
      'vat.eu': 'none',
      employer: 'no',
      'activity.goods': 'no',
      'regime.excluded': 'none',
      'cas.status': 'liable',
      'cass.exception': 'none',
    });
    const { sourceId } = await b.source(certificate, {
      name: 'Croitorie',
      caen: '1413',
      place: 'Iași',
      county: 'IS',
      method: 'norma',
      realBasis: undefined,
    });
    note('Profile, source on a norm', 'person', 'profile.record, pfa.sources.record');
    await b.account();
    await b.import(
      statement('N1', '2026-01-01', '2026-12-31', [
        { date: '2026-03-02', amount: '60000.00', text: 'Incasari clienti' },
        { date: '2026-04-02', amount: '-900.00', text: 'Materiale' },
      ]),
    );
    note('Statement', 'agent', 'treasury.createAccount (person), bank.import');
    await b.line('60000.00', '704');
    note('Income', 'agent', 'bank.settle.propose', 'account 704');

    const without = await b.register();
    expect(without.final).toBe(false);
    expect(codes(without)).toContain('PIT_NORM_MISSING');
    const norms = [{ sourceId, norm: '50000', evidenceId: certificate }];
    const given = await b.register({ norms });
    // Stated once, as the register asks: every later reading has it.
    const asked = without.issues.find((issue) => issue.code === 'PIT_NORM_MISSING') as unknown as {
      details: { question: Record<string, unknown> };
    };
    expect(asked.details.question).toEqual({
      kind: 'pit.norm',
      subject: { kind: 'sourceYear', id: `2026/${sourceId}` },
      params: { name: 'Croitorie' },
    });
    const { id: questionId } = await s.invoke<{ id: string }>(
      s.owner,
      'questions.ask',
      asked.details.question,
    );
    await s.invoke(s.owner, 'questions.answer', {
      questionId,
      value: { norm: '50000', evidenceId: certificate },
    });
    const register = await b.register();
    expect(register).toEqual(given);
    expect(register.final).toBe(true);
    expect(codes(register)).toEqual(['PIT_EUR_RATE']);
    expect(register.sources[0]!.norm!.tax).toBe('5000.00');
    expect(register.contributions).toMatchObject({
      cas: { base: '48600.00', due: '12150.00' },
      cass: { due: '5000.00' },
    });
    note(
      'Norm, corrections, average euro rate',
      'person',
      'questions.answer (pit.norm, pit.eurRate)',
      'once a year',
    );
    note('Income part of the fiscal register, CAS, CASS, tax', 'automatic', 'pfa.fiscalRegister');

    // GAP: only the income part is due on a norm; the month still waits for the expense.
    await s.closeApproved('2026-03');
    const april = (await s.close('2026-04')) as ActionView & {
      preview: { findings: { code: string; severity: string }[] };
    };
    expect(april.preview.findings).toContainEqual(
      expect.objectContaining({ code: 'UNEXPLAINED_MOVEMENTS', severity: 'block' }),
    );
    note('Expenses, though irrelevant to a norm', 'agent', 'bank.settle.propose', 'every one');
    note('D212', 'impossible', 'declarations.prepare');
  });
});

describe('3. II registered for VAT, with one employee', () => {
  const note = recorder('3. II, plătitoare de TVA, un salariat');

  test('March: VAT, payroll, returns, payments and registers', async () => {
    const company = '18547290';
    const fake = new FakeEFactura();
    const s = await scenario({
      name: 'Ionescu Maria II',
      cui: company,
      efactura: fake,
      clock: () => fake.now,
    });
    open.push(s);
    const b = books(s);
    const certificate = (await s.evidence('certificat.pdf')).id;
    await b.facts({
      'entity.form': 'ii',
      'vat.status': 'normal_vat',
      'vat.period': 'monthly',
      'vat.cash': 'no',
      employer: 'yes',
      'payroll.period': 'monthly',
      'activity.goods': 'no',
      'regime.excluded': 'none',
      'cas.status': 'liable',
      'cass.exception': 'none',
    });
    await b.source(certificate);
    await b.account();
    // The engine asks for what decides D112's period; VAT on collection was answered above.
    const closure = await b.closure();
    expect(closure.needs.map((need) => need.fact)).toEqual(['payroll.period/2026', 'pfa.holder']);
    note(
      'Setup',
      'person',
      'profile.record, questions.answer, determinations.*',
      '10 facts, figures of 2025',
    );

    const deliver = mailbox(fake, company);
    const sale = { net: '40000.00', tax: '8400.00', gross: '48400.00' };
    const fuel = { net: '500.00', tax: '105.00', gross: '605.00' };
    deliver({
      number: 'II-1',
      direction: 'sale',
      date: '2026-03-10',
      counterparty: 'RO14399840',
      ...sale,
    });
    deliver({ number: 'FUEL-9', date: '2026-03-12', counterparty: 'RO29031773', ...fuel });
    fake.now = Date.parse('2026-04-10T10:00:00Z');
    await b.sync('2026-02-28T00:00:00Z', '2026-04-10T00:00:00Z');
    note('e-Factura messages', 'agent', 'spv.sync');

    const sold = await b.recognize('II-1', { account: '704' });
    const documentId = await b.document('FUEL-9');
    const input = { documentId, account: '6022', vehicle: 'CJ-12-ABC' };
    const asked = await s.propose('invoices.recognize', input);
    expect(codes(asked)).toContain('VEHICLE_USE');
    const question = await s.invoke<Id>(s.owner, 'questions.ask', {
      kind: 'vehicle.use',
      subject: { kind: 'vehicle', id: 'CJ-12-ABC' },
      params: { documentId, date: '2026-03-12' },
    });
    await s.invoke(s.owner, 'questions.answer', {
      questionId: question.id,
      value: { use: 'mixed', from: '2026-01-01' },
    });
    const revised = await s.invoke<ProposalView>(s.owner, 'proposals.revise', {
      proposalId: asked.id,
      version: asked.version,
      input,
      basis: { answers: [question.id] },
    });
    // The share follows the answer about the vehicle, and the explanation states it.
    expect(revised.effect!.explanation).toMatchObject({ details: { deduction: 'limited' } });
    const bought = await s.post(await s.approve(revised));
    note('Invoices', 'agent', 'invoices.recognize.propose', 'account, vehicle');
    note('Use of the car', 'person', 'questions.answer (vehicle.use)');

    const employee = await s.invoke<Id>(s.owner, 'payroll.employees.record', {
      lastName: 'Georgescu',
      firstName: 'Elena',
      cnp: '2800911170044',
      healthFund: 'RO-CJ',
    });
    await s.invoke(s.owner, 'payroll.contracts.record', {
      employeeId: employee.id,
      number: 'CIM-1',
      startDate: '2026-03-01',
      effectiveFrom: '2026-03-01',
      dailyHours: 8,
      mainJob: true,
      occupation: '251201',
      baseSalary: '5000',
    });
    note('Employee and contract', 'person', 'payroll.employees.record, payroll.contracts.record');
    const authority = await s.invoke<Id>(s.owner, 'parties.create', {
      kind: 'ro_public_institution',
      country: 'RO',
      name: 'ANAF',
    });
    const run = await s.invoke<Id>(s.owner, 'payroll.runs.prepare', {
      month: '2026-03',
      entries: [],
    });
    await s.book('payroll.recognize', {
      runId: run.id,
      month: '2026-03',
      round: 1,
      authorityId: authority.id,
    });
    note(
      'Payroll run and entry',
      'agent',
      'payroll.runs.prepare, payroll.recognize.propose',
      'the authority; a run each month',
    );

    // VAT on 31 March: collected 8,400.00, half of 105.00 deducted.
    await s.book('vat.settle', {
      period: '2026-03',
      date: '2026-03-31',
      authorityId: authority.id,
      evidenceId: certificate,
    });
    const vat = await b.item('4423');
    expect(vat.balance).toBe('-8347.50');
    note('VAT settlement', 'agent', 'vat.settle.propose', 'date (the month end), authority');

    // Net 2,967.00; CAS 1,250.00 + CASS 500.00 + tax 283.00 = 2,033.00; CAM 113.00.
    await b.import(
      statement('I1', '2026-03-01', '2026-04-10', [
        { date: '2026-03-20', amount: '48400.00', text: 'II-1' },
        { date: '2026-03-25', amount: '-605.00', text: 'FUEL-9' },
        { date: '2026-04-05', amount: '-2967.00', text: 'Salariu', name: 'GEORGESCU ELENA' },
        { date: '2026-04-08', amount: '-2033.00', text: 'Contributii', account: treasury },
        { date: '2026-04-08', amount: '-113.00', text: 'CAM', account: treasury },
        { date: '2026-04-09', amount: '-8347.50', text: 'TVA', account: treasury },
      ]),
    );
    await b.settle('48400.00', [{ openItem: opened(sold), amount: '48400.00' }]);
    await b.settle('-605.00', [{ openItem: opened(bought), amount: '605.00' }]);
    const pay = async (amount: string, parts: [string, string][]) =>
      b.settle(
        amount,
        await Promise.all(
          parts.map(async ([account, value]) => ({
            openItem: (await b.item(account)).id,
            amount: value,
          })),
        ),
      );
    await pay('-2967.00', [['421', '2967.00']]);
    // tax.pay is refused to an II (its tax account is distributed otherwise), so the split over 4315, 4316 and 444 is typed.
    const refused = await b.preview('tax.pay', {
      movementId: await b.movement('-2033.00'),
      authorityId: authority.id,
      to: 'single',
    });
    expect(codes(refused)).toContain('TAX_ACCOUNT_INDIVIDUAL');
    await pay('-2033.00', [
      ['4315', '1250.00'],
      ['4316', '500.00'],
      ['444', '283.00'],
    ]);
    await pay('-113.00', [['436', '113.00']]);
    await pay('-8347.50', [['4423', '8347.50']]);
    note('Payments to the Treasury: the tax account', 'impossible', 'tax.pay.propose');
    note('Payments to the Treasury', 'agent', 'bank.settle.propose', 'each tax and its amount');

    // The returns, once the seller's details are recorded. Every option is typed each month.
    await s.invoke(s.owner, 'sales.seller.record', {
      details: {
        name: 'Ionescu Maria II',
        vatId: `RO${company}`,
        address: {
          lines: ['Str. Lungă 10'],
          city: 'Cluj-Napoca',
          subdivision: 'RO-CJ',
          country: 'RO',
        },
      },
    });
    const declarant = { lastName: 'Ionescu', firstName: 'Maria', role: 'Titular' };
    const returns = {
      D300: { declarant, caen: '7022', bank: 'Banca Exemplu', account: iban },
      D112: { declarant, caen: '7022', phone: '0264000000' },
      D394: {
        caen: '7022',
        phone: '0264000000',
        representative: { name: 'Ionescu Maria', role: 'Titular', address: 'Cluj-Napoca' },
        preparer: {
          kind: 'company',
          cui: '14399840',
          name: 'Contabil SRL',
          capacity: 'Împuternicit',
        },
        consultation: true,
        affiliates: false,
        outsideSeries: {
          invoices: 1,
          allocated: [{ series: 'II-', first: '1' }],
          issued: [{ series: 'II-', first: '1', last: '1' }],
        },
      },
    };
    for (const [kind, options] of Object.entries(returns)) {
      const prepare = (value: unknown) =>
        s.invoke<{ state: string }>(s.owner, 'declarations.prepare', {
          kind,
          period: '2026-03',
          options: value,
        });
      expect(await s.refused(prepare({}))).toBeDefined();
      expect((await prepare(options)).state).toBe('prepared');
    }
    note(
      'D300, D394, D112',
      'agent',
      'declarations.prepare',
      'declarant, CAEN, bank, IBAN, phone, invoice series, each time',
    );
    note('Authorise, sign, submit, record the outcome', 'person', 'declarations.*');

    const journal = await b.journal();
    expect(journal.issues).toEqual([]);
    expect(journal.rows).toHaveLength(6);
    note('Registrul-jurnal de încasări și plăți', 'automatic', 'pfa.journal');
    const register = await b.register();
    // The answer "mixed" halves the VAT (552.50 kept in the expense) and the expense: 276.25.
    expect(row(register, '2.1')).toBe('276.25');
    expect(row(register, '2.2')).toBe('5000.00');
    expect(row(register, '2.3')).toBe('113.00');
    expect(codes(register)).not.toContain('PIT_VEHICLE');
    note('Registrul de evidență fiscală ', 'automatic', 'pfa.fiscalRegister');
  });
});
