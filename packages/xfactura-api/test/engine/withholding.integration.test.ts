import { afterAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { migrate } from 'drizzle-orm/libsql/migrator';
import * as withholdingAgent from 'xfactura-core/ro/withholding/agent';
import { questionKindIds } from 'xfactura-core/questions/kinds';
import { sourceXml, type XmlElement } from 'xfactura-core/xml';
import { DukIntegrator } from '../../source/engine/adapters/declaration-validator';
import type { Database } from '../../source/engine/db/database';
import { ensureInvariants } from '../../source/engine/db/invariants';
import { workKinds } from '../../source/engine/kernel/work';
import type { ProposalView } from '../../source/engine/kernel/views';
import { journal, scenario, type Scenario } from './scenario';
import { formatsThrough2026 } from './fixtures/formats';
import type { ReturnFormats } from 'xfactura-core/ro/declarations/formats';

const open: Scenario[] = [];
afterAll(async () => {
  await Promise.all(open.map((s) => s.dispose()));
});

const general = path.join(import.meta.dir, '../../../..', '.validators/anaf/dist');
// ANAF's DUKIntegrator for D100, D205 and D207 (D406's SAF-T kit runs in d406.integration):
// without it or Java the official tests are skipped, never passed.
const official = DukIntegrator.available(general) && Bun.which('java') ? test : test.skip;

const cui = '18547290';
const iban = 'RO49AAAA1B31007593840000';
const declarant = { lastName: 'Popescu', firstName: 'Ana', role: 'Administrator' };

type Artifact = {
  id: string;
  state: string;
  evidenceId: string;
  steps: { state: string; detail: string | null }[];
};

/** A synthetic CNP with a valid control digit. */
const cnp = (body: string) => {
  const weights = [2, 7, 9, 1, 4, 6, 3, 5, 8, 2, 7, 9];
  const control =
    weights.reduce((sum, weight, index) => sum + weight * Number(body[index]), 0) % 11;
  return `${body}${control === 10 ? 1 : control}`;
};

const lines = (proposal: ProposalView) =>
  proposal.effect?.lines.map((line) => `${line.side} ${line.account} ${line.amount}`);
const codes = (proposal: ProposalView) => proposal.issues.map((issue) => issue.code);
/** What a posting withheld, as its explanation records it. */
const withheldOf = (proposal: ProposalView) =>
  (proposal.effect!.explanation.details as { withholding: Record<string, unknown> }).withholding;

/** A company outside VAT with 100,000 lei of retained profit, its details, a bank account, the
 * tax authority, an individual (landlord, author and shareholder) and a Romanian company; on the
 * registry's layouts unless given (the D205 and D207 of 2026 have none verified). */
async function company(
  validator?: DukIntegrator,
  migrate?: (db: Database) => Promise<void>,
  formats?: ReturnFormats,
) {
  const s = await scenario({
    cui,
    ...(formats ? { formats } : {}),
    ...(validator ? { declarationValidator: validator } : {}),
    ...(migrate ? { migrate } : {}),
  });
  open.push(s);
  await s.invoke(s.owner, 'sales.seller.record', {
    details: {
      name: 'Exemplu Servicii SRL',
      vatId: `RO${cui}`,
      address: { lines: ['Str. Lungă 10'], city: 'Galați', subdivision: 'RO-GL', country: 'RO' },
    },
  });
  await s.invoke(s.owner, 'treasury.createAccount', {
    kind: 'bank',
    name: 'Cont curent',
    iban,
    currency: 'RON',
    ledgerAccount: '5121',
    openedOn: '2026-01-01',
  });
  await s.book(
    'ledger.general',
    journal(
      (await s.evidence('balanta-deschidere.pdf')).id,
      [
        { account: '5121', side: 'D', amount: '100000.00' },
        { account: '1171', side: 'C', amount: '100000.00' },
      ],
      { date: '2026-01-01', purpose: 'opening' },
    ),
  );
  const party = (kind: string, name: string, extra: Record<string, string> = {}) =>
    s.invoke<{ id: string }>(s.owner, 'parties.create', {
      kind,
      country: 'RO',
      name,
      ...extra,
    });
  const anaf = await party('ro_public_institution', 'ANAF');
  const person = await party('ro_individual', 'Popescu Ana');
  await s.invoke(s.owner, 'parties.recordCnp', { partyId: person.id, cnp: cnp('285072217002') });
  const holding = await party('ro_legal_entity', 'Holding Exemplu SRL', { taxId: '14399840' });
  const book = async (treatment: string, input: unknown, acknowledge: string[] = []) =>
    s.post(await s.approve(await s.propose(treatment, input), s.reviewer, acknowledge));
  const prepare = (
    kind: string,
    period: string,
    options: Record<string, unknown> = { declarant },
  ) => s.invoke<Artifact>(s.owner, 'declarations.prepare', { kind, period, options });
  const summary = (artifact: Artifact) =>
    JSON.parse(artifact.steps[0]!.detail!) as Record<string, unknown>;
  const fileOf = async (artifact: Artifact) => {
    const { base64 } = await s.invoke<{ base64: string }>(s.owner, 'evidence.get', {
      id: artifact.evidenceId,
    });
    return sourceXml(new Uint8Array(Buffer.from(base64, 'base64')));
  };
  return { s, anaf, person, holding, book, prepare, summary, fileOf };
}

/** The rent of a month owed to the landlord, then paid with its tax withheld. */
async function rent(
  books: Awaited<ReturnType<typeof company>>,
  period: string,
  amount: string,
  paid: string,
) {
  const { s, anaf, person, book } = books;
  const owed = await book('payees.recognize', {
    kind: 'rent',
    partyId: person.id,
    evidenceId: (await s.evidence('contract-inchiriere.pdf')).id,
    date: `${period}-28`,
    period,
    amount,
    account: '612',
  });
  const tax = await book('payees.withhold', {
    openItem: owed.effect!.openItems[0]!.id,
    date: paid,
    gross: amount,
    authorityId: anaf.id,
  });
  return { owed, tax };
}

const children = (node: XmlElement, local: string): XmlElement[] =>
  node.children.flatMap((child) => (child.local === local ? [child] : children(child, local)));
const attribute = (node: XmlElement, name: string) => node.attributes[name];

describe('rent paid to an individual', () => {
  test('612 = 462 from the contract, 10% of the gross less 20% withheld at payment (462 = 446)', async () => {
    const books = await company();
    const { s, anaf, person, holding, book } = books;
    const proposed = await s.propose('payees.recognize', {
      kind: 'rent',
      partyId: person.id,
      evidenceId: (await s.evidence('contract-inchiriere.pdf')).id,
      date: '2026-03-31',
      period: '2026-03',
      amount: '2500.00',
      account: '612',
    });
    expect(lines(proposed)).toEqual(['D 612 2500.00', 'C 462 2500.00']);
    const owed = await s.post(await s.approve(proposed));
    const item = owed.effect!.openItems[0]!.id;
    const withheld = await s.propose('payees.withhold', {
      openItem: item,
      date: '2026-04-05',
      gross: '2500.00',
      authorityId: anaf.id,
    });
    // 2,500 − 20% = 2,000 net, 10% of it: 200 lei, due by 25 May with April's D100 (art. 84^1
    // alin. (6), `ro.deadline.D100.withholding`).
    expect(lines(withheld)).toEqual(['D 462 200.00', 'C 446 200.00']);
    expect(withheld.effect!.openItems.map((entry) => entry.dueDate)).toEqual(['2026-05-25']);
    expect(codes(withheld)).toEqual(['RENT_CASS']);
    expect(withheldOf(withheld)).toEqual({
      type: '628',
      taxCode: '628010',
      regime: 'domestic',
      rate: '10',
      base: '200000',
      gross: '250000',
      tax: '20000',
      annual: 'D205',
    });
    await s.post(await s.approve(withheld));
    // A company's rent is invoiced, not withheld; rent of another account is refused.
    const refused = await s.propose('payees.recognize', {
      kind: 'rent',
      partyId: holding.id,
      evidenceId: (await s.evidence('contract-2.pdf')).id,
      date: '2026-03-31',
      period: '2026-03',
      amount: '1000.00',
      account: '628',
    });
    expect(codes(refused)).toEqual(['BENEFICIARY', 'ACCOUNT']);
    // Paying more than owed is refused.
    const second = await book('payees.recognize', {
      kind: 'rent',
      partyId: person.id,
      evidenceId: (await s.evidence('contract-3.pdf')).id,
      date: '2026-04-30',
      period: '2026-04',
      amount: '1234.56',
      account: '612',
    });
    const over = await s.propose('payees.withhold', {
      openItem: second.effect!.openItems[0]!.id,
      date: '2026-05-05',
      gross: '2000.00',
      authorityId: anaf.id,
    });
    expect(codes(over)).toEqual(['AMOUNT']);
    // 1,234.56 − 246.91 = 987.65 net; 98.765 lei, withheld as 99 lei.
    const odd = await s.revise('payees.withhold', over, {
      openItem: second.effect!.openItems[0]!.id,
      date: '2026-05-05',
      gross: '1234.56',
      authorityId: anaf.id,
    });
    expect(lines(odd)).toEqual(['D 462 99.00', 'C 446 99.00']);
  });

  test('paid in cash, the rent owed is known to be rent; money the person lends on 462 is asked about', async () => {
    const books = await company();
    const { s, person, book } = books;
    await book(
      'ledger.general',
      journal(
        (await s.evidence('cec-numerar.pdf')).id,
        [
          { account: '5311', side: 'D', amount: '5000.00' },
          { account: '5121', side: 'C', amount: '5000.00' },
        ],
        { date: '2026-04-01' },
      ),
    );
    const { owed } = await rent(books, '2026-03', '2500.00', '2026-04-05');
    const cash = async (input: Record<string, unknown>) =>
      s.propose('cash.record', {
        account: '5311',
        date: '2026-04-05',
        partyId: person.id,
        evidenceId: (await s.evidence(`${String(input.number)}.pdf`)).id,
        ...input,
      });
    // The net after the 200 lei of tax withheld.
    const item = owed.effect!.openItems[0]!.id;
    const paid = await cash({
      direction: 'payment',
      number: 'DP-1',
      allocations: [{ openItem: item, amount: '2300.00' }],
    });
    expect(codes(paid)).toEqual([]);
    expect(lines(paid)).toEqual(['C 5311 2300.00', 'D 462 2300.00']);
    const lent = await cash({
      direction: 'receipt',
      number: 'C-1',
      opens: [{ account: '462', amount: '100.00' }],
    });
    expect(codes(lent)).toEqual(['CASH_FINANCING']);
    const borrowed = await s.post(await s.approve(lent, s.reviewer, ['CASH_FINANCING']));
    // Paid back together with the rent: only what was lent is asked about.
    const both = await cash({
      direction: 'payment',
      number: 'DP-2',
      allocations: [
        { openItem: item, amount: '2300.00' },
        { openItem: borrowed.effect!.openItems[0]!.id, amount: '100.00' },
      ],
    });
    expect(codes(both)).toEqual(['CASH_FINANCING']);
    expect(both.issues[0]!.message).toContain('100.00 lei în numerar');
  });

  test('a rent’s tax booked without its gross is read back with the flat expenses', async () => {
    const books = await company();
    const { s, anaf, person, book } = books;
    const owed = await book('payees.recognize', {
      kind: 'rent',
      partyId: person.id,
      evidenceId: (await s.evidence('contract-inchiriere.pdf')).id,
      date: '2026-03-31',
      period: '2026-03',
      amount: '1000.00',
      account: '612',
    });
    const openItem = owed.effect!.openItems[0]!.id;
    await s.book(
      'ledger.general',
      journal(
        (await s.evidence('nota-impozit.pdf')).id,
        [
          { account: '462', side: 'D', amount: '32.00', openItem },
          { account: '446', side: 'C', amount: '32.00', newItem: 't' },
        ],
        { date: '2026-04-05', newItems: [{ ref: 't', partyId: anaf.id }] },
      ),
    );
    const withhold = (date: string, gross: string) =>
      s.propose('payees.withhold', { openItem, date, gross, authorityId: anaf.id });
    // 32 lei of tax: 10% of the 80% of at least 393.75. At 10% of the whole, 315 would be read.
    expect(codes(await withhold('2026-04-07', '600.00'))).not.toContain('ALREADY_WITHHELD');
    const over = await withhold('2026-04-08', '650.00');
    expect(codes(over)).toEqual(['ALREADY_WITHHELD']);
    expect(over.issues[0]!.message).toContain('aproximativ');
  });

  test('a rent paid in two parts is taxed on its gross once, never on the net left', async () => {
    const books = await company();
    const { s, anaf, person, book } = books;
    const owed = await book('payees.recognize', {
      kind: 'rent',
      partyId: person.id,
      evidenceId: (await s.evidence('contract-inchiriere.pdf')).id,
      date: '2026-03-31',
      period: '2026-03',
      amount: '1000.00',
      account: '612',
    });
    const withhold = (date: string, gross: string) =>
      s.propose('payees.withhold', {
        openItem: owed.effect!.openItems[0]!.id,
        date,
        gross,
        authorityId: anaf.id,
      });
    // 400 − 20% = 320, 10%: 32. The rest, 600 − 20% = 480: 48.
    await s.post(await s.approve(await withhold('2026-04-05', '400.00')));
    expect(codes(await withhold('2026-04-06', '968.00'))).toEqual(['ALREADY_WITHHELD']);
    const rest = await withhold('2026-04-07', '600.00');
    expect(lines(rest)).toEqual(['D 462 48.00', 'C 446 48.00']);
    expect(rest.effect!.lines[0]!.memo).toBe('Venit brut 600.00 lei');
    await s.post(await s.approve(rest));
    expect(codes(await withhold('2026-04-08', '920.00'))).toEqual(['ALREADY_WITHHELD']);
  });

  official(
    "the month's D100 (628) and the year's D205 (tip 29) pass ANAF's validator; the calendar lists both",
    async () => {
      // The D205 of 2026, in the layout of 2025: the engine refuses it until someone verifies one.
      const books = await company(new DukIntegrator(general), undefined, formatsThrough2026);
      const { s, prepare, summary, fileOf } = books;
      await rent(books, '2026-03', '2500.00', '2026-04-05');
      await rent(books, '2026-04', '2500.00', '2026-05-05');
      const april = await prepare('D100', '2026-04');
      expect(summary(april).obligations).toEqual(['628']);
      expect(april.state).toBe('validated_official');
      const obligation = children(await fileOf(april), 'obligatie')[0]!;
      expect(
        ['cod_oblig', 'cod_bugetar', 'scadenta', 'suma_dat', 'suma_plata'].map((name) =>
          attribute(obligation, name),
        ),
      ).toEqual(['628', '5503XXXXXX', '25.05.2026', '200', '200']);
      const d205 = await prepare('D205', '2026', { declarant, paidAs: 'gross' });
      expect([d205.state, d205.steps.at(-1)?.detail ?? null]).toEqual(['validated_official', null]);
      const record = children(await fileOf(d205), 'benef')[0]!;
      expect(
        ['tip_venit1', 'tip_plata', 'Rezid', 'baza1', 'imp1', 'VB', 'GAR'].map((name) =>
          attribute(record, name),
        ),
      ).toEqual(['29', '2', '1', '4000', '400', '0', '0']);
      const calendar = await s.invoke<{
        items: { kind: string; period: string; deadline: string }[];
      }>(s.owner, 'obligations.calendar', { from: '2026-04', to: '2026-12' });
      const returns = calendar.items.map((item) => `${item.kind} ${item.period} ${item.deadline}`);
      expect(returns).toContain('D100 2026-04 D100.withholding');
      expect(returns).toContain('D100 2026-05 D100.withholding');
      expect(returns).toContain('D205 2026 D205');
    },
    180_000,
  );
});

describe('intellectual property paid to an individual', () => {
  test('10% of the gross less 40%, declared in D112: the facts of the contract are asked, and the closure lists D112 as unsupported', async () => {
    const { s, anaf, person, book, prepare } = await company();
    const owed = await book('payees.recognize', {
      kind: 'royalties',
      partyId: person.id,
      evidenceId: (await s.evidence('contract-cesiune.pdf')).id,
      date: '2026-04-30',
      period: '2026-04',
      amount: '10000.00',
      account: '628',
    });
    expect(lines(owed)).toEqual(['D 628 10000.00', 'C 462 10000.00']);
    const item = owed.effect!.openItems[0]!.id;
    const input = { openItem: item, date: '2026-05-10', gross: '10000.00', authorityId: anaf.id };
    const asked = await s.propose('payees.withhold', input);
    expect(codes(asked)).toEqual(['IP_FACTS']);
    const contributions = await s.revise('payees.withhold', asked, {
      ...input,
      royalties: { contributionsByContract: true, realSystem: false, collectiveShare: false },
    });
    expect(codes(contributions)).toEqual(['IP_CONTRIBUTIONS']);
    const withheld = await s.revise('payees.withhold', contributions, {
      ...input,
      royalties: { contributionsByContract: false, realSystem: false, collectiveShare: false },
    });
    // 10,000 − 40% = 6,000 net, 10%: 600 lei, due by 25 June with May's D112 (art. 72 alin. (5),
    // art. 132 alin. (2)).
    expect(lines(withheld)).toEqual(['D 462 600.00', 'C 446 600.00']);
    expect(withheld.effect!.openItems.map((entry) => entry.dueDate)).toEqual(['2026-06-25']);
    expect(codes(withheld)).toEqual(['IP_D112']);
    await s.post(await s.approve(withheld));
    // Not in D100 nor D205: the month has nothing for D100.
    expect(JSON.stringify(await s.refused(prepare('D100', '2026-05')))).toContain('D100_NOTHING');
    const closure = await s.invoke<{
      status: string;
      unsupported: { trigger: string; missingCapabilities: string[] }[];
    }>(s.owner, 'closure.evaluate', { from: '2026-05', to: '2026-05' });
    expect(closure.status).toBe('UNSUPPORTED');
    expect(closure.unsupported.map((item) => item.trigger)).toContain('D112_INTELLECTUAL_PROPERTY');
  });
});

const migrations = path.join(import.meta.dir, '../../source/engine/db/migrations');

/** The columns migration 0031 adds to tables the engine writes (approvals, decisions and policies
 * record the acting agent): added to older books, so that today's engine runs on them, and taken
 * off again before the books are migrated. Dropping a column checks every trigger, today's among
 * them, against the older schema: the invariants go first, and the migration installs them. */
const agentColumns = ['acc_approvals', 'acc_action_decisions', 'acc_posting_policies'];
const withoutAgentColumns = async (db: Database) => {
  const triggers = await db.client.execute(
    "SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'inv\\_%' ESCAPE '\\'",
  );
  for (const row of triggers.rows) await db.client.execute(`DROP TRIGGER ${String(row.name)}`);
  for (const table of agentColumns)
    await db.client.execute(`ALTER TABLE ${table} DROP COLUMN agent_id`);
};

/** Gives a new database the migrations up to `last` and the invariants: books created before the
 * migrations after it. */
const migratedTo = (last: string) => async (db: Database) => {
  const folder = await mkdtemp(path.join(tmpdir(), 'xfactura-migrations-'));
  try {
    await cp(migrations, folder, { recursive: true });
    const file = path.join(folder, 'meta/_journal.json');
    const journal = JSON.parse(await readFile(file, 'utf8')) as { entries: { tag: string }[] };
    const end = journal.entries.findIndex((entry) => entry.tag === last);
    expect(end).toBeGreaterThan(0);
    await writeFile(
      file,
      JSON.stringify({ ...journal, entries: journal.entries.slice(0, end + 1) }),
    );
    await db.initialize();
    await migrate(db.orm, { migrationsFolder: folder });
    if (last < '0031')
      for (const table of agentColumns)
        await db.client.execute(`ALTER TABLE ${table} ADD agent_id text`);
    await ensureInvariants(db.client);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
};

describe('interim dividends', () => {
  test('463 = 456 within the distributable profit, taxed when paid, regularized 457 = 463 against the annual dividends', async () => {
    const { s, anaf, person, holding, book } = await company();
    await book(
      'ledger.general',
      journal(
        (await s.evidence('incasari.pdf')).id,
        [
          { account: '5121', side: 'D', amount: '30000.00' },
          { account: '704', side: 'C', amount: '30000.00' },
        ],
        { date: '2026-05-15' },
      ),
    );
    const interim = (amounts: [string, string]) =>
      s.invoke<{ id: string }>(s.owner, 'evidence.record', {
        filename: 'situatii-interimare.pdf',
        mediaType: 'application/pdf',
        base64: Buffer.from(`interim ${amounts.join(' ')}`).toString('base64'),
      });
    const input = async (amounts: [string, string]) => ({
      date: '2026-08-10',
      evidenceId: (await s.evidence('hotarare-aga-interimar.pdf')).id,
      statementsEvidenceId: (await interim(amounts)).id,
      quarterEnd: '2026-06-30',
      reserves: '1500.00',
      fromReserves: '0.00',
      shareholders: [
        { partyId: person.id, amount: amounts[0] },
        { partyId: holding.id, amount: amounts[1] },
      ],
    });
    // 30,000 profit + 100,000 retained − 1,500 reserves = 128,500 distributable.
    const tooMuch = await s.propose('dividends.interim', await input(['120000.00', '10000.00']));
    expect(codes(tooMuch)).toEqual(['DISTRIBUTABLE']);
    const proposed = await s.propose('dividends.interim', await input(['20000.00', '10000.00']));
    expect(lines(proposed)).toEqual([
      'D 463 20000.00',
      'C 456 20000.00',
      'D 463 10000.00',
      'C 456 10000.00',
    ]);
    expect(codes(proposed)).toEqual(['INTERIM_STATEMENTS']);
    const distributed = await s.post(await s.approve(proposed, s.reviewer, ['INTERIM_STATEMENTS']));
    const owedTo = (partyId: string) =>
      distributed.effect!.openItems.find(
        (item) => item.partyId === partyId && item.controlAccount === '456',
      )!.id;
    // Paid on 20 August: 16% withheld from the individual at the interim decision's rate.
    const paid = await s.propose('dividends.withhold', {
      distributionEntryId: distributed.entry!.id,
      openItem: owedTo(person.id),
      date: '2026-08-20',
      gross: '20000.00',
      authorityId: anaf.id,
    });
    expect(lines(paid)).toEqual(['D 456 3200.00', 'C 446 3200.00']);
    expect(paid.effect!.explanation.details).toMatchObject({ interim: true, rate: '16' });
    await s.post(await s.approve(paid));

    // The year's statements are approved in 2027: the annual dividends regularize the interim.
    for (const kind of ['financial', 'fiscal'])
      await s.invoke(s.owner, 'years.create', {
        kind,
        label: '2027',
        from: '2027-01-01',
        to: '2027-12-31',
      });
    const annual = async (amounts: [string, string]) =>
      book('dividends.distribute', {
        date: '2027-05-10',
        evidenceId: (await s.evidence(`hotarare-aga-2027-${amounts[0]}.pdf`)).id,
        shareholders: [
          { partyId: person.id, amount: amounts[0] },
          { partyId: holding.id, amount: amounts[1] },
        ],
      });
    const small = await annual(['15000.00', '10000.00']);
    const excess = await s.propose('dividends.regularize', {
      distributionEntryId: small.entry!.id,
      interimEntryIds: [distributed.entry!.id],
      date: '2027-05-10',
    });
    expect(codes(excess)).toEqual(['INTERIM_EXCESS']);
    const full = await annual(['25000.00', '10000.00']);
    const regularized = await s.propose('dividends.regularize', {
      distributionEntryId: full.entry!.id,
      interimEntryIds: [distributed.entry!.id],
      date: '2027-05-10',
    });
    expect(lines(regularized)).toEqual([
      'D 457 20000.00',
      'C 463 20000.00',
      'D 457 10000.00',
      'C 463 10000.00',
    ]);
    await s.post(await s.approve(regularized));
    // 463 is settled by the interim dividends; what the annual dividends add (5,000 lei to the
    // individual) is paid from 457 with its tax, the interim ones still owed from 456.
  });

  test('books created before 463: migration 0025 adds it, with the controls of 456 and 463 where nothing was posted', async () => {
    const { s, person, holding, book } = await company(undefined, migratedTo('0024_tax_account'));
    // A second company of the same books, which booked its subscribed capital on 456.
    const other = await s.engine.companies.create(s.owner.actorId, randomUUID(), {
      name: 'Alta SRL',
      cui: '14399840',
      year: 2026,
    });
    const otherOwner = { actorId: s.owner.actorId, companyId: other.id };
    // The charts as company creation seeded them before: without 463, 456 without a control.
    for (const statement of [
      'DROP TRIGGER inv_account_update',
      'DROP TRIGGER inv_acc_accounts_no_delete',
      "DELETE FROM acc_accounts WHERE code = '463'",
      "UPDATE acc_accounts SET control_kind = NULL WHERE code = '456'",
    ])
      await s.db.client.execute(statement);
    await ensureInvariants(s.db.client);
    const before = await s.propose('dividends.interim', {
      date: '2026-08-10',
      evidenceId: (await s.evidence('hotarare-aga-interimar.pdf')).id,
      statementsEvidenceId: (await s.evidence('situatii-interimare.pdf')).id,
      quarterEnd: '2026-06-30',
      reserves: '0.00',
      fromReserves: '0.00',
      shareholders: [{ partyId: person.id, amount: '1000.00' }],
    });
    expect(codes(before)).toContain('ACCOUNT_UNKNOWN');
    const capital = await s.invoke<ProposalView>(otherOwner, 'ledger.general.propose', {
      ...journal(
        (
          await s.invoke<{ id: string }>(otherOwner, 'evidence.record', {
            filename: 'act-constitutiv.pdf',
            mediaType: 'application/pdf',
            base64: Buffer.from('capital subscris').toString('base64'),
          })
        ).id,
        [
          { account: '456', side: 'D', amount: '200.00' },
          { account: '1011', side: 'C', amount: '200.00' },
        ],
        { date: '2026-01-05' },
      ),
    });
    await s.post(await s.approve(capital, otherOwner), otherOwner);

    await withoutAgentColumns(s.db);
    await s.db.migrate();
    const chart = async (companyId: string) =>
      (
        await s.db.client.execute({
          sql: `SELECT code, parent_code, name, nature, postable, control_kind, valid_from, chart_version
                FROM acc_accounts WHERE company_id = ? AND code IN ('456', '463') ORDER BY code`,
          args: [companyId],
        })
      ).rows.map((row) => ({ ...row }));
    const added = {
      code: '463',
      parent_code: '46',
      name: 'Creanțe reprezentând dividende repartizate în cursul exercițiului financiar',
      nature: 'debit',
      postable: 1n,
      control_kind: 'receivable',
      valid_from: '2018-09-17',
      chart_version: 'OMFP3067/2018:pct.423^1-423^2',
    };
    expect(await chart(s.company.id)).toEqual([
      expect.objectContaining({ code: '456', control_kind: 'payable' }),
      added,
    ]);
    // 456 holds a posted line in the other company: it keeps no control, so no line loses its
    // match; an interim distribution there is refused by the kernel (OPEN_ITEM_NOT_CONTROL).
    expect(await chart(other.id)).toEqual([
      expect.objectContaining({ code: '456', control_kind: null }),
      added,
    ]);
    // The update guard is back, and the interim dividends book on the migrated chart.
    await expect(
      s.db.client.execute("UPDATE acc_accounts SET control_kind = NULL WHERE code = '463'"),
    ).rejects.toThrow('inv:immutable_record');
    const distributed = await book(
      'dividends.interim',
      {
        date: '2026-08-10',
        evidenceId: (await s.evidence('hotarare-aga-interimar-2.pdf')).id,
        statementsEvidenceId: (await s.evidence('situatii-interimare-2.pdf')).id,
        quarterEnd: '2026-06-30',
        reserves: '0.00',
        fromReserves: '0.00',
        shareholders: [
          { partyId: person.id, amount: '20000.00' },
          { partyId: holding.id, amount: '10000.00' },
        ],
      },
      ['INTERIM_STATEMENTS'],
    );
    expect(lines(distributed)).toEqual([
      'D 463 20000.00',
      'C 456 20000.00',
      'D 463 10000.00',
      'C 456 10000.00',
    ]);
  });
});

/** A non-resident's royalty owed for a software licence (Dr 628 / Cr 401), and the answers and
 * evidence a person gives about it. */
async function licence(
  books: Awaited<ReturnType<typeof company>>,
  amount: string,
  date: string,
  taxId = 'DE123456789',
) {
  const { s } = books;
  const supplier = await s.invoke<{ id: string }>(s.owner, 'parties.create', {
    kind: 'eu_taxable',
    country: 'DE',
    taxId,
    name: `Software GmbH ${taxId.slice(-3)}`,
  });
  const owed = await books.book(
    'ledger.general',
    journal(
      (await s.evidence('factura-licenta.pdf')).id,
      [
        { account: '628', side: 'D', amount },
        { account: '401', side: 'C', amount, newItem: 'licenta' },
      ],
      { date, newItems: [{ ref: 'licenta', partyId: supplier.id }] },
    ),
  );
  return { supplier, item: owed.effect!.openItems[0]!.id };
}

async function answer(s: Scenario, kind: string, partyId: string, params: unknown, value: unknown) {
  const asked = await s.invoke<{ id: string }>(s.owner, 'questions.ask', {
    kind,
    subject: { kind: 'party', id: partyId },
    params,
  });
  await s.invoke(s.owner, 'questions.answer', { questionId: asked.id, value });
  return asked.id;
}

describe('a software licence from a non-resident', () => {
  test('a tax booked earlier without its gross: what it taxed is stated, not read at today’s rate', async () => {
    const books = await company();
    const { s, anaf } = books;
    const { supplier, item } = await licence(books, '10000.00', '2026-03-05');
    await books.book(
      'ledger.general',
      journal(
        (await s.evidence('nota-impozit.pdf')).id,
        [
          { account: '401', side: 'D', amount: '200.00', openItem: item },
          { account: '446', side: 'C', amount: '200.00', newItem: 't' },
        ],
        { date: '2026-03-20', newItems: [{ ref: 't', partyId: anaf.id }] },
      ),
    );
    const payee = await answer(
      s,
      'nonresident.payee',
      supplier.id,
      {},
      {
        income: 'royalties',
        beneficiary: 'company',
        contractEvidenceId: (await s.evidence('contract-licenta.pdf')).id,
        reason: 'Licență de reproducere și distribuire.',
      },
    );
    const evidenceId = (await s.evidence('calcul-impozit.pdf')).id;
    const propose = (date: string, gross: string, taxed?: string) =>
      s.invoke<ProposalView>(s.owner, 'proposals.propose', {
        treatment: 'nonresidents.withhold',
        input: {
          openItem: item,
          date,
          gross,
          authorityId: anaf.id,
          noExchangeOfInformation: false,
          borneBy: 'beneficiary',
          ...(taxed ? { earlier: { taxed, evidenceId } } : {}),
        },
        basis: { answers: [payee] },
      });
    // 200 lei are 5% of 4,000 or 16% of 1,250: the note does not say.
    expect(codes(await propose('2026-04-10', '6000.00'))).toEqual(['EARLIER_GROSS']);
    expect(lines(await propose('2026-04-11', '6000.00', '4000.00'))).toEqual([
      'D 401 960.00',
      'C 446 960.00',
    ]);
    expect(codes(await propose('2026-04-12', '6000.01', '4000.00'))).toEqual(['ALREADY_WITHHELD']);
  });

  test('asks what it is, withholds 16% without a certificate and asks for it, the treaty rate with one', async () => {
    const books = await company();
    const { s, anaf } = books;
    const { supplier, item } = await licence(books, '4000.00', '2026-03-05');
    const input = {
      openItem: item,
      date: '2026-03-20',
      gross: '4000.00',
      authorityId: anaf.id,
      noExchangeOfInformation: false,
      borneBy: 'beneficiary',
    };
    // What the licence is: never guessed.
    const unknown = await s.propose('nonresidents.withhold', input);
    expect(codes(unknown)).toEqual(['NONRESIDENT_PAYEE']);
    expect(unknown.issues[0]!.details).toMatchObject({
      question: { kind: 'nonresident.payee', subject: { kind: 'party', id: supplier.id } },
    });
    const work = await s.work(s.owner);
    expect(work.map((entry) => entry.kind)).toContain('question.needed');
    const payee = await answer(
      s,
      'nonresident.payee',
      supplier.id,
      {},
      {
        income: 'royalties',
        beneficiary: 'company',
        contractEvidenceId: (await s.evidence('contract-licenta.pdf')).id,
        reason:
          'Licența acordă dreptul de a reproduce și distribui programul (art. 3 din contract).',
      },
    );
    const propose = (basis: string[], overrides: Record<string, unknown> = {}) =>
      s.invoke<ProposalView>(s.owner, 'proposals.propose', {
        treatment: 'nonresidents.withhold',
        input: { ...input, ...overrides },
        basis: { answers: basis },
      });
    // Without a certificate: the domestic 16%, and the certificate is asked for.
    const domestic = await s.invoke<ProposalView>(s.owner, 'proposals.revise', {
      proposalId: unknown.id,
      version: unknown.version,
      input,
      basis: { answers: [payee] },
    });
    expect(lines(domestic)).toEqual(['D 401 640.00', 'C 446 640.00']);
    // Withheld on 20 March: due by 25 April with March's D100 (art. 224 alin. (5)), a Saturday,
    // so on Monday 27 April.
    expect(domestic.effect!.openItems.map((entry) => entry.dueDate)).toEqual(['2026-04-27']);
    expect(codes(domestic)).toEqual(['WHT_CERTIFICATE', 'WHT_DIRECTIVE_INTEREST']);
    expect(withheldOf(domestic)).toMatchObject({
      type: '633',
      taxCode: '633010',
      regime: 'domestic',
      rate: '16',
      annual: 'D207',
      d207: { incomeType: '03', act: '1', state: 'DE', foreignId: 'DE123456789' },
    });
    // Borne by the payer, or paid to a state without exchange of information: not covered.
    expect(
      codes(await propose([payee], { date: '2026-03-21', gross: '1.00', borneBy: 'payer' })),
    ).toEqual(['WHT_BORNE_BY_PAYER']);
    expect(
      codes(
        await propose([payee], {
          date: '2026-03-22',
          gross: '1.00',
          noExchangeOfInformation: true,
        }),
      ),
    ).toEqual(['WHT_50']);
    await s.post(
      await s.approve(domestic, s.reviewer, ['WHT_CERTIFICATE', 'WHT_DIRECTIVE_INTEREST']),
    );
    // The net left is not income: it is not taxed on another date.
    expect(codes(await propose([payee], { date: '2026-03-23', gross: '3360.00' }))).toEqual([
      'ALREADY_WITHHELD',
    ]);

    // A second licence, paid after the certificate and the treaty's article were presented.
    const second = await licence(books, '2000.00', '2026-04-05', 'DE987654321');
    const certificate = await answer(
      s,
      'nonresident.certificate',
      second.supplier.id,
      { income: 'royalties' },
      {
        certificateEvidenceId: (await s.evidence('certificat-rezidenta.pdf')).id,
        state: 'DE',
        year: 2026,
        presentedOn: '2026-04-10',
        income: 'royalties',
        treatyEvidenceId: (await s.evidence('conventie-ro-de.pdf')).id,
        article: 'art. 12 alin. (2)',
        rate: '5',
      },
    );
    const payee2 = await answer(
      s,
      'nonresident.payee',
      second.supplier.id,
      {},
      {
        income: 'royalties',
        beneficiary: 'company',
        contractEvidenceId: (await s.evidence('contract-licenta-2.pdf')).id,
        reason: 'Aceeași licență de reproducere și distribuire.',
      },
    );
    const treaty = await s.invoke<ProposalView>(s.owner, 'proposals.propose', {
      treatment: 'nonresidents.withhold',
      input: { ...input, openItem: second.item, date: '2026-04-20', gross: '2000.00' },
      basis: { answers: [payee2, certificate] },
    });
    expect(lines(treaty)).toEqual(['D 401 100.00', 'C 446 100.00']);
    expect(codes(treaty)).toEqual(['WHT_DIRECTIVE_INTEREST']);
    expect(withheldOf(treaty)).toMatchObject({
      taxCode: '633050',
      regime: 'treaty',
      rate: '5',
      d207: { incomeType: '24', act: '2' },
    });
    await s.post(await s.approve(treaty, s.reviewer, ['WHT_DIRECTIVE_INTEREST']));
    // Taxed at 5% on the whole 2,000, which the entry's note states: without the certificate cited,
    // the 16% of a later proposal does not make it look like 625.
    const again = await s.invoke<ProposalView>(s.owner, 'proposals.propose', {
      treatment: 'nonresidents.withhold',
      input: { ...input, openItem: second.item, date: '2026-04-21', gross: '1300.00' },
      basis: { answers: [payee2] },
    });
    expect(codes(again)).toEqual(['ALREADY_WITHHELD']);
    // A payment before the certificate was presented takes the domestic rate.
    const third = await licence(books, '1000.00', '2026-04-05', 'DE111222333');
    const facts = [
      [
        'nonresident.payee',
        {},
        {
          income: 'royalties',
          beneficiary: 'company',
          contractEvidenceId: (await s.evidence('contract-licenta-3.pdf')).id,
          reason: 'Aceeași licență de reproducere și distribuire.',
        },
      ],
      [
        'nonresident.certificate',
        { income: 'royalties' },
        {
          certificateEvidenceId: (await s.evidence('certificat-rezidenta-3.pdf')).id,
          state: 'DE',
          year: 2026,
          presentedOn: '2026-04-10',
          income: 'royalties',
          treatyEvidenceId: (await s.evidence('conventie-ro-de.pdf')).id,
          article: 'art. 12 alin. (2)',
          rate: '5',
        },
      ],
    ] as const;
    const answers: string[] = [];
    for (const [kind, params, value] of facts)
      answers.push(await answer(s, kind, third.supplier.id, params, value));
    const early = await s.invoke<ProposalView>(s.owner, 'proposals.propose', {
      treatment: 'nonresidents.withhold',
      input: { ...input, openItem: third.item, date: '2026-04-08', gross: '1000.00' },
      basis: { answers },
    });
    expect(lines(early)).toEqual(['D 401 160.00', 'C 446 160.00']);
    expect(codes(early)).toContain('WHT_CERTIFICATE');
  });

  official(
    "D100 (633) and D207 pass ANAF's validator, with the treaty's rate under Act_N 2",
    async () => {
      // The D207 of 2026, in the layout of 2025: the engine refuses it until someone verifies one.
      const books = await company(new DukIntegrator(general), undefined, formatsThrough2026);
      const { s, anaf, prepare, summary, fileOf } = books;
      const pay = async (
        amount: string,
        owedOn: string,
        date: string,
        withCertificate: boolean,
        taxId: string,
      ) => {
        const { supplier, item } = await licence(books, amount, owedOn, taxId);
        const answers = [
          await answer(
            s,
            'nonresident.payee',
            supplier.id,
            {},
            {
              income: 'royalties',
              beneficiary: 'company',
              contractEvidenceId: (await s.evidence('contract.pdf')).id,
              reason: 'Licența acordă dreptul de a reproduce programul.',
            },
          ),
          ...(withCertificate
            ? [
                await answer(
                  s,
                  'nonresident.certificate',
                  supplier.id,
                  { income: 'royalties' },
                  {
                    certificateEvidenceId: (await s.evidence('certificat.pdf')).id,
                    state: 'DE',
                    year: 2026,
                    presentedOn: owedOn,
                    income: 'royalties',
                    treatyEvidenceId: (await s.evidence('conventie.pdf')).id,
                    article: 'art. 12 alin. (2)',
                    rate: '5',
                  },
                ),
              ]
            : []),
        ];
        const proposal = await s.invoke<ProposalView>(s.owner, 'proposals.propose', {
          treatment: 'nonresidents.withhold',
          input: {
            openItem: item,
            date,
            gross: amount,
            authorityId: anaf.id,
            noExchangeOfInformation: false,
            borneBy: 'beneficiary',
          },
          basis: { answers },
        });
        await s.post(await s.approve(proposal, s.reviewer, codes(proposal)));
      };
      await pay('4000.00', '2026-03-05', '2026-03-20', false, 'DE123456789');
      await pay('2000.00', '2026-03-06', '2026-03-25', true, 'DE987654321');
      const march = await prepare('D100', '2026-03');
      expect(summary(march).obligations).toEqual(['633']);
      expect(march.state).toBe('validated_official');
      expect(attribute(children(await fileOf(march), 'obligatie')[0]!, 'suma_dat')).toBe('740');
      const d207 = await prepare('D207', '2026');
      expect([d207.state, d207.steps.at(-1)?.detail ?? null]).toEqual(['validated_official', null]);
      const records = children(await fileOf(d207), 'benef').map((record) =>
        ['tip_venit1', 'Stat_R', 'baza1', 'imp1', 'Act_N'].map((name) => attribute(record, name)),
      );
      expect(records).toEqual([
        ['03', 'DE', '4000', '640', '1'],
        ['24', 'DE', '2000', '100', '2'],
      ]);
      const calendar = await s.invoke<{ items: { kind: string; period: string }[] }>(
        s.owner,
        'obligations.calendar',
        { from: '2026-03', to: '2026-12' },
      );
      expect(calendar.items.map((item) => `${item.kind} ${item.period}`)).toEqual(
        expect.arrayContaining(['D100 2026-03', 'D207 2026']),
      );
    },
    180_000,
  );
});

describe('the withholding module for agents', () => {
  test('agent.ts names kinds the engine knows', () => {
    for (const detector of withholdingAgent.detectors)
      expect(workKinds as readonly string[]).toContain(detector.kind);
    for (const question of withholdingAgent.questions)
      expect(questionKindIds as readonly string[]).toContain(question.kind);
    expect(withholdingAgent.templates).toEqual([]);
  });
});
