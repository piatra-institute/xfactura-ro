import { afterAll, describe, expect, test } from 'bun:test';
import { strToU8, zipSync } from 'fflate';
import type { Actor } from '../../source/engine/kernel/commands';
import type { ProposalView } from '../../source/engine/kernel/views';
import { iban } from './fixtures/bank';
import { invoiceXml, type XmlInput } from './fixtures/invoice';
import { service } from './fixtures/sales';
import { scenario, type Scenario } from './scenario';

// Whom a CNP belongs to is not told to an agent that may not read personal data: a document of its
// own that names a person by CNP may be a guess, and the books would answer it. It is refused
// before anything is looked up, in the same words whether the person is known or not, and nothing
// the agent reads afterwards differs. No assertion prints a CNP.

const open: Scenario[] = [];
afterAll(async () => {
  await Promise.all(open.map((s) => s.dispose()));
});

/** A synthetic CNP with a valid control digit. */
function cnpOf(body: string) {
  const weights = [2, 7, 9, 1, 4, 6, 3, 5, 8, 2, 7, 9];
  const control =
    weights.reduce((sum, weight, index) => sum + weight * Number(body[index]), 0) % 11;
  return `${body}${control === 10 ? 1 : control}`;
}
/** Ion Cunoscut's, whom the books know, and two nobody recorded. */
const known = cnpOf('180010140001');
const strangers = [cnpOf('180010140002'), cnpOf('290010140003')];
const company = '18547290';

const recorders = [
  'documents.record',
  'documents.supersede',
  'evidence.record',
  'invoices.import',
  'invoices.importInvoicer',
  'spv.importArchive',
];
/** An agent of the reviewer's: with `all`, its reads cover personal data; without, every read a
 * grant may name whose data is not personal. Both may record documents. */
async function agentOf(s: Scenario, all = false, also: string[] = []) {
  const personal = ['personal', 'payroll', 'health'];
  const scopes = s.engine.operations
    .grantable()
    .filter((item) => all || !item.dataClasses.some((kind) => personal.includes(kind)))
    .filter((item) => item.effect === 'read' || recorders.includes(item.id))
    .map((item) => item.id);
  const { token } = await s.invoke<{ token: string }>(s.reviewer, 'agents.issue', {
    name: 'Asistent',
    expiresAt: s.expiresIn(7),
    scopes: [...new Set([...scopes, ...also])],
  });
  return s.engine.agents.authenticate(token, s.company.id);
}

const fileOf = async (
  s: Scenario,
  actor: Actor,
  filename: string,
  mediaType: string,
  bytes: Uint8Array | string,
) =>
  (
    await s.invoke<{ id: string }>(actor, 'evidence.record', {
      filename,
      mediaType,
      base64: Buffer.from(bytes).toString('base64'),
    })
  ).id;
const xmlFile = (s: Scenario, actor: Actor, filename: string, input: XmlInput) =>
  fileOf(
    s,
    actor,
    filename,
    'application/xml',
    invoiceXml({ company, date: '2026-10-05', ...input }),
  );
const photo = (seed: string) => new Uint8Array([0xff, 0xd8, 0xff, 0xe0, ...Buffer.from(seed)]);

type View = { id: string; partyId: string | null; groupId?: string | null };
type Item = { id: string; partyId: string; document: string | null; balance: string };

/** An invoice of the company's as `documents.record` takes it: its other party by this code. */
const facts = (
  taxId: string,
  options: { number?: string; country?: string; sale?: boolean } = {},
) => {
  const other = { name: 'Zoe Ghicit', taxId, country: options.country ?? 'RO' };
  const own = { name: 'Pilot SRL', taxId: `RO${company}`, country: 'RO' };
  return {
    number: options.number ?? 'C-1',
    issueDate: '2026-10-05',
    currency: 'RON',
    supplier: options.sale ? own : other,
    customer: options.sale ? other : own,
    lines: [{ description: 'Bunuri', net: '100.00', vatCategory: 'O', vatRate: '0' }],
    taxes: [{ base: '100.00', tax: '0.00', category: 'O', rate: '0' }],
    totals: { net: '100.00', tax: '0.00', gross: '100.00' },
  };
};
const exported = (code: string) => {
  const place = { country: 'România', county: 'Galați', city: 'Galați', address: 'Str. Exemplu 1' };
  const record = (id: string, name: string, vatNumber: string) => ({
    id,
    seller: { name: 'Pilot SRL', vatNumber: `RO${company}`, vatPayer: true, ...place },
    buyer: { name, vatNumber, vatPayer: false, ...place },
    metadata: {
      number: `FV-${id}`,
      currency: 'RON',
      issueDate: Date.parse('2026-10-07T09:00:00Z'),
      dueDate: Date.parse('2026-11-07T09:00:00Z'),
    },
    products: [{ name: 'Servicii', price: 100, quantity: 1, vatRate: 21 }],
  });
  return JSON.stringify([record('1', 'Zoe Ghicit', code), record('2', 'Client SRL', '14399840')]);
};
const archive = (xml: string) =>
  zipSync(
    {
      '5001.xml': strToU8(xml),
      'semnatura_5001.xml': strToU8('<Signature xmlns="http://www.w3.org/2000/09/xmldsig#"/>'),
    },
    { level: 0 },
  );

/** A company whose books hold what a guess could be told by: Ion Cunoscut, known by CNP, with an
 * address and a sealed CNP, invoices booked and not, a receipt, a loan, rent, a dividend decision,
 * a bank statement nobody explained, open questions, proposals waiting, and a D406 that is ready
 * only as long as nobody without an address joins him. */
async function books() {
  const s = await scenario({ cui: company, clock: () => Date.UTC(2026, 10, 10, 10) });
  open.push(s);
  for (const [axis, value] of [
    ['entity.form', 'srl'],
    ['vat.status', 'normal_vat'],
    ['vat.period', 'monthly'],
  ])
    await s.invoke(s.owner, 'profile.record', { axis, value, effectiveFrom: '2026-01-01' });
  const address = { lines: ['Str. Lungă 10'], city: 'Galați', subdivision: 'RO-GL', country: 'RO' };
  await s.invoke(s.owner, 'sales.seller.record', {
    details: { name: 'Pilot SRL', vatId: `RO${company}`, address },
  });
  await s.invoke(s.owner, 'treasury.createAccount', {
    kind: 'bank',
    name: 'Cont RON',
    iban,
    currency: 'RON',
    ledgerAccount: '5121',
    openedOn: '2026-01-01',
  });
  // The rent's account, with the standard one the D406 asks for.
  await s.invoke(s.owner, 'accounts.create', {
    code: '612.01',
    name: 'Chirii',
    validFrom: '2026-01-01',
    saftAccount: '6123',
  });
  const evidence = async (name: string) => (await s.evidence(name)).id;
  const received = async (number: string, input: XmlInput) =>
    s.invoke<View>(s.owner, 'invoices.import', {
      evidenceId: await fileOf(
        s,
        s.owner,
        `${number}.xml`,
        'application/xml',
        invoiceXml({
          company,
          counterparty: known,
          date: '2026-10-05',
          number,
          customerAddress: { street: 'Bd. Unirii 5', city: 'Brașov', county: 'RO-BV' },
          supplierAddress: { street: 'Bd. Unirii 5', city: 'Brașov', county: 'RO-BV' },
          ...input,
        }).replaceAll(`Companie ${known}`, 'Ion Cunoscut'),
      ),
    });
  const book = async (treatment: string, input: unknown) => {
    const proposal = await s.propose(treatment, input);
    const acknowledged = proposal.issues.filter((issue) => issue.severity === 'ack');
    return s.post(
      await s.approve(
        proposal,
        s.reviewer,
        acknowledged.map((issue) => issue.code),
      ),
    );
  };
  const sale = await received('K-1', { direction: 'sale' });
  const ion = sale.partyId!;
  await s.invoke(s.owner, 'parties.recordCnp', { partyId: ion, cnp: known });
  await book('invoices.recognize', { documentId: sale.id, account: '704' });
  // Dated apart from C-1: two of one day are listed in the order of their random ids.
  await received('K-2', { direction: 'sale', date: '2026-10-04' });
  // What each recorder below is a copy of, when the guess is right.
  const purchase = { category: 'O', rate: '0', tax: '0.00', gross: '100.00' };
  await received('C-1', purchase);
  const [item] = await s.list<Item>(s.owner, 'openItems.list');
  await book('cash.record', {
    account: '5311',
    direction: 'receipt',
    partyId: ion,
    number: 'CH-1',
    date: '2026-10-06',
    evidenceId: await evidence('chitanta.pdf'),
    allocations: [{ openItem: item!.id, amount: '10.00' }],
  });
  const movement = (date: string, amount: string, text: string) =>
    `:61:${date}${date.slice(2)}C${amount}NTRF${text}//${text}-B\n:86:${text}\n`;
  await s.invoke(s.owner, 'bank.import', {
    evidenceId: await fileOf(
      s,
      s.owner,
      'extras.sta',
      'text/plain',
      `:20:RON2026\n:25:${iban}\n:28C:001/001\n:60F:C261001RON0,00\n${movement('261006', '1000,00', 'IMPR')}${movement('261007', '111,00', 'TRANSFER')}:62F:C261031RON1111,00`,
    ),
    financialYearId: s.year.id,
  });
  const loan = (await s.list<{ id: string; reference: string }>(s.owner, 'bank.movements')).find(
    (row) => row.reference.includes('IMPR'),
  )!;
  await book('loans.receive', {
    movementId: loan.id,
    account: '1621',
    partyId: ion,
    evidenceId: await evidence('contract.pdf'),
    instalments: [{ due: '2027-12-16', principal: '1000.00' }],
  });
  const rent = (month: string, day: string) => async () => ({
    kind: 'rent',
    partyId: ion,
    evidenceId: await evidence(`chirie-${month}.pdf`),
    date: day,
    period: month,
    amount: '100.00',
    account: '612.01',
  });
  await book('payees.recognize', await rent('2026-10', '2026-10-31')());
  // Waiting for a person: one ready, one with a warning, one blocked.
  await s.propose('payees.recognize', await rent('2026-11', '2026-11-05')());
  await s.propose('cash.record', {
    account: '5311',
    direction: 'payment',
    partyId: ion,
    number: 'DP-9',
    date: '2026-10-09',
    evidenceId: await evidence('dispozitie.pdf'),
    opens: [{ account: '461', amount: '20.00' }],
  });
  await s.propose('dividends.distribute', {
    date: '2026-10-20',
    evidenceId: await evidence('aga.pdf'),
    shareholders: [{ partyId: ion, amount: '10.00' }],
  });
  await s.invoke(s.owner, 'sales.series.create', {
    code: 'XF',
    prefix: 'XF',
    width: 4,
    revenueAccount: '704',
  });
  await s.invoke(s.owner, 'periods.close.request', { month: '2026-10' });
  await s.invoke(s.owner, 'books.prepare');
  return { s, ion };
}
const d406 = {
  kind: 'D406',
  period: '2026-10',
  options: {
    contact: { firstName: 'Ana', lastName: 'Popescu', phone: '0236123456' },
    accountIds: { '612.01': '61201' },
  },
};

/** Every way an agent may put a document of its own before the books, naming a person by `code`. */
const attempts: Record<string, (s: Scenario, agent: Actor, code: string) => Promise<unknown>> = {
  'an invoice as XML, a copy of the known person’s': async (s, agent, code) =>
    s.invoke(agent, 'invoices.import', {
      evidenceId: await xmlFile(s, agent, 'a.xml', {
        number: 'C-1',
        counterparty: code,
        category: 'O',
        rate: '0',
        tax: '0.00',
        gross: '100.00',
      }),
    }),
  'a new sale as XML': async (s, agent, code) =>
    s.invoke(agent, 'invoices.import', {
      evidenceId: await xmlFile(s, agent, 'b.xml', {
        number: 'Z-9',
        direction: 'sale',
        counterparty: code,
      }),
    }),
  'a photo': async (s, agent, code) =>
    s.invoke(agent, 'documents.record', {
      evidenceId: await fileOf(s, agent, 'c.jpg', 'image/jpeg', photo('c')),
      kind: 'invoice.received',
      body: facts(code),
      citations: {},
    }),
  'a photo that gives the person another country': async (s, agent, code) =>
    s.invoke(agent, 'documents.record', {
      evidenceId: await fileOf(s, agent, 'd.jpg', 'image/jpeg', photo('d')),
      kind: 'invoice.received',
      body: facts(`${code.slice(0, 7)} ${code.slice(7)}`, { country: 'DE' }),
      citations: {},
    }),
  'a photo whose code has a label before the CNP': async (s, agent, code) =>
    s.invoke(agent, 'documents.record', {
      evidenceId: await fileOf(s, agent, 'g.jpg', 'image/jpeg', photo('g')),
      kind: 'invoice.received',
      body: facts(`CIF ${code}`),
      citations: {},
    }),
  'a photo whose code has a letter glued to the CNP': async (s, agent, code) =>
    s.invoke(agent, 'documents.record', {
      evidenceId: await fileOf(s, agent, 'h.jpg', 'image/jpeg', photo('h')),
      kind: 'invoice.received',
      body: facts(`X${code}`),
      citations: {},
    }),
  'a contract': async (s, agent, code) =>
    s.invoke(agent, 'documents.record', {
      evidenceId: await fileOf(s, agent, 'e.jpg', 'image/jpeg', photo('e')),
      kind: 'contract',
      body: {
        title: 'Contract de închiriere',
        number: '7',
        date: '2026-10-01',
        parties: [
          { name: 'Pilot SRL', taxId: `RO${company}`, country: 'RO', role: 'chiriaș' },
          { name: 'Zoe Ghicit', taxId: `CNP ${code}`, country: 'RO', role: 'locator' },
        ],
        effectiveFrom: '2026-10-01',
        currency: 'RON',
        recurring: { amount: '2000.00', period: 'month' },
      },
      citations: {},
    }),
  'a correction of a company’s invoice': async (s, agent, code) => {
    const { id } = await s.invoke<View>(agent, 'documents.record', {
      evidenceId: await fileOf(s, agent, 'f.jpg', 'image/jpeg', photo('f')),
      kind: 'invoice.received',
      body: facts('RO14399840'),
      citations: {},
    });
    return s.invoke(agent, 'documents.supersede', {
      documentId: id,
      body: facts(code),
      citations: {},
    });
  },
  'an SPV archive': async (s, agent, code) =>
    s.invoke(agent, 'spv.importArchive', {
      evidenceId: await fileOf(
        s,
        agent,
        '5001.zip',
        'application/zip',
        archive(invoiceXml({ company, number: 'Z-8', date: '2026-10-05', counterparty: code })),
      ),
    }),
};

/** A code of twelve digits and its CNP control digit that holds no birth date: a company's of
 * Moldova (IDNO) or of Bosnia (JIB), one in eleven of which passes the check digit. */
const companies = { MD: cnpOf('100360001234'), BA: cnpOf('420056789000') };

/** The reads that have nothing to say of these books, each with the reason. Any other one that is
 * refused, finds nothing or gets no input it takes fails the sweep: it would compare nothing. */
const unanswered: Record<string, string> = {
  'agents.performance': 'no agent has proposed anything',
  'assets.list': 'no assets',
  'etransport.list': 'no transport declared',
  'fx.rates': 'public rates, none imported',
  'intrastat.data': 'no trade in goods with another Member State',
  'margin.goods.register': 'no goods under the margin scheme',
  'migration.reconcile': 'no books taken over',
  'periods.list': 'no period closed',
  'pfa.facts': 'not a PFA',
  'pfa.fiscalRegister': 'not a PFA',
  'pfa.inventory': 'not a PFA',
  'pfa.journal': 'not a PFA',
  'pfa.sources.list': 'not a PFA',
  'policies.list': 'no posting policy',
  'production.boms.list': 'no production',
  'production.costSheet': 'no production',
  'production.orders.list': 'no production',
  'profit.losses': 'no profit tax losses',
  'profit.register': 'no profit tax computed',
  'retail.position': 'no shop',
  'retail.registers.list': 'no shop',
  'spv.connection': 'ANAF is not configured',
  'spv.messages': 'nothing came from the SPV',
  'spv.submissions': 'nothing was sent to the SPV',
  'stock.card': 'no stock',
  'stock.items.list': 'no stock',
  'stock.register': 'no stock',
  'taxaccount.position': 'no tax account statement',
  'taxaccount.reconcile': 'no tax account statement',
  'templates.list': 'no template',
  'templates.performance': 'no template',
  'vat.etva.check': 'no prefilled return',
  'yearend.profitDeterminations': 'the year is not over',
};

/** Two runs' reads compare by what they say: a run's own ids, hashes and clock left out, and lists
 * in the order of their random ids sorted. */
const comparable = (value: unknown): string[] =>
  JSON.stringify(value)
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, 'id')
    .replace(/[0-9a-f]{40,64}/g, 'hash')
    .replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, 'time')
    .split(/(?=[{[,])/)
    .map((part) => part.replace(/[\]}]+$/, ''))
    .sort();

/** Whether a read said something: a list or a field that is not empty. */
const says = (value: unknown): boolean =>
  Array.isArray(value)
    ? value.length > 0
    : typeof value === 'object' && value !== null
      ? 'items' in value
        ? says(value.items)
        : Object.values(value).some(
            (item) => item !== null && (typeof item !== 'object' || says(item)),
          )
      : value !== undefined && value !== null;

/** Everything this agent's grant lets it read, by operation, each with inputs that answer. */
async function everything(s: Scenario, agent: Actor) {
  const ids = async (operation: string, input: unknown = {}, key = 'id') =>
    (await s.list<Record<string, string | null>>(agent, operation, input)).flatMap(
      (row) => row[key] ?? [],
    );
  const month = { from: '2026-10', to: '2026-10' };
  const days = { from: '2026-10-01', to: '2026-11-30' };
  const journal = await s.invoke<{ entries: { id: string }[] }>(agent, 'ledger.journal', days);
  const files = await ids('evidence.list');
  const owed = (await s.list<Item>(agent, 'openItems.list')).find((row) => row.document === 'K-1');
  const inputs: Record<string, unknown[]> = {
    'actions.get': (await ids('actions.list')).map((id) => ({ id })),
    'bank.movements': [{}, { state: 'unexplained' }],
    'capabilities.describe': [{ id: 'documents.record' }],
    'cash.register': [{ account: '5311', from: '2026-10-01', to: '2026-10-31' }],
    'closure.evaluate': [month],
    'determinations.evaluate': [{ year: 2026 }],
    'documents.get': (await ids('documents.list')).map((id) => ({ id })),
    'evidence.read': files.map((id) => ({ id, mode: 'meta' })),
    'inventory.compare': [{ date: '2026-10-31' }],
    'ledger.entry': journal.entries.map(({ id }) => ({ entryId: id })),
    'ledger.generalLedger': [{ month: '2026-10' }],
    'ledger.inventoryRegister': [{ date: '2026-10-31' }],
    'ledger.journal': [days],
    'ledger.trialBalance': [{ financialYearId: s.year.id }],
    'loans.list': [{ at: '2026-10-31' }],
    'obligations.calendar': [{ from: '2026-10', to: '2026-12', today: '2026-11-10' }],
    'openItems.get': (await ids('openItems.list')).map((id) => ({ id })),
    'openItems.list': [
      {},
      ...(await ids('openItems.list', {}, 'partyId')).map((partyId) => ({ partyId })),
    ],
    'parties.get': (await ids('parties.list')).map((partyId) => ({ partyId })),
    'proposals.get': (await ids('proposals.list')).map((id) => ({ id })),
    'proposals.preview': [
      {
        treatment: 'cash.record',
        input: {
          account: '5311',
          direction: 'receipt',
          partyId: owed!.partyId,
          number: 'CH-2',
          date: '2026-10-07',
          evidenceId: files[0],
          allocations: [{ openItem: owed!.id, amount: '5.00' }],
        },
      },
    ],
    'sales.preview': [
      {
        seriesId: (await ids('sales.series.list'))[0],
        buyerId: owed!.partyId,
        issueDate: '2026-11-10',
        lines: [service()],
      },
    ],
    'vat.journal': [
      { direction: 'output', ...month },
      { direction: 'input', ...month },
    ],
    'work.get': (await s.work<{ id: string }>(agent)).map(({ id }) => ({ id })),
    'years.opening': [{ financialYearId: s.year.id }],
    'yearend.review': [{ financialYearId: s.year.id }],
  };
  const read: Record<string, unknown[]> = {};
  const silent: Record<string, unknown> = {};
  const offered = await s.engine.capabilities(agent);
  for (const { id, effect } of offered.capabilities) {
    if (effect !== 'read') continue;
    for (const input of inputs[id] ?? [{}, { year: 2026 }]) {
      if (!s.engine.operations.get(id).input.safeParse(input).success) continue;
      try {
        // The whole worklist, and the summary without its counts of it: both stop at a time budget.
        let result =
          id === 'work.list'
            ? await s.work(agent)
            : await s.invoke<Record<string, unknown>>(agent, id, input);
        if (id === 'company.summary') result = { ...result, work: null };
        if (says(result)) (read[id] ??= []).push(result);
        else silent[id] = 'nothing';
      } catch (error) {
        silent[id] = (error as { code?: string }).code ?? String(error);
      }
    }
    if (read[id]) delete silent[id];
    else silent[id] ??= 'no input';
  }
  return { read, silent };
}

/** What an attempt answers: its refusal, or what it returned. */
async function answer(attempt: Promise<unknown>) {
  try {
    return { returned: comparable(await attempt) };
  } catch (error) {
    const { code, message, status, details } = error as Record<string, unknown>;
    return { code, message, status, details };
  }
}

describe('a document of an agent that may not read personal data, naming a person by CNP', () => {
  test('is refused alike whether the CNP is the known person’s or not, and nothing read later differs', async () => {
    const runs = [];
    for (const code of [known, ...strangers]) {
      const { s, ion } = await books();
      const recorded = () => s.list<View>(s.owner, 'documents.list');
      const partners = () => s.list<{ id: string }>(s.owner, 'parties.list');
      const before = [(await recorded()).length, (await partners()).length];
      const agent = await agentOf(s, false, [
        'declarations.prepare',
        'proposals.propose',
        'cash.record.propose',
      ]);
      const said: Record<string, unknown> = {};
      for (const [name, attempt] of Object.entries(attempts))
        said[name] = await answer(attempt(s, agent, code));
      const report = await s.invoke<{ states: unknown; outcomes: Record<string, unknown>[] }>(
        agent,
        'invoices.importInvoicer',
        { evidenceId: await fileOf(s, agent, 'export.json', 'application/json', exported(code)) },
      );
      // The invoicer's export: that record alone is left out, and it names no document.
      expect(report.outcomes.find(({ id }) => id === '1')).toEqual({
        id: '1',
        number: 'FV-1',
        notes: expect.any(Array),
        state: 'invalid',
        code: 'PERSONAL_DATA',
      });
      expect(report.outcomes.find(({ id }) => id === '2')).toMatchObject({ state: 'imported' });
      // Only the companies' documents of the two attempts that hold one, with their one partner.
      expect([(await recorded()).length, (await partners()).length]).toEqual([
        before[0]! + 2,
        before[1]! + 1,
      ]);
      // A return is ready or not by what each partner lacks: a stranger would block it.
      const filed = await s.invoke<{ state: string }>(agent, 'declarations.prepare', d406);
      expect(filed.state).toBe('prepared');
      const { read, silent } = await everything(s, agent);
      expect(Object.keys(silent).sort()).toEqual(Object.keys(unanswered).sort());
      // What the agent reads is about the known person, too: the comparison is not of empty books.
      for (const id of ['loans.list', 'work.list', 'proposals.list', 'openItems.list'])
        expect(JSON.stringify(read[id]).includes('Cunoscut')).toBe(true);
      expect(JSON.stringify(read['openItems.list']).includes(ion)).toBe(true);
      runs.push({
        said,
        report: comparable(report),
        read: Object.fromEntries(Object.entries(read).map(([id, item]) => [id, comparable(item)])),
      });
    }
    for (const said of Object.values(runs[0]!.said))
      expect(said).toEqual({
        code: 'PERSONAL_DATA',
        message:
          'În acest document, o persoană fizică este identificată prin CNP. Documentul poate fi înregistrat doar de cineva cu acces la datele personale.',
        status: 403,
        details: { missing: ['personal'], reason: 'grant' },
      });
    expect(runs[1]).toEqual(runs[0]!);
    expect(runs[2]).toEqual(runs[0]!);
  }, 240_000);

  test('is recorded by a person, and by an agent whose reads cover personal data, as before', async () => {
    const { s, ion } = await books();
    const copy = (await s.list<View & { number: string }>(s.owner, 'documents.list')).find(
      (row) => row.number === 'C-1',
    )!;
    for (const actor of [s.owner, s.reviewer, await agentOf(s, true)]) {
      const seed = JSON.stringify([actor.actorId, actor.agentId ?? null]);
      expect(
        await s.invoke<View>(actor, 'documents.record', {
          evidenceId: await fileOf(s, actor, 'copie.jpg', 'image/jpeg', photo(seed)),
          kind: 'invoice.received',
          body: facts(known),
          citations: {},
        }),
      ).toMatchObject({ partyId: ion, groupId: copy.id });
      expect(
        await s.invoke<View>(actor, 'invoices.import', {
          evidenceId: await xmlFile(s, actor, 'vanzare.xml', {
            number: `V-${seed.length}-${actor.agentId ? 'a' : actor.actorId}`,
            direction: 'sale',
            counterparty: known,
          }),
        }),
      ).toMatchObject({ partyId: ion });
    }
    const agent = await agentOf(s, true);
    const report = await s.invoke<{ outcomes: { state: string }[] }>(
      agent,
      'invoices.importInvoicer',
      { evidenceId: await fileOf(s, agent, 'export.json', 'application/json', exported(known)) },
    );
    expect(report.outcomes.map(({ state }) => state)).toEqual(['imported', 'imported']);
    expect(await attempts['an SPV archive']!(s, agent, known)).toMatchObject({
      documentId: expect.any(String),
    });
  }, 120_000);
});

describe('the rest of such an agent’s work', () => {
  test('companies’ documents are recorded, copies joined, and the same file imported again', async () => {
    const { s } = await books();
    const agent = await agentOf(s);
    const evidenceId = await xmlFile(s, agent, 'a.xml', {
      number: 'A-2',
      counterparty: '14399840',
    });
    const original = await s.invoke<View>(agent, 'invoices.import', { evidenceId });
    expect(original.partyId).toEqual(expect.any(String));
    expect(await s.invoke<View>(agent, 'invoices.import', { evidenceId })).toEqual(original);
    expect(
      await s.invoke<View>(agent, 'documents.record', {
        evidenceId: await fileOf(s, agent, 'a.jpg', 'image/jpeg', photo('a')),
        kind: 'invoice.received',
        body: facts('RO14399840', { number: 'A-2' }),
        citations: {},
      }),
    ).toMatchObject({ groupId: original.id, partyId: original.partyId });
  }, 120_000);

  // Thirteen digits alone are no CNP: a Thai company's code begins with 0, a Moldovan or a Bosnian
  // one may pass a CNP's check digit and holds no birth date.
  test('a foreign company known by thirteen digits is no person', async () => {
    const { s } = await books();
    const agent = await agentOf(s);
    const invalid = `${known.slice(0, 12)}${(Number(known[12]) + 1) % 10}`;
    const recorded = async (code: string, number: string, country: string) =>
      s.invoke<View>(agent, 'documents.record', {
        evidenceId: await fileOf(s, agent, `${number}.jpg`, 'image/jpeg', photo(number)),
        kind: 'invoice.received',
        body: facts(code, { number, country }),
        citations: {},
      });
    for (const [code, number, country] of [
      ['0105536000315', 'TH-1', 'TH'],
      [invalid, 'TH-2', 'TH'],
      [companies.MD, 'MD-1', 'MD'],
      [companies.BA, 'BA-1', 'BA'],
    ] as const)
      expect(await recorded(code, number, country)).toMatchObject({ partyId: expect.any(String) });
    expect(
      await s.invoke<View>(agent, 'invoices.import', {
        evidenceId: await xmlFile(s, agent, 'md.xml', {
          number: 'MD-2',
          counterparty: companies.MD,
          country: 'MD',
        }),
      }),
    ).toMatchObject({ partyId: expect.any(String) });
    // The same digits of a Romanian partner are a CNP to the books; a person's CNP is one anywhere.
    for (const [code, number, country] of [
      [companies.MD, 'RO-1', 'RO'],
      [known, 'MD-3', 'MD'],
      [strangers[0]!, 'MD-4', 'MD'],
    ] as const)
      expect((await s.refused(recorded(code, number, country)))?.code).toBe('PERSONAL_DATA');
  }, 120_000);

  // A document's number that is a CNP was confirmed by the copy it joined (`groupId`), and by the
  // invoice a credit note was found to correct.
  test('a number that may be a CNP is refused alike whether the books hold it or not', async () => {
    const { s } = await books();
    const agent = await agentOf(s);
    const record = async (actor: Actor, seed: string, body: unknown) =>
      s.invoke<View>(actor, 'documents.record', {
        evidenceId: await fileOf(s, actor, `${seed}.jpg`, 'image/jpeg', photo(seed)),
        kind: 'invoice.received',
        body,
        citations: {},
      });
    await record(s.owner, 'own', facts('RO14399840', { number: known }));
    const said = [];
    for (const code of [known, ...strangers])
      for (const [index, body] of [
        facts('RO14399840', { number: code }),
        // As the identity of a document reads it: without spaces, in plain digits.
        facts('RO14399840', { number: `${code.slice(0, 4)} ${code.slice(4)}` }),
        facts('RO14399840', {
          number: code.replace(/\d/g, (digit) => String.fromCharCode(0xff10 + Number(digit))),
        }),
        { ...facts('RO14399840', { number: 'N-1' }), originalInvoiceNumber: code },
      ].entries())
        said.push(await answer(record(agent, `${code}-${index}`, body)));
    expect(new Set(said.map((item) => JSON.stringify(item))).size).toBe(1);
    expect(said[0]).toEqual({
      code: 'PERSONAL_DATA',
      message:
        'În acest document, un număr conține 13 cifre care pot fi un CNP. Documentul poate fi înregistrat doar de cineva cu acces la datele personale.',
      status: 403,
      details: { missing: ['personal'], reason: 'grant' },
    });
    expect(
      (await record(agent, 'plain', facts('RO14399840', { number: '20260000123456' }))).id,
    ).toEqual(expect.any(String));
  }, 120_000);

  // A text's CNP was recorded, and read back in clear by the agent and by a viewer.
  test('a CNP in a document’s text is refused, and masked where a person recorded it; an article’s code is none', async () => {
    const { s } = await books();
    const agent = await agentOf(s);
    const record = async (actor: Actor, seed: string, body: unknown, citations: unknown = {}) =>
      s.invoke<View>(actor, 'documents.record', {
        evidenceId: await fileOf(s, actor, `${seed}.jpg`, 'image/jpeg', photo(seed)),
        kind: 'invoice.received',
        body,
        citations,
      });
    const described = (number: string, description: string) => {
      const body = facts('RO14399840', { number });
      return { ...body, lines: [{ ...body.lines[0]!, description }] };
    };
    const named = (number: string, name: string) => {
      const body = facts('RO14399840', { number });
      return { ...body, supplier: { ...body.supplier, name } };
    };
    const forms = (code: string) => [
      `Chirie, CNP ${code}`,
      `Chirie Zoe Ghicit ${code}`,
      `Chirie ${code.slice(0, 4)} ${code.slice(4, 8)} ${code.slice(8)}`,
    ];
    const said = [];
    for (const code of [known, ...strangers]) {
      for (const [index, text] of forms(code).entries()) {
        said.push(await answer(record(agent, `${code}-l${index}`, described(`T-${index}`, text))));
        said.push(await answer(record(agent, `${code}-n${index}`, named(`U-${index}`, text))));
        said.push(
          await answer(
            record(agent, `${code}-c${index}`, described(`W-${index}`, 'Chirie'), {
              'lines.0.description': { page: 1, line: 1, text },
            }),
          ),
        );
      }
      const evidenceId = await fileOf(
        s,
        agent,
        't.xml',
        'application/xml',
        invoiceXml({
          company,
          number: 'T-9',
          date: '2026-10-05',
          counterparty: '14399840',
        }).replace('Servicii documentate', `Chirie, CNP ${code}`),
      );
      said.push(await answer(s.invoke(agent, 'invoices.import', { evidenceId })));
    }
    expect(said[0]).toEqual({
      code: 'PERSONAL_DATA',
      message:
        'În acest document, un text conține 13 cifre care pot fi un CNP. Documentul poate fi înregistrat doar de cineva cu acces la datele personale.',
      status: 403,
      details: { missing: ['personal'], reason: 'grant' },
    });
    expect(new Set(said.map((item) => JSON.stringify(item))).size).toBe(1);
    for (const [index, text] of forms(known).entries()) {
      const { id } = await record(s.owner, `own-${index}`, described(`P-${index}`, text));
      const line = async (actor: Actor) =>
        (
          await s.invoke<{ body: { lines: { description: string }[] } }>(actor, 'documents.get', {
            id,
          })
        ).body.lines[0]!.description;
      // Booleans, so that no failure prints a CNP.
      expect([
        (await line(s.owner)) === text,
        /\d{4}/.test(await line(s.viewer)),
        /\d{4}/.test(await line(agent)),
      ]).toEqual([true, false, false]);
    }
    // An article's code stays, whatever its digits; so do thirteen that hold no birth date.
    const evidenceId = await fileOf(
      s,
      agent,
      'ean.xml',
      'application/xml',
      invoiceXml({ company, number: 'E-1', date: '2026-10-05', counterparty: '14399840' }).replace(
        '<cac:ClassifiedTaxCategory>',
        `<cac:StandardItemIdentification><cbc:ID schemeID="0160">${known}</cbc:ID></cac:StandardItemIdentification><cac:ClassifiedTaxCategory>`,
      ),
    );
    const { id } = await s.invoke<View>(agent, 'invoices.import', { evidenceId });
    const read = await s.invoke<unknown>(s.viewer, 'documents.get', { id });
    expect(JSON.stringify(read).includes(known)).toBe(true);
    expect(await record(agent, 'ean', described('E-2', 'Biscuiți 5941234567899'))).toMatchObject({
      partyId: expect.any(String),
    });
  }, 120_000);

  test('the invoicer’s record numbered by a CNP is left out alike, and the others are imported', async () => {
    const { s } = await books();
    const agent = await agentOf(s);
    const reports = [];
    for (const [index, code] of [known, ...strangers].entries()) {
      const file = exported('14399840').replace('FV-1', code).replace('FV-2', `FW-${index}`);
      const { outcomes } = await s.invoke<{ outcomes: Record<string, unknown>[] }>(
        agent,
        'invoices.importInvoicer',
        { evidenceId: await fileOf(s, agent, `export-${index}.json`, 'application/json', file) },
      );
      reports.push(outcomes.map(({ id, state, code }) => [id, state, code ?? null]).sort());
    }
    expect(reports[0]).toEqual([
      ['1', 'invalid', 'PERSONAL_DATA'],
      ['2', 'imported', null],
    ]);
    expect(reports[1]).toEqual(reports[0]!);
    expect(reports[2]).toEqual(reports[0]!);
  }, 120_000);

  // Always refused before, to the owner too: the code given was compared with the keyed one.
  test('the details of a partner known by CNP are recorded by who may read it, and confirm no guess', async () => {
    const { s, ion } = await books();
    const agent = await agentOf(s, false, ['parties.recordDetails']);
    const record = (actor: Actor, ids: Record<string, string | undefined>, partyId = ion) =>
      s.invoke<{ version: number }>(actor, 'parties.recordDetails', {
        partyId,
        details: {
          name: 'Ion Cunoscut',
          ...ids,
          address: {
            lines: [`Str. Nouă ${actor.actorId.length}`],
            city: 'Galați',
            subdivision: 'RO-GL',
            country: 'RO',
          },
        },
      });
    const said = [];
    for (const code of [known, ...strangers, companies.MD])
      said.push(await answer(record(agent, { legalId: code })));
    expect(said[0]).toMatchObject({ code: 'PERSONAL_DATA', status: 403 });
    // The same for a CNP given for a company, or as another of the identifiers.
    const firm = await s.party('Client SRL', '18189442');
    for (const code of [known, ...strangers])
      for (const [ids, partyId] of [
        [{ legalId: code }, firm.id],
        [{ vatId: 'RO18189442', identifier: code }, firm.id],
        [{ identifier: code }, ion],
        [{ taxRegistrationId: code }, ion],
      ] as const)
        said.push(await answer(record(agent, ids, partyId)));
    expect(new Set(said.map((item) => JSON.stringify(item))).size).toBe(1);
    for (const ids of [
      { legalId: strangers[0]! },
      { legalId: known, vatId: `RO${strangers[0]!}` },
      {},
    ])
      expect((await s.refused(record(s.owner, ids)))?.code).toBe('PARTY_IDENTITY');
    expect(
      await record(s.owner, {
        legalId: known,
        identifier: known,
        taxRegistrationId: `CNP ${known}`,
      }),
    ).toMatchObject({ version: 1 });
    const { details } = await s.invoke<{ details: Record<string, unknown> }>(
      s.owner,
      'parties.get',
      { partyId: ion },
    );
    // Kept without the CNP, which is sealed apart.
    expect(Object.keys(details).sort()).toEqual(['address', 'name']);
  }, 120_000);

  test('what is read is taken back: a partner’s id finds its positions, and an input revises its proposal', async () => {
    const { s, ion } = await books();
    const agent = await agentOf(s, false, ['cash.record.propose', 'cash.record.revise']);
    const items = await s.list<Item>(agent, 'openItems.list');
    const owed = items.find((row) => row.document === 'K-1')!;
    expect(owed.partyId).toBe(ion);
    expect(
      (await s.list<Item>(agent, 'openItems.list', { partyId: owed.partyId })).map(({ id }) => id),
    ).toContain(owed.id);
    const proposal = await s.propose(
      'cash.record',
      {
        account: '5311',
        direction: 'receipt',
        partyId: owed.partyId,
        number: 'CH-7',
        date: '2026-10-07',
        evidenceId: (await s.evidence('chitanta-7.pdf')).id,
        allocations: [{ openItem: owed.id, amount: '5.00' }],
      },
      agent,
    );
    const { input } = await s.invoke<ProposalView & { input: Record<string, unknown> }>(
      agent,
      'proposals.get',
      { id: proposal.id },
    );
    const revised = await s.revise(
      'cash.record',
      proposal,
      { ...input, allocations: [{ openItem: owed.id, amount: '6.00' }] },
      agent,
    );
    expect([revised.version, revised.issues]).toEqual([2, []]);
  }, 120_000);
});
