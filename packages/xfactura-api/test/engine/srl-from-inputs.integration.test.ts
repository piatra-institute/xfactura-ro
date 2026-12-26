import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import path from 'node:path';
import {
  AnafKits,
  DukIntegrator,
  saftKitId,
} from '../../source/engine/adapters/declaration-validator';
import { schedules } from '../../source/engine/db/schema';
import type { ActionView } from '../../source/engine/kernel/actions';
import type { Actor } from '../../source/engine/kernel/commands';
import { wireError } from '../../source/engine/kernel/errors';
import type { ProposalView } from '../../source/engine/kernel/views';
import type { WorkItem } from '../../source/engine/kernel/work';
import type { Prepared } from '../../source/engine/modules/preparation';
import { FakeTaxpayers } from './fakes/anaf-taxpayers';
import { FakeEFactura } from './fakes/efactura';
import { invoiceXml, type XmlInput } from './fixtures/invoice';
import { scenario, type Scenario } from './scenario';

/*
 * A gap audit by execution: a services-and-small-goods SRL (VAT payer, micro-enterprise, two
 * employees) that gives xFactura two inputs, its bank statements and its SPV messages, and is
 * then taken through a quarter and a year's end by public operations only. The worker proposes
 * what the two inputs lead to (`books.prepare`); every other call is made by the agent (a scoped
 * grant) or by a person, and counted, so the test measures what is left to them. Assertions named
 * "today" pin what the engine does not do yet: they are to be turned over when it does.
 * Every party, number and amount is synthetic. XF_AUDIT=1 prints the measurements.
 */

const open: Scenario[] = [];
const report: string[] = [];
afterAll(async () => {
  if (process.env.XF_AUDIT) console.log(report.join('\n'));
  await Promise.all(open.map((s) => s.dispose()));
});

const root = path.join(import.meta.dir, '../../../..');
const dist = path.join(root, '.validators/anaf/dist');
const saftDist = path.join(root, '.validators/anaf-saft/duk_SAFT_an_luna/dist');
/** ANAF's own validators; without them the returns are checked as prepared only. */
const installed =
  DukIntegrator.available(dist) && DukIntegrator.available(saftDist) && Bun.which('java') !== null;
if (!installed) console.warn("srl-from-inputs: ANAF's validators are not installed.");

const day = 86_400_000;
const lastDay = (month: string) => {
  const [year, mm] = month.split('-').map(Number);
  return `${month}-${String(new Date(Date.UTC(year!, mm!, 0)).getUTCDate()).padStart(2, '0')}`;
};
const nextMonth = (month: string) => {
  const [year, mm] = month.split('-').map(Number);
  return mm === 12 ? `${year! + 1}-01` : `${year}-${String(mm! + 1).padStart(2, '0')}`;
};
const cents = (amount: string) =>
  BigInt(amount.replace('-', '').replace('.', '')) * (amount.startsWith('-') ? -1n : 1n);
const money = (bani: bigint) => {
  const value = bani < 0n ? -bani : bani;
  return `${bani < 0n ? '-' : ''}${value / 100n}.${String(value % 100n).padStart(2, '0')}`;
};
const sum = (amounts: string[]) => money(amounts.reduce((all, item) => all + cents(item), 0n));

/** A synthetic CNP with a valid control digit. */
function cnp(body: string) {
  const weights = [2, 7, 9, 1, 4, 6, 3, 5, 8, 2, 7, 9];
  const control = weights.reduce((all, weight, at) => all + weight * Number(body[at]), 0) % 11;
  return `${body}${control === 10 ? 1 : control}`;
}
/** A Romanian IBAN with a valid check. */
function ibanOf(bank: string, account: string) {
  const bban = `${bank}${account.padStart(16, '0')}`;
  const digits = `${bban}RO00`.replace(/[A-Z]/g, (letter) => String(letter.charCodeAt(0) - 55));
  return `RO${String(98n - (BigInt(digits) % 97n)).padStart(2, '0')}${bban}`;
}

/** A line of a bank statement as the bank prints it. */
type BankRow = {
  date: string;
  amount: string;
  ref: string;
  text: string;
  name?: string;
  iban?: string;
};
const ownIban = ibanOf('BREL', '100001');
/** The Treasury's accounts at Galati (306), by budget code: the single account, CAM, VAT. */
const treasury = {
  UNIC: ibanOf('TREZ', '3065503XXXXXXXXX'),
  CAM: ibanOf('TREZ', '30620A470300XXXX'),
  TVA: ibanOf('TREZ', '30620A100101XXXX'),
};

/** The same rows as camt.053, MT940 or the bank's CSV: what a company downloads. */
function statement(
  format: 'camt' | 'mt940' | 'csv',
  month: string,
  opening: string,
  rows: BankRow[],
) {
  const closing = sum([opening, ...rows.map((row) => row.amount)]);
  const end = lastDay(month);
  const size = (amount: string) => amount.replace('-', '');
  if (format === 'camt') {
    const balance = (code: string, amount: string, date: string) =>
      `<Bal><Tp><CdOrPrtry><Cd>${code}</Cd></CdOrPrtry></Tp><Amt Ccy="RON">${size(amount)}</Amt><CdtDbtInd>CRDT</CdtDbtInd><Dt><Dt>${date}</Dt></Dt></Bal>`;
    const entry = (row: BankRow) => {
      const paid = row.amount.startsWith('-');
      const role = paid ? 'Cdtr' : 'Dbtr';
      return `<Ntry><Amt Ccy="RON">${size(row.amount)}</Amt><CdtDbtInd>${paid ? 'DBIT' : 'CRDT'}</CdtDbtInd><Sts>BOOK</Sts><BookgDt><Dt>${row.date}</Dt></BookgDt><AcctSvcrRef>${row.ref}</AcctSvcrRef><BkTxCd><Domn><Cd>PMNT</Cd><Fmly><Cd>${/comision/i.test(row.text) ? 'MDOP' : 'ICDT'}</Cd><SubFmlyCd>${/comision/i.test(row.text) ? 'CHRG' : 'DMCT'}</SubFmlyCd></Fmly></Domn></BkTxCd><NtryDtls><TxDtls>${row.name ? `<RltdPties><${role}><Nm>${row.name}</Nm></${role}>${row.iban ? `<${role}Acct><Id><IBAN>${row.iban}</IBAN></Id></${role}Acct>` : ''}</RltdPties>` : ''}<RmtInf><Ustrd>${row.text}</Ustrd></RmtInf></TxDtls></NtryDtls></Ntry>`;
    };
    return {
      closing,
      file: `extras-${month}.xml`,
      type: 'application/xml',
      text: `<?xml version="1.0" encoding="UTF-8"?><Document xmlns="urn:iso:std:iso:20022:tech:xsd:camt.053.001.02"><BkToCstmrStmt><GrpHdr><MsgId>M-${month}</MsgId><CreDtTm>${end}T23:30:00+02:00</CreDtTm></GrpHdr><Stmt><Id>S-${month}</Id><Acct><Id><IBAN>${ownIban}</IBAN></Id><Ccy>RON</Ccy></Acct>${balance('OPBD', opening, `${month}-01`)}${balance('CLBD', closing, end)}${rows.map(entry).join('')}</Stmt></BkToCstmrStmt></Document>`,
    };
  }
  if (format === 'mt940') {
    const short = (date: string) => date.slice(2).replace(/-/g, '');
    const comma = (amount: string) => size(amount).replace('.', ',');
    return {
      closing,
      file: `extras-${month}.sta`,
      type: 'text/plain',
      text: [
        `:20:RON${month.replace('-', '')}`,
        `:25:${ownIban}`,
        ':28C:001/001',
        `:60F:C${short(`${month}-01`)}RON${comma(opening)}`,
        ...rows.flatMap((row) => [
          `:61:${short(row.date)}${row.date.slice(5).replace('-', '')}${row.amount.startsWith('-') ? 'D' : 'C'}${comma(row.amount)}NTRFNONREF//${row.ref}`,
          `:86:${[row.text, row.name, row.iban].filter(Boolean).join(' ')}`,
        ]),
        `:62F:C${short(end)}RON${comma(closing)}`,
      ].join('\n'),
    };
  }
  const comma = (amount: string) => size(amount).replace('.', ',');
  const ro = (date: string) => date.split('-').reverse().join('.');
  return {
    closing,
    file: `extras-${month}.csv`,
    type: 'text/csv',
    text: [
      `Extras de cont;${ownIban};;;;;`,
      `Sold initial;;;${comma(opening)};;;`,
      'Data;Descriere;Debit;Credit;Referinta;Partener;IBAN',
      ...rows.map((row) =>
        [
          ro(row.date),
          row.text,
          row.amount.startsWith('-') ? comma(row.amount) : '',
          row.amount.startsWith('-') ? '' : comma(row.amount),
          row.ref,
          row.name ?? '',
          row.iban ?? '',
        ].join(';'),
      ),
      `Sold final;;;${comma(closing)};;;`,
      '',
    ].join('\r\n'),
  };
}
const csvMapping = {
  separator: ';',
  encoding: 'utf-8',
  dateFormat: 'DD.MM.YYYY',
  decimal: ',',
  headerRows: 3,
  footerRows: 1,
  columns: {
    date: 'Data',
    description: ['Descriere'],
    debit: 'Debit',
    credit: 'Credit',
    reference: 'Referinta',
    counterparty: 'Partener',
    iban: 'IBAN',
  },
  balances: { from: 'cells', opening: { row: 2, column: 4 }, closing: { row: -1, column: 4 } },
};

type Movement = {
  id: string;
  amount: string;
  bookingDate: string;
  reference: string;
  counterparty: string | null;
  counterpartyAccount: string | null;
  transactionCode: string | null;
  parts:
    | {
        part: number;
        amount: string;
        counterparty: string | null;
        counterpartyAccount: string | null;
        reference: string;
      }[]
    | null;
  state: string;
};
type OpenItem = {
  id: string;
  kind: string;
  partyId: string;
  account: string;
  document: string | null;
  balance: string;
  currency: string;
  dueDate: string | null;
  position: { origin: { date: string } };
};
type Doc = { id: string; kind: string; number: string; date: string; partyId: string };
type Artifact = {
  id: string;
  kind: string;
  period: string;
  state: string;
  steps: { state: string; detail: string | null }[];
};
type Finding = { code: string; severity: string; message: string; acknowledge?: boolean };

const issues = (proposal: ProposalView, severity?: string) =>
  proposal.issues.filter((item) => !severity || item.severity === severity).map((i) => i.code);
const lines = (proposal: ProposalView) =>
  proposal.effect?.lines.map((line) => `${line.side} ${line.account} ${line.amount}`) ?? [];

/** The company's partners, all synthetic. */
const P = {
  own: '18547290',
  client: '14399840',
  shop: '26000004',
  hosting: '22334451',
  landlord: '33445560',
  wholesaler: '26000039',
};
const owner = 'Popescu Ana';
const declarant = { lastName: 'Popescu', firstName: 'Ana', role: 'Administrator' };

/** The calls made, by actor and operation. */
class Tally {
  readonly calls = new Map<string, number>();
  add(by: 'agent' | 'person', operation: string) {
    const key = `${by} ${operation}`;
    this.calls.set(key, (this.calls.get(key) ?? 0) + 1);
  }
  of(by: 'agent' | 'person') {
    return Object.fromEntries(
      [...this.calls]
        .filter(([key]) => key.startsWith(`${by} `))
        .map(([key, count]) => [key.slice(by.length + 1), count] as const)
        .sort(([a], [b]) => (a < b ? -1 : 1)),
    );
  }
}

/** The company with a simulated ANAF, an agent's grant and the calls counted. */
async function company(facts: Record<string, string> = {}) {
  const anafService = new FakeEFactura();
  anafService.pageSize = 100;
  anafService.now = Date.parse('2026-01-02T09:00:00Z');
  const taxpayers = new FakeTaxpayers();
  for (const cui of Object.values(P)) taxpayers.taxpayer(cui);
  const s = await scenario({
    cui: P.own,
    name: 'Servicii si Marfuri SRL',
    clock: () => anafService.now,
    efactura: anafService,
    taxpayers,
    ...(installed
      ? {
          declarationValidator: new AnafKits({
            general: new DukIntegrator(dist),
            saft: new DukIntegrator(saftDist, saftKitId),
          }),
        }
      : {}),
  });
  open.push(s);
  const tally = new Tally();
  let agentActor: Actor;
  let until = 0;
  const renew = async () => {
    until = anafService.now + 85 * day;
    const grant = await s.invoke<{ token: string }>(s.owner, 'agents.issue', {
      name: 'Agent contabil',
      scopes: ['inbox', 'bank', 'books', 'review', 'close', 'tax', 'payroll', 'reference'].map(
        (name) => `toolset:${name}`,
      ),
      expiresAt: new Date(until).toISOString(),
    });
    agentActor = await s.engine.agents.authenticate(grant.token, s.company.id);
  };
  await renew();
  const agent = <T = unknown>(operation: string, input: unknown = {}) => {
    tally.add('agent', operation);
    return s.invoke<T>(agentActor, operation, input);
  };
  const person = <T = unknown>(operation: string, input: unknown = {}, by: Actor = s.owner) => {
    tally.add('person', operation);
    return s.invoke<T>(by, operation, input);
  };
  const list = async <T>(operation: string, input: unknown = {}) =>
    (await s.invoke<{ items: T[] }>(agentActor, operation, input)).items;
  const file = async (filename: string, text: string, mediaType = 'application/pdf') =>
    (
      await s.invoke<{ id: string }>(s.owner, 'evidence.record', {
        filename,
        mediaType,
        base64: Buffer.from(text).toString('base64'),
      })
    ).id;
  const paper = (filename: string) => file(filename, `${filename} ${anafService.now}`);
  const settle = async (proposal: ProposalView) => {
    expect(
      proposal.issues.filter((i) => i.severity === 'block').map((i) => `${i.code} ${i.message}`),
      `${proposal.treatment} ${proposal.subject}`,
    ).toEqual([]);
    tally.add('person', 'proposals.approve');
    const approved = await s.approve(proposal, s.reviewer, issues(proposal, 'ack'));
    tally.add('agent', 'ledger.post');
    return s.invoke<ProposalView>(agentActor, 'ledger.post', {
      proposalId: approved.id,
      version: approved.version,
      effectHash: approved.effectHash,
    });
  };
  const propose = (treatment: string, input: unknown) => {
    tally.add('agent', `propose ${treatment}`);
    return s.invoke<ProposalView>(agentActor, 'proposals.propose', { treatment, input });
  };
  const c = {
    s,
    anafService,
    tally,
    agent,
    person,
    list,
    file,
    paper,
    propose,
    settle,
    book: async (treatment: string, input: unknown) => settle(await propose(treatment, input)),
    work: (input: Record<string, unknown> = {}) =>
      s.work<WorkItem>(agentActor, { limit: 200, ...input }),
    async at(date: string) {
      anafService.now = Date.parse(`${date}T09:00:00Z`);
      if (anafService.now > until - 5 * day) await renew();
    },
    /** What the worker does between two calls: due schedules, queued jobs, projectors. */
    async worker() {
      for (let round = 0; round < 30; round++) {
        await s.engine.jobs.enqueueDue();
        const ran = await s.engine.jobs.runOne();
        const projected = await s.engine.consumers.runOnce();
        const prepared = !projected && (await s.engine.preparing.runOnce());
        if (!ran && !projected && !prepared) return;
      }
    },
    proposals: () => list<ProposalView>('proposals.list', { limit: 200 }),
    async refused(run: Promise<unknown>) {
      try {
        await run;
        return null;
      } catch (error) {
        return wireError(error).error;
      }
    },
    /** An e-Factura in the SPV of its day: received from a supplier, or sent by the company's
     * own invoicing program. */
    async spv(input: XmlInput, edit: (xml: string) => string = (xml) => xml) {
      const at = anafService.now;
      anafService.now = Date.parse(`${input.date}T12:00:00Z`);
      const xml = edit(invoiceXml({ company: P.own, ...input }));
      if (input.direction === 'sale') anafService.sentElsewhere(P.own, xml);
      else anafService.deliver(P.own, xml);
      anafService.now = at;
    },
    /** A reviewed action: the agent requests it, a person approves its preview. */
    async action(operation: string, input: unknown) {
      const request = await agent<ActionView>(operation, input);
      await person(
        'actions.approve',
        { id: request.id, previewHash: request.previewHash },
        s.reviewer,
      );
      const executed = await agent<ActionView>('actions.execute', { id: request.id });
      expect(executed.status).toBe('executed');
      return request;
    },
  };
  // The configuration no input states: what a person types once.
  for (const [axis, value] of Object.entries({
    'entity.form': 'srl',
    'vat.status': 'normal_vat',
    'vat.period': 'monthly',
    'vat.cash': 'no',
    income_tax: 'micro',
    'activity.goods': 'yes',
    'regime.excluded': 'none',
    'tax.facilities': 'none',
    employer: 'yes',
    'policy.stock.valuation': 'fifo',
    'policy.stock.inventory': 'permanent',
    'policy.stock.negative': 'refuse',
    'policy.stock.retail': 'cost',
    ...facts,
  }))
    await person('profile.record', { axis, value, effectiveFrom: '2026-01-01' });
  await person('sales.seller.record', {
    details: {
      name: 'Servicii si Marfuri SRL',
      vatId: `RO${P.own}`,
      address: { lines: ['Str. Lunga 10'], city: 'Galati', subdivision: 'RO-GL', country: 'RO' },
    },
  });
  const bank = (
    await person<{ id: string }>('treasury.createAccount', {
      kind: 'bank',
      name: 'Cont curent',
      iban: ownIban,
      currency: 'RON',
      ledgerAccount: '5121',
      openedOn: '2026-01-01',
    })
  ).id;
  await c.book('ledger.general', {
    date: '2026-01-01',
    purpose: 'opening',
    reference: 'DESCHIDERE',
    description: 'Solduri de deschidere',
    evidenceId: await paper('balanta-2025.pdf'),
    lines: [
      { account: '5121', side: 'D', amount: '50000.00' },
      { account: '1012', side: 'C', amount: '1000.00' },
      { account: '1061', side: 'C', amount: '200.00' },
      { account: '1171', side: 'C', amount: '48800.00' },
    ],
  });
  const findings = async (month: string) =>
    (
      (await agent<ActionView>('periods.close.request', { month })).preview as {
        findings: Finding[];
      }
    ).findings;
  let synced = Date.parse('2025-12-31T00:00:00Z');
  let ron = '50000.00';
  return Object.assign(c, {
    bank,
    /** The first input: the SPV read up to today's midnight, UTC, and once more from the month's
     * start, as a message is found by its day. */
    async sync() {
      const today = new Date(anafService.now).toISOString();
      const to = Date.parse(`${today.slice(0, 10)}T00:00:00Z`);
      let last: { recorded: number; outcomes: Record<string, number> };
      // At most sixty days a call; more is the caller's to split.
      do {
        const until = Math.min(to, synced + 59 * day);
        last = await agent('spv.sync', {
          from: new Date(synced).toISOString(),
          to: new Date(until).toISOString(),
        });
        synced = until;
      } while (synced < to);
      synced = Date.parse(`${today.slice(0, 7)}-01T00:00:00Z`);
      return last;
    },
    /** The second input: the month's statement. */
    async bankStatement(format: 'camt' | 'mt940' | 'csv', month: string, rows: BankRow[]) {
      const made = statement(
        format,
        month,
        ron,
        [...rows].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0)),
      );
      ron = made.closing;
      const evidenceId = await file(made.file, made.text, made.type);
      if (format === 'csv')
        await agent('bank.importCsv', {
          evidenceId,
          accountId: bank,
          mapping: csvMapping,
          period: { from: `${month}-01`, to: lastDay(month) },
        });
      else await agent('bank.import', { evidenceId, financialYearId: s.year.id });
      return list<Movement>('bank.movements', { from: `${month}-01`, to: lastDay(month) });
    },
    balance: () => ron,
    /** What the close would answer now: its findings, before anybody approves it. */
    findings,
    /** A person answers for one finding of the month, in the worklist. */
    async confirm(month: string, code: string, reason: string) {
      const items = (await c.work({ kinds: ['close.finding'] })).filter(
        (item) => item.period === month && item.details.code === code,
      );
      expect(
        items.map((item) => item.period),
        `${code} ${month}`,
      ).toEqual([month]);
      await person('work.dispose', {
        id: items[0]!.id,
        fingerprint: items[0]!.fingerprint,
        disposition: 'dealt_with',
        reason,
      });
    },
    async close(month: string) {
      await agent('parties.checkStatus', { month });
      const request = await c.action('periods.close.request', { month });
      return (request.preview as { findings: Finding[] }).findings;
    },
  });
}
type Company = Awaited<ReturnType<typeof company>>;

/** Goods as a wholesaler's program writes them: the quantity in pieces, the seller's address, the
 * due date and the account to pay. */
const goods = (quantity: number) => (xml: string) =>
  xml
    .replace(/unitCode="HUR">1</, `unitCode="H87">${quantity}<`)
    .replace(
      '<cac:PostalAddress><cac:Country>',
      '<cac:PostalAddress><cbc:StreetName>Str. Depozitului 3</cbc:StreetName><cbc:CityName>Brasov</cbc:CityName><cbc:CountrySubentity>RO-BV</cbc:CountrySubentity><cac:Country>',
    )
    .replace('</cbc:IssueDate>', '</cbc:IssueDate><cbc:DueDate>2026-12-31</cbc:DueDate>')
    .replace(
      '<cac:TaxTotal>',
      `<cac:PaymentMeans><cbc:PaymentMeansCode>30</cbc:PaymentMeansCode><cac:PayeeFinancialAccount><cbc:ID>${ibanOf('BTRL', '203')}</cbc:ID></cac:PayeeFinancialAccount></cac:PaymentMeans><cac:TaxTotal>`,
    );
const vat = (net: string) => {
  const tax = money((cents(net) * 21n + 50n) / 100n);
  return { net, tax, gross: sum([net, tax]) };
};
type Asked = {
  id: string;
  kind: string;
  subject: { kind: string; id: string };
  params: { question: string; options: { value: string; label: string }[] };
};

/** A month's e-Factura messages: three purchases and two sales, with their printed references. */
async function messages(c: Company, month: string) {
  const mm = month.slice(5);
  const invoice = (
    number: string,
    dayOf: string,
    counterparty: string,
    net: string,
    name: string,
    direction: 'purchase' | 'sale' = 'purchase',
    edit?: (xml: string) => string,
  ) =>
    c.spv(
      {
        number,
        date: `${month}-${dayOf}`,
        counterparty: `RO${counterparty}`,
        direction,
        ...vat(net),
        lines: [{ rate: '21', net, name }],
      },
      edit,
    );
  await invoice(`H-${mm}`, '03', P.hosting, '500.00', 'Gazduire servere');
  await invoice(`C-${mm}`, '04', P.landlord, '1500.00', 'Chirie birou');
  await invoice(`G-${mm}`, '05', P.wholesaler, '1000.00', 'Router', 'purchase', goods(10));
  await invoice(`SM-${mm}1`, '10', P.client, '20000.00', 'Dezvoltare software', 'sale');
  await invoice(`SM-${mm}2`, '12', P.shop, '1000.00', 'Router', 'sale', goods(5));
}
/** The same invoices as the bank shows them paid. */
const invoiceRows = (month: string): BankRow[] => {
  const mm = month.slice(5);
  const row = (dayOf: string, amount: string, text: string, cui: string, account: string) => ({
    date: `${month}-${dayOf}`,
    amount,
    ref: `B${mm}${dayOf}${cui.slice(0, 3)}`,
    text,
    name: `Companie RO${cui}`,
    iban: ibanOf('BTRL', account),
  });
  return [
    row('15', '-605.00', `Plata factura H-${mm}`, P.hosting, '201'),
    row('16', '-1815.00', `Plata factura C-${mm}`, P.landlord, '202'),
    row('17', '-1210.00', `Plata factura G-${mm}`, P.wholesaler, '203'),
    row('20', '24200.00', `Contravaloare factura SM-${mm}1`, P.client, '204'),
    row('21', '1210.00', `Contravaloare factura SM-${mm}2`, P.shop, '205'),
  ];
};
const fee = (month: string): BankRow => ({
  date: `${month}-28`,
  amount: '-15.00',
  ref: `FEE${month}`,
  text: 'Comision administrare cont',
});

/** BNR's rates, a file somebody downloads: the euro of the previous year's end. The file reaches
 * the year's end too, which the engine refuses before that day, so it is imported as of it. */
const bnr = async (c: Company) => {
  c.tally.add('agent', 'fx.importBnr');
  return c.s.importRatesAhead(
    await c.file(
      'nbrfxrates.xml',
      `<?xml version="1.0" encoding="utf-8"?>
<DataSet xmlns="http://www.bnr.ro/xsd"><Header><Publisher>National Bank of Romania</Publisher><PublishingDate>2026-12-31</PublishingDate><MessageType>DR</MessageType></Header>
<Body><Subject>Reference rates</Subject><OrigCurrency>RON</OrigCurrency>
<Cube date="2025-12-31"><Rate currency="EUR">5.0800</Rate></Cube><Cube date="2026-12-31"><Rate currency="EUR">5.1000</Rate></Cube>
</Body></DataSet>`,
      'application/xml',
    ),
  );
};

describe('the two inputs alone', () => {
  test('the statement and the messages lead to proposals and questions, none of them approved', async () => {
    const c = await company();
    const month = '2026-01';
    await messages(c, month);
    await c.at('2026-02-05');
    expect((await c.sync()).outcomes).toEqual({ created: 5 });
    const movements = await c.bankStatement('camt', month, [...invoiceRows(month), fee(month)]);
    expect(movements).toHaveLength(6);
    const before = (await c.proposals()).length;
    await c.worker();

    // The bank's own code explains its fee; a first invoice of a partner is asked about, and the
    // payments naming those invoices wait for them.
    const made = (await c.proposals()).filter((item) => item.createdBy === 'system');
    expect((await c.proposals()).length).toBe(before + 1);
    expect(made.map((item) => [item.treatment, item.status, lines(item)])).toEqual([
      ['bank.settle', 'proposed', ['C 5121 15.00', 'D 627 15.00']],
    ]);
    const asked = await c.list<Asked>('questions.list', { status: 'open', limit: 200 });
    expect(asked.map((item) => [item.kind, item.subject.kind])).toEqual(
      Array.from({ length: 5 }, () => ['choice', 'document']),
    );
    const again = await c.agent<Prepared>('books.prepare');
    expect(again).toMatchObject({ proposed: [], revised: [], asked: [], complete: true });
    expect(again.waiting.filter((item) => item.subject.startsWith('movement:'))).toHaveLength(5);
    // The month's end follows from the calendar, by a schedule of its own.
    expect(await c.s.db.read((tx) => tx.select().from(schedules))).toMatchObject([
      { kind: 'preparation', actorId: 'system' },
    ]);
    expect(await c.work({ kinds: ['document.unproposed'] })).toHaveLength(5);

    // What the parsers read, the reads return: the bank's transaction code, which explained the
    // fee (CHRG), and no payment by a transfer's.
    report.push(`movement fields: ${Object.keys(movements[0]!).join(' ')}`);
    expect(movements.map((item) => item.transactionCode)).toEqual([
      ...Array.from({ length: 5 }, () => 'PMNT/ICDT/DMCT'),
      'PMNT/MDOP/CHRG',
    ]);
    expect(made[0]!.basis?.reasons).toContain('bank_code');
    const [bought] = (await c.list<Doc>('documents.list')).filter((d) => d.number === 'G-01');
    // The XML states ten pieces, the seller's address, its account and the due date.
    const read = await c.agent<{
      body: { lines: object[]; supplier: object; dueDate: string; payeeIbans: string[] };
    }>('documents.get', { id: bought!.id });
    report.push(`invoice fields: ${Object.keys(read.body).join(' ')}`);
    report.push(`invoice line fields: ${Object.keys(read.body.lines[0]!).join(' ')}`);
    expect(read.body).toMatchObject({
      dueDate: '2026-12-31',
      payeeIbans: [ibanOf('BTRL', '203')],
      lines: [{ quantity: '10', unitCode: 'H87' }],
      supplier: {
        address: {
          lines: ['Str. Depozitului 3'],
          city: 'Brasov',
          subdivision: 'RO-BV',
          country: 'RO',
        },
      },
    });
    // Today the debt does not take the due date over.
    const booked = await c.book('invoices.recognize', { documentId: bought!.id, account: '628' });
    const debt = (await c.list<OpenItem>('openItems.list', { openOnly: true })).find(
      (item) => item.document === 'G-01',
    );
    expect(booked.status).toBe('posted');
    expect(debt).toMatchObject({ balance: '-1210.00', dueDate: null });
  }, 60_000);

  test('a month with invoices unbooked, no payroll and no VAT settlement is refused, each named', async () => {
    const c = await company();
    const month = '2026-01';
    const employee = await c.person<{ id: string }>('payroll.employees.record', {
      lastName: 'Ionescu',
      firstName: 'Dan',
      cnp: cnp('190010117002'),
      healthFund: 'RO-GL',
    });
    await c.person('payroll.contracts.record', {
      employeeId: employee.id,
      number: 'CIM-1',
      startDate: '2024-03-01',
      effectiveFrom: '2024-03-01',
      dailyHours: 8,
      mainJob: true,
      occupation: '251201',
      baseSalary: '8000',
    });
    await messages(c, month);
    await c.at('2026-02-05');
    await c.sync();
    // One sale is booked, so the month holds VAT to settle; four invoices and the salary are not.
    const [sale] = (await c.list<Doc>('documents.list')).filter((d) => d.number === 'SM-011');
    await c.book('invoices.recognize', { documentId: sale!.id, account: '704' });
    // A server bought in January, whose depreciation starts in February.
    await c.agent('assets.register', {
      number: 'MF-1',
      name: 'Server',
      catalogCode: '2.2.9',
      account: '214',
      depreciationAccount: '2814',
      value: '9000.00',
      lifeMonths: 36,
      fiscalLifeMonths: 36,
      commissionedOn: '2026-01-10',
      evidenceId: await c.paper('pv.pdf'),
    });
    await c.agent('parties.checkStatus', { month });
    const premature = await c.findings(month);
    report.push(`findings of the premature close: ${JSON.stringify(premature)}`);
    // The first three are work to do; the days without a statement may also be answered for by a
    // person, as no entry moved the account in them.
    expect(premature.map((f) => [f.code, f.severity, f.acknowledge ?? false])).toEqual([
      ['EFACTURA_UNBOOKED', 'block', false],
      ['STATEMENT_MISSING', 'block', true],
      ['PAYROLL_MISSING', 'block', false],
      ['VAT_UNSETTLED', 'block', false],
    ]);
    const named = (code: string, found: Finding[]) => found.find((f) => f.code === code)!.message;
    for (const number of ['H-01', 'C-01', 'G-01', 'SM-012'])
      expect(named('EFACTURA_UNBOOKED', premature)).toContain(` ${number} `);
    expect(named('PAYROLL_MISSING', premature)).toContain('nr. CIM-1');
    expect((await c.refused(c.close(month)))?.code).toBe('BLOCKING_ISSUES');
    // The worklist says the same, before anybody asks for the close.
    const items = await c.work({});
    expect(items.filter((item) => item.kind === 'document.unproposed')).toHaveLength(4);
    expect(
      items
        .filter((item) => item.kind === 'close.finding' && item.period === month)
        .map((item) => item.details.code),
    ).toEqual(expect.arrayContaining(premature.map((f) => f.code)));
    // The month stayed open, so the forgotten purchase is booked in it and leaves the finding.
    const [late] = (await c.list<Doc>('documents.list')).filter((d) => d.number === 'H-01');
    const booked = await c.book('invoices.recognize', { documentId: late!.id, account: '628' });
    expect([booked.status, booked.effect!.date]).toEqual(['posted', '2026-01-03']);
    const left = named('EFACTURA_UNBOOKED', await c.findings(month));
    expect(left).not.toContain(' H-01 ');
    expect(left).toContain(' C-01 ');

    // February is refused too: January is open before it, January's asset depreciates from it, and
    // the bank account was moved by an entry no statement shows.
    const [second] = (await c.list<Doc>('documents.list')).filter((d) => d.number === 'SM-012');
    expect(second).toBeDefined();
    await c.book('ledger.general', {
      date: '2026-02-10',
      purpose: 'general',
      reference: 'NC-1',
      description: 'O nota din februarie',
      evidenceId: await c.paper('nota.pdf'),
      lines: [
        { account: '627', side: 'D', amount: '1.00' },
        { account: '5121', side: 'C', amount: '1.00' },
      ],
    });
    await c.at('2026-03-05');
    await c.sync();
    const february = await c.findings('2026-02');
    report.push(`findings of February: ${JSON.stringify(february)}`);
    expect(february.map((f) => [f.code, f.severity, f.acknowledge ?? false])).toEqual([
      ['EARLIER_OPEN', 'block', false],
      ['STATEMENT_MISSING', 'block', false],
      ['PAYROLL_MISSING', 'block', false],
      ['DEPRECIATION_MISSING', 'block', false],
    ]);
    expect((await c.refused(c.close('2026-02')))?.code).toBe('BLOCKING_ISSUES');

    // The year's end names all of it, by month and quarter.
    await c.at('2027-01-05');
    const review = await c.agent<{ items: { id: string; severity: string; message: string }[] }>(
      'yearend.review',
      { financialYearId: c.s.year.id },
    );
    const noticed = review.items.map((item) => item.id);
    expect(noticed).toEqual(
      expect.arrayContaining([
        'cutoff|spv',
        'work.missing|PAYROLL_MISSING|2026-01',
        'work.missing|PAYROLL_MISSING|2026-12',
        'work.missing|VAT_UNSETTLED|2026-01',
        'work.missing|MICRO_TAX_MISSING|2026-Q1',
        'work.missing|DEPRECIATION_MISSING|2026-02',
        'work.missing|DEPRECIATION_MISSING|2026-12',
      ]),
    );
    expect(noticed).not.toContain('work.missing|DEPRECIATION_MISSING|2026-01');
    report.push(
      `the year's end notices: ${review.items.map((i) => `${i.severity} ${i.id}: ${i.message}`).join(' | ')}`,
    );
  }, 60_000);
});

describe('a quarter, January to March 2026', () => {
  let c: Company;
  let anaf = '';
  let warehouse = '';
  let router = '';
  /** What the engine proposed by itself, by treatment, and what it asked. */
  const proposed: Record<string, number> = {};
  const asked: string[] = [];

  beforeAll(async () => {
    c = await company();
  });

  test('setup: what a person types once', async () => {
    anaf = (
      await c.person<{ id: string }>('parties.create', {
        kind: 'ro_public_institution',
        country: 'RO',
        name: 'ANAF',
      })
    ).id;
    await c.person('parties.create', { kind: 'ro_individual', country: 'RO', name: owner });
    for (const [lastName, firstName, code, baseSalary] of [
      ['Ionescu', 'Dan', cnp('190010117002'), '8000'],
      ['Marin', 'Elena', cnp('291030417002'), '7000'],
    ] as const) {
      const employee = await c.person<{ id: string }>('payroll.employees.record', {
        lastName,
        firstName,
        cnp: code,
        healthFund: 'RO-GL',
      });
      const contract = await c.person<{ contractId: string }>('payroll.contracts.record', {
        employeeId: employee.id,
        number: `CIM-${lastName}`,
        startDate: '2024-03-01',
        effectiveFrom: '2024-03-01',
        dailyHours: 8,
        mainJob: true,
        occupation: '251201',
        baseSalary,
      });
      await c.person('payroll.reges.record', {
        contractId: contract.contractId,
        termsSeq: 1,
        event: 'start',
        transmittedOn: '2024-02-28',
        evidenceId: await c.paper(`reges-${lastName}.pdf`),
      });
    }
    router = (
      await c.agent<{ id: string }>('stock.items.create', {
        code: 'RT-1',
        name: 'Router',
        unit: 'H87',
        account: '371',
        nc8: '85176200',
        vatCategory: 'standard',
      })
    ).id;
    warehouse = (
      await c.agent<{ id: string }>('stock.warehouses.create', {
        code: 'M1',
        name: 'Depozit',
        keeper: 'Marin Elena',
      })
    ).id;
    // The year's determinations: what the engine asks, answered by the owner.
    const figures = await c.paper('situatii-financiare-2025.pdf');
    const asked: string[] = [];
    const answers = (subject: string) => {
      const facts: Record<string, string> = { 'vat.ioss': 'none' };
      return subject.startsWith('size.category/')
        ? { value: 'micro', effectiveFrom: `${subject.slice(-4)}-01-01` }
        : { value: facts[subject], effectiveFrom: '2026-01-01' };
    };
    for (let round = 0; round < 6; round++) {
      await c.agent('determinations.propose', { year: 2026 });
      const questions = await c.list<{
        id: string;
        kind: string;
        subject: { id: string };
        params: { figures?: string[] };
      }>('questions.list', { status: 'open', limit: 200 });
      if (!questions.length) break;
      for (const question of questions) {
        asked.push(`${question.kind}/${question.subject.id}`);
        const numbers: Record<string, string> = {
          averageEmployees: '3',
          euGoodsAcquisitions: 'yes',
          distanceTurnover: '0.00',
          intrastatArrivals: '0.00',
          intrastatDispatches: '0.00',
          totalAssets: '150000.00',
        };
        const value =
          question.kind === 'year.figures'
            ? {
                values: Object.fromEntries(
                  question.params.figures!.map((name) => [name, numbers[name] ?? '420000.00']),
                ),
                evidenceIds: [figures],
              }
            : question.kind === 'micro.conditions'
              ? {
                  stateOwned: false,
                  dissolution: false,
                  excludedActivity: false,
                  shareholders: 'no_holder_over_25',
                  statementsOnTime: 'yes',
                  mandate: true,
                  established: null,
                  lateStatementsFrom: null,
                  linked: [],
                  evidenceIds: [figures],
                }
              : question.kind === 'determination.confirm'
                ? { confirm: true }
                : answers(question.subject.id);
        await c.person('questions.answer', { questionId: question.id, value });
      }
    }
    report.push(`setup, questions asked: ${asked.join(' ')}`);
    report.push(`setup, person: ${JSON.stringify(c.tally.of('person'))}`);
    c.tally.calls.clear();
  }, 60_000);

  /** Goods take a reception or an issue by item, which the agent proposes. */
  async function documents(month: string) {
    const accounts: [RegExp, Record<string, unknown>][] = [
      [/^G-/, { account: '371', quantity: '10' }],
      [/^SM-\d+2$/, { account: '707', quantity: '5' }],
    ];
    const step = await c.work({ kinds: ['document.unproposed'] });
    for (const document of await c.list<Doc>('documents.list')) {
      if (!step.some((item) => item.subject.id === document.id)) continue;
      const found = accounts.find(([pattern]) => pattern.test(document.number));
      if (!found) continue;
      const { quantity, account } = found[1];
      const booked = await c.book('invoices.recognize', {
        documentId: document.id,
        account,
        stock: { warehouseId: warehouse, lines: [{ line: '1', itemId: router, quantity }] },
      });
      if (month === '2026-01') report.push(`${document.number}: ${lines(booked).join(', ')}`);
    }
  }

  /** What the owner answers to each question the engine asks. */
  const answers: [RegExp, string][] = [
    [/factura .* nr\. H-/, '628'],
    [/factura .* nr\. C-/, '612'],
    [/factura .* nr\. SM-\d+1 /, '704'],
    // What the bank's line itself says is read beside the question, at the movement.
    [/^Ce reprezintă încasarea bancară din 08\.01\.2026/, 'open:4551'],
    // MT940 carries no code of the bank's for a fee.
    [/^Ce reprezintă plata bancară din 28\.0\d\.2026/, 'account:627'],
    [/este organul fiscal \(ANAF\)/, 'authority'],
  ];
  /** The worker runs, a person approves what it proposed and answers what it asked, until nothing
   * is left of either. */
  async function prepared() {
    for (let round = 0; round < 12; round++) {
      await c.worker();
      const own = async () =>
        (await c.proposals()).filter(
          (item) => item.createdBy === 'system' && item.status === 'proposed',
        );
      const made = await own();
      for (const { id } of made) {
        // One posting may move what another reads (the state's open items): a person approves what
        // the worklist shows as current, and the worker refreshes the rest.
        await c.s.engine.consumers.runOnce();
        const proposal = (await own()).find((item) => item.id === id);
        if (!proposal) continue;
        proposed[proposal.treatment] = (proposed[proposal.treatment] ?? 0) + 1;
        await c.settle(proposal);
      }
      const questions = await c.list<Asked>('questions.list', { status: 'open', limit: 200 });
      for (const question of questions) {
        const { question: text, options } = question.params;
        asked.push(text);
        const answer = answers.find(([pattern]) => pattern.test(text));
        const option = options.find((item) => answer && item.value.startsWith(answer[1]));
        expect(option, `${text} ${JSON.stringify(options)}`).toBeDefined();
        await c.person('questions.answer', {
          questionId: question.id,
          value: { value: option!.value },
        });
      }
      if (!made.length && !questions.length) return;
    }
    throw new Error('The engine never stopped proposing or asking.');
  }

  const salaries = new Map<string, { name: string; net: string }[]>();
  /** The bank's rows of a month beyond its invoices. */
  async function others(month: string): Promise<BankRow[]> {
    const mm = month.slice(5);
    const rows = [fee(month)];
    const previous = salaries.get(`2026-${String(Number(mm) - 1).padStart(2, '0')}`);
    for (const [at, pay] of (previous ?? []).entries())
      rows.push({
        date: `${month}-10`,
        amount: `-${pay.net}`,
        ref: `SAL${mm}${at}`,
        text: `Salariu luna anterioara`,
        name: pay.name,
        iban: ibanOf('BTRL', `30${at}`),
      });
    if (previous) {
      // The state is paid what the books say is owed to it.
      const owed = (await c.list<OpenItem>('openItems.list', { openOnly: true })).filter(
        (item) => item.partyId === anaf && item.balance.startsWith('-'),
      );
      const total = (codes: string[]) =>
        sum(
          owed
            .filter(
              (item) =>
                codes.includes(item.account) && (!item.dueDate || item.dueDate <= lastDay(month)),
            )
            .map((item) => item.balance.replace('-', '')),
        );
      for (const [ref, text, codes] of [
        ['UNIC', 'Plata cont unic', ['4315', '4316', '444']],
        ['CAM', 'Plata CAM', ['436']],
        ['TVA', 'Plata TVA', ['4423']],
      ] as const)
        rows.push({
          date: `${month}-25`,
          amount: `-${total([...codes])}`,
          ref: `${ref}${mm}`,
          text,
          name: 'Trezoreria Galati',
          iban: treasury[ref],
        });
    }
    return rows;
  }

  async function month(name: string, format: 'camt' | 'mt940' | 'csv', extra: BankRow[] = []) {
    await messages(c, name);
    // Past the term for transmitting the month's invoices (five working days).
    await c.at(`${nextMonth(name)}-10`);
    await c.sync();
    await documents(name);

    // Payroll: only a person may compute the month, though nothing differs from the contracts.
    await c.person('payroll.runs.prepare', { month: name, entries: [] });
    const rows = [...invoiceRows(name), ...(await others(name)), ...extra];
    const movements = await c.bankStatement(format, name, rows);
    expect(movements).toHaveLength(rows.length);
    await prepared();
    expect(await c.work({ kinds: ['document.unproposed', 'bank.unexplained'] })).toEqual([]);

    const payroll = (await c.proposals()).find((item) => item.subject === `payroll:${name}:1`)!;
    const parties = await c.list<{ id: string; name: string }>('parties.list');
    salaries.set(
      name,
      payroll
        .effect!.openItems.filter((item) => item.controlAccount === '421')
        .map((item) => ({
          name: parties.find((party) => party.id === item.partyId)!.name,
          net: sum(
            payroll
              .effect!.lines.filter((line) => line.openItem === item.id)
              .map((line) => (line.side === 'C' ? line.amount : `-${line.amount}`)),
          ),
        })),
    );
  }

  async function returns(name: string, kinds: string[]) {
    if (name === '2026-01') {
      const blind = await c.refused(
        c.agent('declarations.prepare', {
          kind: 'D406',
          period: name,
          options: {
            contact: { firstName: 'Ana', lastName: 'Popescu', phone: '0236000000' },
            accounts: { '612': '6123', '646': '6461' },
          },
        }),
      );
      report.push(`D406 before addresses: ${blind?.code} ${blind?.message.slice(0, 400)}`);
      expect(blind).not.toBeNull();
    }
    const details = await c.list<{ id: string; name: string; taxId: string | null; kind: string }>(
      'parties.list',
    );
    for (const party of details)
      if (party.kind === 'ro_legal_entity' && party.taxId && name === '2026-01')
        await c.agent('parties.recordDetails', {
          partyId: party.id,
          details: {
            name: party.name,
            vatId: `RO${party.taxId}`,
            address: {
              lines: ['Bd. Unirii 5'],
              city: 'Brasov',
              subdivision: 'RO-BV',
              country: 'RO',
            },
          },
        });
    const options: Record<string, Record<string, unknown>> = {
      D300: { declarant, caen: '6201', bank: 'Banca Exemplu', account: ownIban },
      D394: {
        caen: '6201',
        phone: '0236123456',
        representative: { name: owner, role: 'Administrator', address: 'Galati, Str. Lunga 10' },
        preparer: {
          kind: 'company',
          cui: P.client,
          name: 'Contabil SRL',
          capacity: 'Imputernicit',
        },
        consultation: true,
        affiliates: false,
        outsideSeries: {
          allocated: [{ series: 'SM', first: '1', last: '9999' }],
          issued: [
            { series: 'SM', first: `${Number(name.slice(5))}1`, last: `${Number(name.slice(5))}2` },
          ],
          invoices: 2,
        },
      },
      D112: { declarant, caen: '6201', phone: '0236000000' },
      D406: {
        contact: { firstName: 'Ana', lastName: 'Popescu', phone: '0236000000' },
        accounts: { '612': '6123', '646': '6461' },
      },
      D100: { declarant },
    };
    for (const kind of kinds) {
      const bare = await c.refused(c.agent('declarations.prepare', { kind, period: name }));
      if (name === '2026-01' || kind === 'D100')
        report.push(
          `${kind} without options: ${bare ? `${bare.code} ${JSON.stringify(bare.details ?? bare.message).slice(0, 300)}` : 'prepared'}`,
        );
      const artifact = await c.agent<Artifact>('declarations.prepare', {
        kind,
        period: name,
        options: options[kind],
      });
      expect(
        [artifact.kind, artifact.state, artifact.steps.at(-1)?.detail ?? null],
        `${kind} ${name}`,
      ).toEqual([kind, installed ? 'validated_official' : 'prepared', null]);
    }
  }

  test('January: camt.053, the owner lends the company money', async () => {
    await month('2026-01', 'camt', [
      {
        date: '2026-01-08',
        amount: '10000.00',
        ref: 'IMPR01',
        text: 'Imprumut asociat',
        name: owner,
        iban: ibanOf('BTRL', '900'),
      },
    ]);
    await returns('2026-01', ['D300', 'D394', 'D112', 'D406']);
    expect((await c.close('2026-01')).filter((f) => f.severity === 'block')).toEqual([]);
  }, 60_000);

  test('February: MT940, the salaries and the taxes of January paid', async () => {
    await month('2026-02', 'mt940');
    await returns('2026-02', ['D300', 'D394', 'D112', 'D406']);
    expect((await c.close('2026-02')).filter((f) => f.severity === 'block')).toEqual([]);
  }, 60_000);

  test('March: the bank’s CSV, the loan repaid, the quarter’s micro tax and D100', async () => {
    await month('2026-03', 'csv', [
      {
        date: '2026-03-18',
        amount: '-10000.00',
        ref: 'REST03',
        text: 'Restituire imprumut asociat',
        name: owner,
      },
    ]);
    // A third input: the micro tax reads the euro of 31 December, which nothing fetches while
    // the daily import is off. The engine proposes it blocked, so the reason shows, and again
    // once the rate is there.
    const micro = async () =>
      (await c.proposals()).find((item) => item.subject === 'micro:2026-Q1:1')!;
    expect(issues(await micro(), 'block')).toEqual(['FX_RATE']);
    await bnr(c);
    await prepared();
    report.push(`micro: ${lines(await micro()).join(', ')} [${issues(await micro())}]`);
    expect((await micro()).status).toBe('posted');
    await returns('2026-03', ['D300', 'D394', 'D112', 'D406', 'D100']);
    expect((await c.close('2026-03')).filter((f) => f.severity === 'block')).toEqual([]);
  }, 60_000);

  test('the measure: who did what, and what the reads alone explain', async () => {
    report.push(`quarter, person: ${JSON.stringify(c.tally.of('person'))}`);
    report.push(`quarter, agent: ${JSON.stringify(c.tally.of('agent'))}`);
    report.push(`quarter, proposed by the engine: ${JSON.stringify(proposed)}`);
    report.push(`quarter, asked: ${asked.join(' | ')}`);
    const balance = await c.s.trialBalance();
    for (const total of Object.values(balance.totals)) expect(total.debit).toBe(total.credit);
    // Every movement, tax and month-end step came from the engine; the agent booked the goods.
    expect(proposed).toEqual({
      'invoices.recognize': 9,
      'bank.settle': 24,
      'payroll.recognize': 3,
      'tax.pay': 6,
      'vat.settle': 3,
      'tax.micro': 1,
    });
    // Three partners once, the loan, ANAF, one fee without a code.
    expect(asked).toHaveLength(6);
    expect(c.tally.of('person')).toMatchObject({
      'proposals.approve': 52,
      'questions.answer': 6,
      'payroll.runs.prepare': 3,
    });
    // Both inputs cover every day and all the work is booked: the closes ask nobody to confirm.
    expect(c.tally.of('person')).not.toHaveProperty('work.dispose');
    const agent = c.tally.of('agent');
    expect(Object.keys(agent).filter((name) => name.startsWith('propose '))).toEqual([
      'propose invoices.recognize',
    ]);
    expect(agent['propose invoices.recognize']).toBe(6);
  });
});

describe('a messier month', () => {
  test('typos, missing numbers, refunds, local taxes, netted fees, two companies of one owner', async () => {
    const c = await company({ employer: 'no' });
    await c.person('parties.create', { kind: 'ro_individual', country: 'RO', name: owner });
    const second = ibanOf('BREL', '100002');
    await c.person('accounts.create', {
      code: '5121.02',
      name: 'Cont de economii',
      validFrom: '2026-01-01',
    });
    await c.person('treasury.createAccount', {
      kind: 'bank',
      name: 'Cont de economii',
      iban: second,
      currency: 'RON',
      ledgerAccount: '5121.02',
      openedOn: '2026-01-01',
    });
    const names: Record<string, string> = {
      [P.hosting]: 'Alfa Construct SRL',
      [P.landlord]: 'Alfa Invest SRL',
      [P.wholesaler]: 'Depozit Mures SRL',
      [P.client]: 'Clientul Mare SRL',
      [P.shop]: 'Magazin Mic SRL',
    };
    const deliver = (number: string, cui: string, net: string, sale = false) =>
      c.spv(
        {
          number,
          date: '2026-01-05',
          counterparty: `RO${cui}`,
          direction: sale ? 'sale' : 'purchase',
          ...vat(net),
          lines: [{ rate: '21', net, name: 'Servicii' }],
        },
        (xml) => xml.replaceAll(`Companie RO${cui}`, names[cui]!),
      );
    await deliver('AC-101', P.hosting, '500.00');
    await deliver('AC-102', P.hosting, '500.00');
    await deliver('AI-101', P.landlord, '500.00');
    await deliver('DM-7', P.wholesaler, '1000.00');
    await deliver('DM-8', P.wholesaler, '2000.00');
    await deliver('SM-1', P.client, '20000.00', true);
    await deliver('SM-2', P.client, '1000.00', true);
    await deliver('SM-3', P.shop, '1000.00', true);
    await c.at('2026-02-10');
    await c.sync();
    for (const document of await c.list<Doc>('documents.list'))
      await c.book('invoices.recognize', {
        documentId: document.id,
        account: document.kind.includes('issued') ? '704' : '628',
      });
    const parties = await c.list<{ id: string; name: string }>('parties.list');
    expect(parties.map((party) => party.name)).toContain('Alfa Construct SRL');

    // Each movement with what an accountant would book: the accounts or the invoices it settles,
    // or null where the two inputs do not tell, so any proposal is wrong.
    const local = ibanOf('TREZ', '30621A070201XXXX');
    const at = (cui: string) => ({ name: names[cui]!, iban: ibanOf('BTRL', cui) });
    const rows: [string, string, { name?: string; iban?: string }, string[] | null][] = [
      ['-605.00', 'Plata fact. AC-101', at(P.hosting), ['AC-101']],
      ['-605.00', 'plata factuta AC 102', at(P.hosting), ['AC-102']],
      ['-605.00', 'Plata factura AI-110', at(P.landlord), null],
      // Right, but asked: the invoice's lines say nothing of a rent.
      ['-605.00', 'Plata chirie', at(P.landlord), ['AI-101']],
      ['-605.00', 'Plata servicii', { name: 'Alfa' }, null],
      ['24190.00', 'Contravaloare factura SM-1', at(P.client), null],
      ['1210.00', 'Storno factura DM-7', at(P.wholesaler), null],
      ['-3630.00', 'Plata DM-7 si DM-8', at(P.wholesaler), ['DM-7', 'DM-8']],
      ['-350.00', 'Impozit local cladiri', { name: 'Primaria Galati', iban: local }, null],
      ['-200.00', 'Amenda circulatie', { name: 'Trezoreria Galati', iban: local }, null],
      ['-840.00', 'Plata TVA', { name: 'Trezoreria Galati', iban: treasury.TVA }, null],
      ['2420.00', 'Incasare SM-2 SM-3', at(P.client), null],
      ['1210.00', 'Incasare factura SM-2', at(P.shop), null],
      ['-9.00', 'Comision', {}, ['627']],
      ['605.00', 'Retur plata AC-101', at(P.hosting), null],
      ['-400.00', 'Retragere numerar ATM', {}, null],
      ['-250.00', 'POS OMV 4521 GALATI', {}, null],
      ['-4000.00', 'Salariu ianuarie', { name: 'Ionescu Dan' }, null],
      ['5000.00', 'Imprumut asociat', { name: owner }, null],
      ['-1000.00', 'Dividende 2025', { name: owner }, null],
      ['-1500.00', 'Rambursare credit', { name: 'Banca Exemplu SA' }, null],
      ['-1000.00', 'Avans contract 45/2026', at(P.wholesaler), null],
      ['-500.00', 'Proforma 1001 din 05/01/2026', { name: 'Furnizor Nou SRL' }, null],
      ['1.20', 'Dobanda', {}, null],
      [
        '-2000.00',
        'Transfer intre conturi',
        { name: 'Servicii si Marfuri SRL', iban: second },
        ['581'],
      ],
      ['-1815.00', 'Factura AC-101 pt. Alfa Invest', at(P.landlord), null],
    ];
    const movements = await c.bankStatement(
      'camt',
      '2026-01',
      rows.map(([amount, text, by], index) => ({
        date: `2026-01-${String(index + 5).padStart(2, '0')}`,
        amount,
        ref: `R${index}`,
        text,
        ...by,
      })),
    );
    expect(movements).toHaveLength(rows.length);
    await c.worker();
    const run = await c.agent<Prepared>('books.prepare');
    const proposals = new Map(
      (await c.proposals())
        .filter((item) => item.createdBy === 'system')
        .map((item) => [item.subject, item]),
    );
    const questions = await c.list<Asked>('questions.list', { status: 'open', limit: 200 });
    const items = await c.list<OpenItem>('openItems.list', {});
    const outcomes: Record<string, string[]> = { right: [], asked: [], left: [], wrong: [] };
    for (const [index, [amount, text, , truth]] of rows.entries()) {
      const movement = movements.find(
        (item) => item.bookingDate === `2026-01-${String(index + 5).padStart(2, '0')}`,
      )!;
      const proposal = proposals.get(`movement:${movement.id}`);
      const booked = proposal
        ?.effect!.lines.filter((line) => line.account !== '5121')
        .map((line) => items.find((item) => item.id === line.openItem)?.document ?? line.account)
        .sort();
      const outcome = proposal
        ? truth && JSON.stringify(booked) === JSON.stringify([...truth].sort())
          ? 'right'
          : 'wrong'
        : questions.some((question) => question.subject.id === movement.id)
          ? 'asked'
          : 'left';
      const why = [...run.left, ...run.waiting].find(
        (item) => item.subject === `movement:${movement.id}`,
      );
      outcomes[outcome]!.push(
        `${amount} ${text}${booked ? ` => ${booked.join('+')}` : ''}${why ? ` [${why.reasons.join()}]` : ''}`,
      );
    }
    for (const [outcome, list] of Object.entries(outcomes))
      report.push(`messy month, ${outcome} ${list.length}: ${list.join(' | ')}`);
    expect(outcomes.wrong).toEqual([]);
    expect([outcomes.right, outcomes.asked, outcomes.left].map((list) => list!.length)).toEqual([
      5, 11, 10,
    ]);
  }, 60_000);
});

describe('what recurs', () => {
  test('an approved template predicts the next invoice and payment, and they are proposed from it', async () => {
    const c = await company();
    const hosted = (number: string, date: string) =>
      c.spv({ number, date, counterparty: `RO${P.hosting}`, ...vat('500.00') });
    await hosted('H-1', '2026-01-03');
    await hosted('H-2', '2026-01-20');
    await hosted('H-3', '2026-02-03');
    await c.at('2026-03-02');
    await c.sync();
    for (const document of await c.list<Doc>('documents.list'))
      await c.book('invoices.recognize', { documentId: document.id, account: '628' });
    const rows = (month: string): BankRow[] => [
      { ...fee(month), date: `${month}-15`, ref: `${month}-A` },
      { ...fee(month), ref: `${month}-B` },
    ];
    for (const month of ['2026-01', '2026-02'])
      for (const movement of await c.bankStatement('camt', month, rows(month)))
        await c.book('bank.settle', {
          movementId: movement.id,
          lines: [{ account: '627', amount: '15.00' }],
        });

    // The supplier's invoices are offered as a template; the bank's fee, booked four times in two
    // months to an account without a partner, is not.
    const candidates = await c.work({ kinds: ['template.candidate'] });
    report.push(
      `template candidates: ${JSON.stringify(candidates.map((item) => item.next[0]!.inputHint))}`,
    );
    expect(candidates.map((item) => item.details.treatment)).toEqual(['invoices.recognize']);
    const approve = async (input: unknown) => {
      const request = await c.person<ActionView>('templates.request', input);
      await c.person(
        'actions.approve',
        { id: request.id, previewHash: request.previewHash },
        c.s.reviewer,
      );
      const executed = await c.person<ActionView>('actions.execute', { id: request.id });
      return (executed.result as { templateId: string }).templateId;
    };
    const invoiceTemplate = await approve({
      name: 'Gazduire',
      ...(candidates[0]!.next[0]!.inputHint as object),
    });
    const feeTemplate = await approve({
      name: 'Comision bancar',
      scope: {
        treatment: 'bank.settle',
        documentKind: 'movement.paid',
        linePattern: 'comision administrare',
      },
      mapping: { settle: 'account', account: '627' },
    });

    await hosted('H-4', '2026-03-03');
    await c.at('2026-04-02');
    await c.sync();
    await c.bankStatement('camt', '2026-03', [fee('2026-03')]);
    const before = (await c.proposals()).length;
    await c.worker();
    for (const templateId of [invoiceTemplate, feeTemplate]) {
      const performance = await c.person<{ outcomes: object[] }>('templates.performance', {
        templateId,
      });
      // The prediction is kept, pending; a reader sees its subject, not what it would book.
      expect(performance.outcomes).toMatchObject([{ outcome: 'pending', proposalId: null }]);
      expect(Object.keys(performance.outcomes[0]!)).not.toContain('predicted');
    }
    // Both are proposed from their templates, for a person to approve.
    const made = (await c.proposals()).filter((item) => item.createdBy === 'system');
    expect((await c.proposals()).length).toBe(before + 2);
    expect(made.map((item) => [item.treatment, item.basis?.template?.id, item.status])).toEqual(
      expect.arrayContaining([
        ['invoices.recognize', invoiceTemplate, 'proposed'],
        ['bank.settle', feeTemplate, 'proposed'],
      ]),
    );
    expect(await c.work({ kinds: ['document.unproposed', 'bank.unexplained'] })).toEqual([]);
  }, 60_000);
});

describe('money and documents beyond the plain invoice', () => {
  test('each case as the engine takes it today', async () => {
    const c = await company({ employer: 'no' });
    const month = '2026-01';
    await messages(c, month);
    await c.spv({
      number: 'NC-1',
      date: '2026-01-25',
      counterparty: `RO${P.hosting}`,
      credit: true,
      originalNumber: 'H-01',
      originalDate: '2026-01-03',
      ...vat('100.00'),
    });
    await c.at('2026-02-05');
    await c.sync();
    const documents = await c.list<Doc>('documents.list');
    const doc = (number: string) => documents.find((item) => item.number === number)!;
    for (const [number, account] of [
      ['H-01', '628'],
      ['C-01', '612'],
      ['SM-011', '704'],
    ] as const)
      await c.book('invoices.recognize', { documentId: doc(number).id, account });
    const individual = await c.person<{ id: string }>('parties.create', {
      kind: 'ro_individual',
      country: 'RO',
      name: owner,
    });
    const row = (ref: string, amount: string, text: string, name?: string): BankRow => ({
      date: '2026-01-20',
      amount,
      ref,
      text,
      ...(name ? { name } : {}),
    });
    const rows = [
      row('AVANS', '5000.00', 'Avans contract 12', `Companie RO${P.shop}`),
      row('FURN', '-3000.00', 'Avans comanda 7', `Companie RO${P.wholesaler}`),
      row('CARD', '-250.00', 'POS OMV 1234 Galati'),
      row('ATM', '-400.00', 'Retragere numerar ATM'),
      row('DOB', '1.20', 'Dobanda cont curent'),
      row('DOUA', '-2420.00', 'Plata facturi H-01 si C-01', 'Furnizor'),
      row('PART', '10000.00', 'Partial factura SM-011', `Companie RO${P.client}`),
      row('SCURT', '14190.00', 'Rest factura SM-011 minus comision', `Companie RO${P.client}`),
      row('GOOGLE', '-120.00', 'Card GOOGLE IRELAND LTD'),
    ];
    const movements = await c.bankStatement('camt', month, rows);
    const movement = (ref: string) =>
      movements.find((item) => item.reference === rows.find((entry) => entry.ref === ref)!.text)!;
    const parties = await c.list<{ id: string; taxId: string | null }>('parties.list');
    const party = (cui: string) => parties.find((item) => item.taxId === cui)!.id;
    const openItem = async (number: string) =>
      (await c.list<OpenItem>('openItems.list', { openOnly: true })).find(
        (item) => item.document === number,
      )!.id;
    const outcome: Record<string, string> = {};
    const attempt = async (name: string, treatment: string, input: unknown) => {
      try {
        const proposal = await c.propose(treatment, input);
        outcome[name] = proposal.effect
          ? lines(proposal).join(', ')
          : `blocked: ${issues(proposal, 'block').join(', ')}`;
        if (!proposal.effect)
          await c.agent('proposals.withdraw', {
            proposalId: proposal.id,
            reason: 'Incercare de audit',
          });
        else await c.settle(proposal);
      } catch (error) {
        const wire = wireError(error).error;
        outcome[name] =
          `refused: ${wire.code} ${JSON.stringify((wire.details as { path?: string }[] | undefined)?.map?.((d) => d.path) ?? wire.message)}`;
      }
    };
    const settle = (ref: string, input: object) => ({ movementId: movement(ref).id, ...input });

    // Money before its invoice: the advance accounts take no new item from the bank.
    await attempt('customer advance on 419', 'bank.settle', {
      ...settle('AVANS', {
        opens: [{ account: '419', partyId: party(P.shop), amount: '5000.00' }],
      }),
    });
    await attempt('customer advance on 419 as a line', 'bank.settle', {
      ...settle('AVANS', { lines: [{ account: '419', amount: '5000.00' }] }),
    });
    await attempt('customer advance on 462', 'bank.settle', {
      ...settle('AVANS', {
        opens: [{ account: '462', partyId: party(P.shop), amount: '5000.00' }],
      }),
    });
    await attempt('supplier advance on 4091', 'bank.settle', {
      ...settle('FURN', {
        opens: [{ account: '4091', partyId: party(P.wholesaler), amount: '3000.00' }],
      }),
    });
    await attempt('supplier advance on 461', 'bank.settle', {
      ...settle('FURN', {
        opens: [{ account: '461', partyId: party(P.wholesaler), amount: '3000.00' }],
      }),
    });
    // Card payments without a document: booked only as an expense, its VAT lost.
    await attempt('card, no document', 'bank.settle', {
      ...settle('CARD', { lines: [{ account: '6022', amount: '250.00' }] }),
    });
    await attempt('foreign card, no document', 'bank.settle', {
      ...settle('GOOGLE', {
        opens: [{ account: '542', partyId: individual.id, amount: '120.00' }],
      }),
    });
    await attempt('cash withdrawal to 581', 'bank.settle', {
      ...settle('ATM', { lines: [{ account: '581', amount: '400.00' }] }),
    });
    await attempt('interest received', 'bank.settle', {
      ...settle('DOB', { lines: [{ account: '766', amount: '1.20' }] }),
    });
    const [h01, c01] = [await openItem('H-01'), await openItem('C-01')];
    await attempt('one payment of two invoices', 'bank.settle', {
      ...settle('DOUA', {
        allocations: [
          { openItem: h01, amount: '605.00' },
          { openItem: c01, amount: '1815.00' },
        ],
      }),
    });
    const sale = await openItem('SM-011');
    await attempt('partial collection', 'bank.settle', {
      ...settle('PART', { allocations: [{ openItem: sale, amount: '10000.00' }] }),
    });
    // The payer's bank kept 10 lei: a negative part is not taken, so the sale stays 10 lei open.
    await attempt('collection short of a fee', 'bank.settle', {
      ...settle('SCURT', {
        allocations: [{ openItem: sale, amount: '14200.00' }],
        lines: [{ account: '627', amount: '-10.00' }],
      }),
    });
    await attempt('collection short, the rest left open', 'bank.settle', {
      ...settle('SCURT', { allocations: [{ openItem: sale, amount: '14190.00' }] }),
    });
    // The credit note names its original (BT-25) and the books hold it; the input asks for both.
    await attempt('credit note with its document only', 'invoices.credit', {
      documentId: doc('NC-1').id,
    });
    await attempt('credit note with its original and account', 'invoices.credit', {
      documentId: doc('NC-1').id,
      originalDocumentId: doc('H-01').id,
      account: '628',
    });
    // Goods without their stock lines, whose quantity the document states.
    await attempt('goods without their stock', 'invoices.recognize', {
      documentId: doc('G-01').id,
      account: '371',
    });
    for (const [name, value] of Object.entries(outcome)) report.push(`case ${name}: ${value}`);
    // No path takes money before its invoice on the advance accounts, nor a receipt net of a fee.
    expect(outcome['customer advance on 419']).toStartWith('refused: VALIDATION');
    expect(outcome['customer advance on 419 as a line']).toBe('blocked: CONTROL_ACCOUNT');
    expect(outcome['supplier advance on 4091']).toStartWith('refused: VALIDATION');
    expect(outcome['collection short of a fee']).toStartWith('refused: VALIDATION');
    expect(outcome['one payment of two invoices']).toBe(
      'C 5121 2420.00, D 401 605.00, D 401 1815.00',
    );
    expect(outcome['goods without their stock']).toBe('blocked: ACCOUNT');
  }, 60_000);

  test('a salaries batch of the bank keeps every employee it pays, and is proposed against their pay', async () => {
    const c = await company();
    await c.person('parties.create', {
      kind: 'ro_public_institution',
      country: 'RO',
      name: 'ANAF',
    });
    for (const [lastName, firstName, code, baseSalary] of [
      ['Ionescu', 'Dan', cnp('190010117002'), '8000'],
      ['Marin', 'Elena', cnp('291030417002'), '7000'],
    ] as const) {
      const employee = await c.person<{ id: string }>('payroll.employees.record', {
        lastName,
        firstName,
        cnp: code,
        healthFund: 'RO-GL',
      });
      await c.person('payroll.contracts.record', {
        employeeId: employee.id,
        number: `CIM-${lastName}`,
        startDate: '2024-03-01',
        effectiveFrom: '2024-03-01',
        dailyHours: 8,
        mainJob: true,
        occupation: '251201',
        baseSalary,
      });
    }
    const text = `<?xml version="1.0" encoding="UTF-8"?><Document xmlns="urn:iso:std:iso:20022:tech:xsd:camt.053.001.02"><BkToCstmrStmt><GrpHdr><MsgId>B</MsgId><CreDtTm>2026-02-18T23:30:00+02:00</CreDtTm></GrpHdr><Stmt><Id>B</Id><Acct><Id><IBAN>${ownIban}</IBAN></Id><Ccy>RON</Ccy></Acct>${[
      ['OPBD', '50000.00', '2026-02-01'],
      ['CLBD', '41225.00', '2026-02-18'],
    ]
      .map(
        ([code, amount, date]) =>
          `<Bal><Tp><CdOrPrtry><Cd>${code}</Cd></CdOrPrtry></Tp><Amt Ccy="RON">${amount}</Amt><CdtDbtInd>CRDT</CdtDbtInd><Dt><Dt>${date}</Dt></Dt></Bal>`,
      )
      .join(
        '',
      )}<Ntry><Amt Ccy="RON">8775.00</Amt><CdtDbtInd>DBIT</CdtDbtInd><Sts>BOOK</Sts><BookgDt><Dt>2026-02-10</Dt></BookgDt><AcctSvcrRef>BATCH</AcctSvcrRef><NtryDtls>${[
      ['Ionescu Dan', '4680.00'],
      ['Marin Elena', '4095.00'],
    ]
      .map(
        ([name, amount]) =>
          `<TxDtls><AmtDtls><TxAmt><Amt Ccy="RON">${amount}</Amt></TxAmt></AmtDtls><RltdPties><Cdtr><Nm>${name}</Nm></Cdtr></RltdPties><RmtInf><Ustrd>Salariu</Ustrd></RmtInf></TxDtls>`,
      )
      .join('')}</NtryDtls></Ntry></Stmt></BkToCstmrStmt></Document>`;
    await c.at('2026-02-20');
    await c.person('payroll.runs.prepare', { month: '2026-01', entries: [] });
    await c.worker();
    const [authority] = await c.list<Asked>('questions.list', { status: 'open', limit: 200 });
    await c.person('questions.answer', {
      questionId: authority!.id,
      value: { value: 'authority' },
    });
    await c.worker();
    const payroll = (await c.proposals()).find((item) => item.treatment === 'payroll.recognize');
    await c.settle(payroll!);
    await c.agent('bank.import', {
      evidenceId: await c.file('extras.xml', text, 'application/xml'),
      financialYearId: c.s.year.id,
    });
    const movements = await c.list<Movement>('bank.movements', {});
    expect(movements).toHaveLength(1);
    const [batch] = movements;
    expect(batch).toMatchObject({
      amount: '-8775.00',
      counterparty: null,
      parts: [
        { part: 1, amount: '-4680.00', counterparty: 'Ionescu Dan', reference: 'Salariu' },
        { part: 2, amount: '-4095.00', counterparty: 'Marin Elena', reference: 'Salariu' },
      ],
    });
    await c.worker();
    // The month's pay is what both are owed, and each is settled by its own net, to be approved.
    const settled = (await c.proposals()).find((item) => item.subject === `movement:${batch!.id}`);
    expect([
      settled!.treatment,
      settled!.status,
      settled!.createdBy,
      lines(settled!).sort(),
    ]).toEqual([
      'bank.settle',
      'proposed',
      'system',
      ['C 5121 8775.00', 'D 421 4095.00', 'D 421 4680.00'],
    ]);
  }, 60_000);
});

describe('the year’s end', () => {
  test('FY2026 closed: the months, the inventory, the provisions, the result; 2027 opened', async () => {
    const c = await company({ employer: 'no', 'activity.goods': 'no' });
    const anaf = (
      await c.person<{ id: string }>('parties.create', {
        kind: 'ro_public_institution',
        country: 'RO',
        name: 'ANAF',
      })
    ).id;
    await c.spv({
      number: 'S-1',
      date: '2026-12-10',
      direction: 'sale',
      counterparty: `RO${P.client}`,
      ...vat('20000.00'),
    });
    await c.at('2027-01-15');
    await c.sync();
    const [sale] = await c.list<Doc>('documents.list');
    await c.book('invoices.recognize', { documentId: sale!.id, account: '704' });
    // January's statement is the year's: nothing moved until December.
    const [paid] = await c.bankStatement('camt', '2026-12', [
      { date: '2026-12-20', amount: '24200.00', ref: 'IN', text: 'Incasare factura S-1' },
    ]);
    // Which public institution is ANAF is a person's to say, once.
    expect(await c.agent<Prepared>('books.prepare')).toMatchObject({
      proposed: [{ subject: `movement:${paid!.id}`, reasons: ['number', 'amount'] }],
      asked: [{ subject: `party:${anaf}`, reasons: ['authority'] }],
    });
    const [question] = await c.list<Asked>('questions.list', { status: 'open', limit: 200 });
    await c.person('questions.answer', { questionId: question!.id, value: { value: 'authority' } });
    expect(await c.agent<Prepared>('books.prepare')).toMatchObject({
      proposed: [{ subject: 'vat.settle:2026-12:1' }],
      waiting: [{ subject: 'micro:2026-Q4:1', reasons: ['bank'] }],
    });
    for (const proposal of await c.proposals())
      if (proposal.status === 'proposed') await c.settle(proposal);
    await bnr(c);
    await c.book('tax.micro', { quarter: '2026-Q4', date: '2026-12-31', authorityId: anaf });
    c.tally.calls.clear();

    const review = async () =>
      (
        await c.agent<{ items: { id: string; severity: string; message: string }[] }>(
          'yearend.review',
          { financialYearId: c.s.year.id },
        )
      ).items;
    report.push(
      `year-end review: ${(await review()).map((i) => `${i.severity} ${i.id}`).join(' | ')}`,
    );
    const steps = await c.work({ kinds: ['yearend.review'] });
    report.push(
      `year-end steps: ${steps.map((item) => `${item.subject.id} -> ${item.next.map((n) => `${n.by}:${n.operation}`).join('+')}`).join(' | ')}`,
    );
    // The lists of the inventory: the bank's balance retyped from the statement already imported.
    await c.agent('documents.record', {
      evidenceId: await c.file('inventar.txt', 'Liste de inventariere 31.12.2026', 'text/plain'),
      kind: 'inventory.list',
      body: {
        title: 'Liste de inventariere la 31.12.2026',
        company: { name: 'Servicii si Marfuri SRL', taxId: P.own },
        date: '2026-12-31',
        commission: { decision: '1', decisionDate: '2026-12-01', members: [owner] },
        bank: [{ account: '5121', currency: 'RON', balance: c.balance() }],
      },
    });
    const ask = async (kind: string, value: unknown) => {
      const asked = await c.agent<{ id: string }>('questions.ask', {
        kind,
        subject: { kind: 'company', id: 'company' },
        params: { year: 2026 },
      });
      await c.person('questions.answer', { questionId: asked.id, value });
    };
    await ask('provisions.review', { none: true, evidenceIds: [await c.paper('analiza.pdf')] });
    report.push(`left: ${(await review()).map((i) => `${i.severity} ${i.id}`).join(' | ')}`);
    const closing = await c.book('year.closeResult', {
      yearEnd: '2026-12-31',
      evidenceId: await c.paper('nota.pdf'),
    });
    report.push(`result: ${lines(closing).join(', ')}`);
    expect((await review()).filter((item) => item.severity === 'block')).toEqual([]);

    // December's close needs January's first; empty months are covered by it.
    // The only statement is December's, so the owner answers twice for the days before it.
    for (const month of ['2026-01', '2026-12']) {
      const asked = await c.findings(month);
      expect(asked.map((f) => [f.code, f.acknowledge])).toEqual([['STATEMENT_MISSING', true]]);
      await c.confirm(month, 'STATEMENT_MISSING', 'Contul nu a avut mișcări în aceste zile.');
      await c.close(month);
    }
    expect(c.tally.of('person')).toMatchObject({ 'work.dispose': 2 });
    await c.action('years.close.request', { financialYearId: c.s.year.id });
    const next = await c.person<{ id: string }>('years.create', {
      kind: 'financial',
      label: '2027',
      from: '2027-01-01',
      to: '2027-12-31',
    });
    expect(await c.agent('years.opening', { financialYearId: next.id })).toMatchObject({
      closed: true,
      matches: true,
      differences: [],
    });
    const annual: string[] = [];
    for (const kind of ['S1005', 'D406'])
      annual.push(
        `${kind} 2026: ${(await c.refused(c.agent('declarations.prepare', { kind, period: '2026' })))?.code ?? 'prepared'}`,
      );
    const transfer = await c.propose('year.transferResult', {
      yearEnd: '2026-12-31',
      evidenceId: await c.paper('hotarare-aga.pdf'),
    });
    report.push(
      `2027: ${annual.join(' | ')} | transfer ${lines(transfer).join(', ')} [${issues(transfer)}]`,
    );
    report.push(`year-end, person: ${JSON.stringify(c.tally.of('person'))}`);
    report.push(`year-end, agent: ${JSON.stringify(c.tally.of('agent'))}`);
  }, 60_000);
});
