import { afterAll, describe, expect, test } from 'bun:test';
import * as closeAgent from 'xfactura-core/ro/close/agent';
import * as yearEndAgent from 'xfactura-core/ro/yearend/agent';
import { anafConnections } from '../../source/engine/db/schema';
import type { ActionView } from '../../source/engine/kernel/actions';
import type { Actor } from '../../source/engine/kernel/commands';
import { missingWorkSteps } from '../../source/engine/kernel/missing-work-steps';
import type { ProposalView } from '../../source/engine/kernel/views';
import { workKinds, type WorkItem } from '../../source/engine/kernel/work';
import { FakeEFactura } from './fakes/efactura';
import { invoiceXml, type XmlInput } from './fixtures/invoice';
import { pdfDocument, show } from './fixtures/pdf';
import { withoutRandomIds } from './reads';
import { journal, scenario, type Scenario } from './scenario';

/*
 * What a month's close would leave out: each missing work the records show blocks the close or
 * waits for a person's word, is on the worklist with the step that resolves it, and is not raised
 * for a company that legitimately does not have it.
 */

const open: Scenario[] = [];
afterAll(async () => {
  await Promise.all(open.map((s) => s.dispose()));
});

type Finding = {
  code: string;
  severity: string;
  acknowledge?: boolean;
  message: string;
  period?: string;
  count?: number;
  items?: string[];
  withheld?: string;
  acknowledgement?: { by: string; reason: string; at: number | string };
};
const findingsOf = (request: ActionView) => (request.preview as { findings: Finding[] }).findings;
const confirmedSpv = 'Facturile lunii au fost verificate în SPV.';

/** A synthetic CNP with a valid control digit. */
function cnp(body: string) {
  const weights = [2, 7, 9, 1, 4, 6, 3, 5, 8, 2, 7, 9];
  const control =
    weights.reduce((sum, weight, index) => sum + weight * Number(body[index]), 0) % 11;
  return `${body}${control === 10 ? 1 : control}`;
}

/** A synthetic Romanian IBAN with a valid check. */
function ibanOf(account: string) {
  const bban = `BBBB${account.replace('.', '').slice(0, 16).padStart(16, '0')}`;
  const digits = `${bban}RO00`.replace(/[A-Z]/g, (letter) => String(letter.charCodeAt(0) - 55));
  return `RO${String(98n - (BigInt(digits) % 97n)).padStart(2, '0')}${bban}`;
}

/** The euro at the previous year's end, which the micro tax's limit is read at. */
const bnr = `<?xml version="1.0" encoding="utf-8"?>
<DataSet xmlns="http://www.bnr.ro/xsd"><Header><Publisher>National Bank of Romania</Publisher><PublishingDate>2025-12-31</PublishingDate><MessageType>DR</MessageType></Header>
<Body><Subject>Reference rates</Subject><OrigCurrency>RON</OrigCurrency>
<Cube date="2025-12-31"><Rate currency="EUR">5.0800</Rate></Cube></Body></DataSet>`;

let people = 0;

/** A company whose books open on 1 January 2026, at a time the test moves. */
async function company(
  facts: Record<string, string> = {},
  options: { efactura?: boolean; cui?: string } = {},
) {
  const clock = { now: Date.parse('2026-02-05T09:00:00Z') };
  const fake = new FakeEFactura();
  const s = await scenario({
    clock: () => clock.now,
    ...(options.efactura ? { efactura: fake } : {}),
    ...(options.cui ? { cui: options.cui } : {}),
  });
  open.push(s);
  const at = (date: string) => {
    clock.now = Date.parse(`${date}T09:00:00Z`);
    fake.now = clock.now;
  };
  at('2026-02-05');
  for (const [axis, value] of Object.entries({
    'entity.form': 'srl',
    'vat.status': 'non_vat',
    ...facts,
  }))
    await s.invoke(s.owner, 'profile.record', {
      axis,
      value,
      effectiveFrom: '2026-01-01',
      evidenceId: (await s.evidence(`${axis}.pdf`)).id,
    });
  const anaf = await s.invoke<{ id: string }>(s.owner, 'parties.create', {
    kind: 'ro_public_institution',
    country: 'RO',
    name: 'ANAF',
  });
  const rates = async () =>
    s.invoke(s.owner, 'fx.importBnr', {
      evidenceId: (
        await s.invoke<{ id: string }>(s.owner, 'evidence.record', {
          filename: 'bnr.xml',
          mediaType: 'application/xml',
          base64: Buffer.from(bnr).toString('base64'),
        })
      ).id,
    });
  const note = async (
    date: string,
    debit = '628',
    credit = '5311',
    amount = '100.00',
    purpose = 'general',
  ) => {
    const line = (account: string, side: 'D' | 'C') => ({ account, side, amount });
    return s.book(
      'ledger.general',
      journal((await s.evidence('nota.pdf')).id, [line(debit, 'D'), line(credit, 'C')], {
        date,
        purpose,
      }),
    );
  };
  const upload = async (input: XmlInput) => {
    const { id } = await s.invoke<{ id: string }>(s.owner, 'evidence.record', {
      filename: `${input.number}.xml`,
      mediaType: 'application/xml',
      base64: Buffer.from(
        invoiceXml({ ...(options.cui ? { company: options.cui } : {}), ...input }),
      ).toString('base64'),
    });
    return s.invoke<{ id: string }>(s.owner, 'invoices.import', { evidenceId: id });
  };
  const account = (name: string, ledgerAccount: string, openedOn = '2026-01-01') =>
    s.invoke<{ id: string }>(s.owner, 'treasury.createAccount', {
      kind: 'bank',
      name,
      iban: ibanOf(ledgerAccount),
      currency: 'RON',
      ledgerAccount,
      openedOn,
    });
  /** A statement without movements. */
  const statement = async (accountId: string, from: string, to: string, balance = '0.00') => {
    const evidenceId = (
      await s.invoke<{ id: string }>(s.owner, 'evidence.record', {
        filename: 'extras.txt',
        mediaType: 'text/plain',
        base64: Buffer.from(
          `Sold ${from}: ${balance}\nSold ${to}: ${balance}\n${accountId}`,
        ).toString('base64'),
      })
    ).id;
    return s.invoke(s.owner, 'bank.recordStatement', {
      evidenceId,
      accountId,
      statement: {
        number: `EXTRAS ${from}`,
        from,
        to,
        opening: { amount: balance, citation: { page: 1, line: 1, text: balance } },
        closing: { amount: balance, citation: { page: 1, line: 2, text: balance } },
        entries: [],
      },
    });
  };
  const hire = async (name: string, extra: Record<string, unknown> = {}) => {
    const employee = await s.invoke<{ id: string }>(s.owner, 'payroll.employees.record', {
      lastName: name,
      firstName: 'Dan',
      cnp: cnp(`190010${String(100_000 + ++people)}`),
      healthFund: 'RO-GL',
    });
    const contract = await s.invoke<{ contractId: string }>(s.owner, 'payroll.contracts.record', {
      employeeId: employee.id,
      number: `CIM-${name}`,
      startDate: '2025-03-01',
      effectiveFrom: '2025-03-01',
      dailyHours: 8,
      mainJob: true,
      occupation: '251201',
      baseSalary: '6000',
      ...extra,
    });
    return { ...contract, employeeId: employee.id };
  };
  const payroll = async (month: string) => {
    const run = await s.invoke<{ id: string }>(s.owner, 'payroll.runs.prepare', {
      month,
      entries: [],
    });
    return s.book('payroll.recognize', { runId: run.id, month, round: 1, authorityId: anaf.id });
  };
  const settle = async (period: string, date: string) =>
    s.book('vat.settle', {
      period,
      date,
      authorityId: anaf.id,
      evidenceId: (await s.evidence('decont.pdf')).id,
    });
  /** The close's findings of the checks under test. */
  const missing = async (month: string, actor: Actor = s.owner) =>
    findingsOf(await s.close(month, actor)).filter(
      (finding) => finding.code !== 'SPV_NEVER_SYNCED',
    );
  const blocks = async (month: string) =>
    (await missing(month)).filter((finding) => finding.severity === 'block').map((f) => f.code);
  const listed = async (code: string, actor: Actor = s.owner) =>
    (await s.work<WorkItem>(actor, { kinds: ['close.finding'], limit: 200 })).filter(
      (item) => item.details.code === code,
    );
  const agent = async (...scopes: string[]) => {
    const grant = await s.invoke<{ token: string }>(s.owner, 'agents.issue', {
      name: 'Agent contabil',
      scopes,
      expiresAt: s.expiresIn(7),
    });
    return s.engine.agents.authenticate(grant.token, s.company.id);
  };
  return {
    s,
    at,
    fake,
    anaf,
    rates,
    note,
    upload,
    account,
    statement,
    hire,
    payroll,
    settle,
    missing,
    blocks,
    listed,
    agent,
  };
}

describe('a company with nothing missing', () => {
  test('without employees, VAT, bank accounts or assets only the SPV asks for a word', async () => {
    const { s, note } = await company();
    await note('2026-01-10');
    const request = await s.invoke<ActionView>(s.owner, 'periods.close.request', {
      month: '2026-01',
    });
    expect(findingsOf(request).map((finding) => [finding.code, finding.severity])).toEqual([
      ['SPV_NEVER_SYNCED', 'block'],
    ]);
  });

  test('a month without entries closes without a word, and the next one answers for it', async () => {
    const { s, note, at } = await company();
    await note('2026-01-10');
    await s.closeApproved('2026-01');
    at('2026-04-05');
    const empty = await s.invoke<ActionView>(s.owner, 'periods.close.request', {
      month: '2026-02',
    });
    expect(findingsOf(empty)).toEqual([]);
    await note('2026-03-10');
    const march = await s.invoke<ActionView>(s.owner, 'periods.close.request', {
      month: '2026-03',
    });
    expect(findingsOf(march)[0]!.message).toContain('perioada februarie 2026 – martie 2026');
  });

  test('a PFA in single entry is asked for no depreciation and no income tax', async () => {
    const { s, blocks } = await company({ 'entity.form': 'pfa' });
    await asset(s);
    expect(await blocks('2026-02')).toEqual([]);
  });
});

/** A laptop in use since January, whose depreciation starts in February. */
async function asset(s: Scenario, extra: Record<string, unknown> = {}) {
  await s.invoke(s.owner, 'assets.register', {
    number: 'MF-1',
    name: 'Laptop',
    catalogCode: '2.2.9',
    account: '214',
    depreciationAccount: '2814',
    value: '6000.00',
    lifeMonths: 36,
    fiscalLifeMonths: 36,
    commissionedOn: '2026-01-10',
    evidenceId: (await s.evidence('pv.pdf')).id,
    ...extra,
  });
}

describe('what a person confirms', () => {
  test('only a person confirms, with a reason; the close then carries who and why', async () => {
    const { s, note, agent, listed } = await company();
    await note('2026-01-10');
    const [item] = await listed('SPV_NEVER_SYNCED');
    expect(item).toMatchObject({ severity: 'warn', period: '2026-01' });
    expect(item!.next.map((step) => `${step.by}:${step.operation}`)).toContain(
      'human:work.dispose',
    );
    const [unclosed] = await s.work<WorkItem>(s.owner, { kinds: ['period.unclosed'] });
    expect(unclosed).toMatchObject({ details: { blocking: 1 }, next: [] });

    const input = { id: item!.id, fingerprint: item!.fingerprint, disposition: 'dealt_with' };
    const reviewing = await agent('toolset:review', 'toolset:close');
    expect(
      await s.refused(s.invoke(reviewing, 'work.dispose', { ...input, reason: confirmedSpv })),
    ).toBeDefined();
    expect(
      await s.refused(s.invoke(s.owner, 'work.dispose', { ...input, reason: 'da' })),
    ).toBeDefined();
    const before = await s.invoke<ActionView>(s.owner, 'periods.close.request', {
      month: '2026-01',
    });
    expect(findingsOf(before)[0]).toMatchObject({ severity: 'block' });
    expect(findingsOf(before)[0]!.message).toContain('Luna se închide după ce o persoană');

    await s.invoke(s.owner, 'work.dispose', { ...input, reason: confirmedSpv });
    const after = await s.invoke<ActionView>(s.owner, 'periods.close.request', {
      month: '2026-01',
    });
    expect(findingsOf(after)).toEqual([
      expect.objectContaining({
        code: 'SPV_NEVER_SYNCED',
        severity: 'warn',
        message: expect.stringContaining(`Situație confirmată: „${confirmedSpv}”.`),
        acknowledgement: expect.objectContaining({ by: s.owner.actorId, reason: confirmedSpv }),
      }),
    ]);
    expect((await s.closeApproved('2026-01')).status).toBe('executed');
  });

  test('a confirmation holds under either disposition: it is the person’s reason that counts', async () => {
    const { s, note } = await company();
    await note('2026-01-10');
    const [item] = (await s.work<WorkItem>(s.owner, { kinds: ['close.finding'] })).filter(
      (found) => found.details.code === 'SPV_NEVER_SYNCED',
    );
    await s.invoke(s.owner, 'work.dispose', {
      id: item!.id,
      fingerprint: item!.fingerprint,
      disposition: 'no_booking',
      reason: confirmedSpv,
    });
    expect(await closeAsAsked(s, '2026-01')).toBe('executed');
  });

  test('a confirmation is for one month: the next asks again', async () => {
    const { s, note, at } = await company();
    await note('2026-01-10');
    await s.closeApproved('2026-01');
    at('2026-03-05');
    await note('2026-02-10');
    const request = await s.invoke<ActionView>(s.owner, 'periods.close.request', {
      month: '2026-02',
    });
    expect(findingsOf(request)[0]).toMatchObject({ code: 'SPV_NEVER_SYNCED', severity: 'block' });
  });
});

describe('electronic invoices', () => {
  test('one neither booked nor set aside blocks, named by its number', async () => {
    // Quarterly VAT: January's own is not due yet.
    const { s, upload, missing, blocks, listed } = await company({
      'vat.status': 'normal_vat',
      'vat.period': 'quarterly',
    });
    const booked = await upload({ number: 'F-1', date: '2026-01-10' });
    await s.book('invoices.recognize', { documentId: booked.id, account: '628' });
    const aside = await upload({ number: 'F-2', date: '2026-01-11' });
    const forgotten = await upload({ number: 'F-3', date: '2026-01-31' });
    // Proposed only: the books do not hold it yet.
    const pending = await s.propose('invoices.recognize', {
      documentId: forgotten.id,
      account: '628',
    });
    const [finding] = (await missing('2026-01')).filter((f) => f.code === 'EFACTURA_UNBOOKED');
    expect(finding).toMatchObject({ severity: 'block', count: 2 });
    expect(finding!.items!.toSorted()).toEqual([aside.id, forgotten.id].toSorted());
    expect(finding!.message).toContain('F-2');
    expect(finding!.message).toContain('F-3 din 2026-01-31');
    expect(finding!.message).not.toContain('F-1');
    const [item] = await listed('EFACTURA_UNBOOKED');
    expect(item).toMatchObject({ severity: 'block' });
    // A blocking finding is resolved, not confirmed.
    expect(
      await s.refused(
        s.invoke(s.owner, 'work.dispose', {
          id: item!.id,
          fingerprint: item!.fingerprint,
          disposition: 'dealt_with',
          reason: 'Le înregistrăm luna viitoare.',
        }),
      ),
    ).toBeDefined();

    const [document] = (
      await s.work<WorkItem>(s.owner, { kinds: ['document.unproposed'], limit: 200 })
    ).filter((work) => work.subject.id === aside.id);
    await s.invoke(s.owner, 'work.dispose', {
      id: document!.id,
      fingerprint: document!.fingerprint,
      disposition: 'no_booking',
      reason: 'Factura privește altă societate.',
    });
    await s.post(await s.approve(pending));
    expect(await blocks('2026-01')).toEqual([]);
  });

  test('a late document of a closed month, or from before the books, does not hold the open one', async () => {
    const { s, upload, note, blocks, at } = await company();
    await note('2026-01-10');
    await upload({ number: 'VECHE', date: '2025-12-20' });
    await s.closeApproved('2026-01');
    at('2026-03-05');
    await note('2026-02-10');
    const late = await upload({ number: 'TARZIU', date: '2026-01-20' });
    expect(await blocks('2026-02')).toEqual([]);
    // It stays on the worklist.
    const items = await s.work<WorkItem>(s.owner, { kinds: ['document.unproposed'], limit: 200 });
    expect(items.map((item) => item.subject.id)).toContain(late.id);
  });
});

describe('the SPV', () => {
  test('connected and never read, it blocks until its messages are read', async () => {
    const { s, note, listed, at } = await company({}, { efactura: true });
    await note('2026-01-10');
    await s.db.orm.insert(anafConnections).values({
      companyId: s.company.id,
      seq: 1,
      environment: 'test',
      accessSealed: 'sintetic',
      refreshSealed: 'sintetic',
      accessExpiresAt: 0,
      refreshExpiresAt: 0,
      createdBy: s.owner.actorId,
    });
    const [item] = await listed('SPV_NEVER_SYNCED');
    expect(item).toMatchObject({ severity: 'block' });
    expect(item!.next.map((step) => step.operation)).toContain('spv.sync');
    // Long after, ANAF lists the month's messages no more: a person says how they were checked.
    at('2026-04-20');
    expect((await listed('SPV_NEVER_SYNCED'))[0]).toMatchObject({ severity: 'warn' });
    at('2026-02-05');
    await s.invoke(s.owner, 'spv.sync', {
      from: '2025-12-31T00:00:00Z',
      to: '2026-02-05T08:00:00Z',
    });
    expect(await listed('SPV_NEVER_SYNCED')).toEqual([]);
    expect(findingsOf(await s.close('2026-01'))).toEqual([]);
  });
});

describe('bank statements', () => {
  test('days the books move the account need their statement; quiet ones, a word', async () => {
    const { s, account, note, missing, listed, statement } = await company();
    const main = await account('Cont curent', '5121');
    await s.invoke(s.owner, 'accounts.create', {
      code: '5121.GARANTII',
      name: 'Conturi la bănci în lei, garanții',
      validFrom: '2026-01-01',
    });
    const quiet = await account('Cont de garanții', '5121.GARANTII');
    await note('2026-01-01', '5121', '1012', '1000.00', 'opening');
    await note('2026-01-02');
    const messages = async () =>
      (await missing('2026-01')).filter((finding) => finding.code === 'STATEMENT_MISSING');
    // The opening is not a movement: both accounts are quiet.
    // One word covers both, each named with its days.
    expect((await messages()).map((finding) => finding.message)).toEqual([
      expect.stringMatching(
        /^Conturi bancare fără extras de cont: Cont curent .*2026-01-01 – 2026-01-31; Cont de garanții .*2026-01-01 – 2026-01-31\./,
      ),
    ]);
    expect((await listed('STATEMENT_MISSING')).map((item) => item.severity)).toEqual(['warn']);
    await s.confirm('2026-01', 'STATEMENT_MISSING', 'Conturile nu au avut mișcări.');
    expect((await messages()).map((finding) => finding.severity)).toEqual(['warn']);

    // A payment booked on the first account takes it out of what was confirmed, so the other's
    // quiet is asked again on its own.
    await note('2026-01-20', '628', '5121', '10.00');
    expect((await messages()).map((finding) => [finding.items![0], finding.severity])).toEqual([
      [main.id, 'block'],
      [quiet.id, 'block'],
    ]);
    const alone = (await listed('STATEMENT_MISSING')).find((item) => item.severity === 'warn');
    await s.invoke(s.owner, 'work.dispose', {
      id: alone!.id,
      fingerprint: alone!.fingerprint,
      disposition: 'dealt_with',
      reason: 'Contul de garanții nu a avut mișcări.',
    });
    expect((await messages()).map((finding) => finding.severity)).toEqual(['block', 'warn']);

    // Statements around the quiet days whose balances continue cover them.
    await statement(quiet.id, '2026-01-01', '2026-01-10');
    // The gap is no longer the one confirmed, so it is asked again.
    expect((await messages()).map((finding) => finding.severity)).toEqual(['block', 'block']);
    await statement(quiet.id, '2026-01-25', '2026-01-31');
    expect((await messages()).map((finding) => finding.items![0])).toEqual([main.id]);
  });

  test('an account opened within the month is asked from its opening', async () => {
    const { account, note, missing } = await company();
    await account('Cont nou', '5121', '2026-01-20');
    await note('2026-01-02');
    expect((await missing('2026-01'))[0]!.message).toContain('2026-01-20 – 2026-01-31');
  });
});

describe('payroll', () => {
  test('a contract in force without a posted payroll blocks, named only to a reader of pay', async () => {
    const { hire, note, missing, blocks, listed, payroll, agent } = await company({
      employer: 'yes',
    });
    await note('2026-01-10');
    const { contractId } = await hire('Ionescu');
    await hire('Plecat', { endDate: '2025-12-31' });
    await hire('Viitor', { startDate: '2026-02-01', effectiveFrom: '2026-02-01' });
    const [finding] = await missing('2026-01');
    expect(finding).toMatchObject({
      code: 'PAYROLL_MISSING',
      severity: 'block',
      period: '2026-01',
      items: [contractId],
    });
    expect(finding!.message).toContain('CIM-Ionescu');
    expect((await listed('PAYROLL_MISSING'))[0]!.next.map((step) => step.operation)).toContain(
      'payroll.runs.prepare',
    );

    const books = await agent('toolset:review', 'toolset:close', 'toolset:books');
    const [seen] = await missing('2026-01', books);
    expect(seen!.message).toContain('fără stat de plată înregistrat (1)');
    expect(JSON.stringify(seen)).not.toContain('CIM-Ionescu');
    expect(JSON.stringify(await listed('PAYROLL_MISSING', books))).not.toContain('CIM-Ionescu');

    await payroll('2026-01');
    expect(await blocks('2026-01')).toEqual([]);
    // A contract the posted run left out asks for its correction.
    await hire('Uitat');
    const [left] = await missing('2026-01');
    expect(left!.message).toContain('CIM-Uitat');
    expect(left!.message).toContain('corectați statul de plată');
  });

  test('a month without entries is answered by the close that covers it, and listed once', async () => {
    const { s, hire, note, at, blocks, missing, listed, payroll } = await company({
      employer: 'yes',
    });
    await note('2026-01-10');
    await s.closeApproved('2026-01');
    await hire('Ionescu', { startDate: '2026-02-01', effectiveFrom: '2026-02-01' });
    at('2026-04-05');
    await note('2026-03-10');
    expect((await missing('2026-03')).map((finding) => finding.period)).toEqual([
      '2026-02',
      '2026-03',
    ]);
    expect(
      (await listed('PAYROLL_MISSING')).map((item) => [item.period, item.details.period]),
    ).toEqual([
      ['2026-02', '2026-02'],
      ['2026-03', '2026-03'],
    ]);
    await payroll('2026-02');
    await payroll('2026-03');
    // February now has entries of its own, so it closes first.
    expect(await blocks('2026-03')).toEqual(['EARLIER_OPEN']);
  });
});

describe('VAT', () => {
  test('the period’s VAT left unsettled blocks at its end', async () => {
    const { s, upload, blocks, listed, settle } = await company({ 'vat.status': 'normal_vat' });
    const sale = await upload({ number: 'V-1', date: '2026-01-10', direction: 'sale' });
    await s.book('invoices.recognize', { documentId: sale.id, account: '704' });
    expect(await blocks('2026-01')).toEqual(['VAT_UNSETTLED']);
    const [item] = await listed('VAT_UNSETTLED');
    expect(item).toMatchObject({ details: { period: '2026-01' } });
    expect(item!.next[0]).toMatchObject({
      operation: 'proposals.propose',
      inputHint: { treatment: 'vat.settle', input: { period: '2026-01' } },
    });
    await settle('2026-01', '2026-01-31');
    expect(await blocks('2026-01')).toEqual([]);
  });

  test('a quarterly period is asked at the quarter’s end, not in its months', async () => {
    const { s, upload, blocks, at } = await company({
      'vat.status': 'normal_vat',
      'vat.period': 'quarterly',
    });
    const sale = await upload({ number: 'V-1', date: '2026-01-10', direction: 'sale' });
    await s.book('invoices.recognize', { documentId: sale.id, account: '704' });
    expect(await blocks('2026-01')).toEqual([]);
    await s.closeApproved('2026-01');
    at('2026-04-05');
    expect(await blocks('2026-03')).toEqual(['VAT_UNSETTLED']);
  });
});

describe('the quarter’s income tax', () => {
  test('a micro-enterprise with revenue, at the quarter’s end only', async () => {
    const { s, note, blocks, anaf, at, listed, rates } = await company({ income_tax: 'micro' });
    at('2026-04-05');
    await rates();
    await note('2026-02-10', '5311', '704', '10000.00');
    expect(await blocks('2026-02')).toEqual([]);
    await note('2026-03-10');
    expect(await blocks('2026-03')).toEqual(['EARLIER_OPEN', 'MICRO_TAX_MISSING']);
    expect((await listed('MICRO_TAX_MISSING'))[0]!.details.period).toBe('2026-Q1');
    const tax = await s.propose('tax.micro', {
      quarter: '2026-Q1',
      date: '2026-03-31',
      authorityId: anaf.id,
    });
    await s.post(
      await s.approve(
        tax,
        s.reviewer,
        tax.issues.filter((issue) => issue.severity === 'ack').map((issue) => issue.code),
      ),
    );
    expect(await blocks('2026-03')).toEqual(['EARLIER_OPEN']);
  });

  test('classes 6 and 7 closed to 121 by hand each month hide no quarter’s tax', async () => {
    const year = async (facts: Record<string, string>, byHand: boolean) => {
      const { s, note, at, rates, listed, missing } = await company(facts);
      at('2027-01-05');
      await rates();
      const close = async (date: string, revenue: string, amount: string, expense?: string) => {
        if (!byHand) return;
        await note(date, revenue, '121', amount);
        if (expense) await note(date, '121', expense, '100.00');
      };
      await note('2026-02-10', '5311', '704', '10000.00');
      await note('2026-02-10');
      await close('2026-02-28', '704', '10000.00', '628');
      // Outside the micro base; closed only in the next quarter, which has nothing of its own.
      await note('2026-06-10', '5311', '711', '500.00');
      await close('2026-07-31', '711', '500.00');
      // Revenue that may be excluded, and one whose year closes to zero.
      await note('2026-12-10', '5311', '7588', '300.00');
      await close('2026-12-31', '7588', '300.00');
      const seen = [
        ...(await missing('2026-12')),
        ...(await listed('MICRO_TAX_MISSING')).map((item) => item.details),
        ...(await listed('PROFIT_TAX_MISSING')).map((item) => item.details),
        ...(await listed('INCOME_TAX_UNKNOWN')).map((item) => item.details),
        ...(await reviewed(s, 'MICRO_TAX_MISSING')).map((item) => item.details),
        ...(await reviewed(s, 'PROFIT_TAX_MISSING')).map((item) => item.details),
      ];
      const tax = /^(MICRO|PROFIT|INCOME)_TAX/;
      // Each once: July, whose only entry is a closing, asks for an earlier quarter again.
      const asked = (seen as { code: string; period?: string; severity?: string }[])
        .filter((item) => tax.test(item.code))
        .map((item) => `${item.code} ${item.period} ${item.severity ?? ''}`);
      return [...new Set(asked)];
    };
    for (const [facts, quarters] of [
      [{ income_tax: 'micro' }, ['2026-Q1', '2026-Q4']],
      [{ income_tax: 'profit', 'profit.system': 'quarterly' }, ['2026-Q1', '2026-Q2', '2026-Q3']],
      [{ income_tax: 'profit', 'profit.system': 'annual' }, ['2026-Q1', '2026-Q2', '2026-Q3']],
      [{}, ['2026-Q1', '2026-Q2', '2026-Q4']],
    ] as const) {
      const open = await year(facts, false);
      expect(await year(facts, true)).toEqual(open);
      expect([...new Set(open.map((item) => item.split(' ')[1]))].sort()).toEqual([...quarters]);
    }
  }, 120_000);

  test('a tax a person booked by a note is not asked for again, and a wrong one has a way on', async () => {
    const books = async () => {
      const c = await company({ income_tax: 'micro' });
      c.at('2026-04-20');
      await c.rates();
      await c.note('2026-03-10', '5311', '704', '10000.00');
      const byHand = async (amount: string) =>
        c.s.book(
          'ledger.general',
          journal(
            (await c.s.evidence('nota-impozit.pdf')).id,
            [
              { account: '698', side: 'D', amount },
              { account: '4418', side: 'C', amount, newItem: 'tax' },
            ],
            { date: '2026-03-31', newItems: [{ ref: 'tax', partyId: c.anaf.id }] },
          ),
        );
      const input = { quarter: '2026-Q1', date: '2026-03-31', authorityId: c.anaf.id };
      const post = async (tax: ProposalView) =>
        c.s.post(
          await c.s.approve(
            tax,
            c.s.reviewer,
            tax.issues.filter((issue) => issue.severity === 'ack').map((issue) => issue.code),
          ),
        );
      return { ...c, byHand, input, post };
    };
    const codes = (proposal: ProposalView) => proposal.issues.map((issue) => issue.code);

    // The right tax, 1% of 10,000: the computation books nothing more, so nothing is asked.
    const right = await books();
    expect(await right.blocks('2026-03')).toEqual(['MICRO_TAX_MISSING']);
    await right.byHand('100.00');
    expect(await right.blocks('2026-03')).toEqual([]);
    expect(codes(await right.s.propose('tax.micro', right.input))).toContain('TAX_UNCHANGED');

    // A wrong one still blocks: the computation asks which quarter it is of, then books the rest.
    const wrong = await books();
    const note = await wrong.byHand('60.00');
    expect(await wrong.blocks('2026-03')).toEqual(['MICRO_TAX_MISSING']);
    const asked = await wrong.s.propose('tax.micro', wrong.input);
    expect(codes(asked)).toContain('TAX_CORRECTION');
    const question = await wrong.s.invoke<{ id: string }>(wrong.s.owner, 'questions.ask', {
      kind: 'tax.correction',
      subject: { kind: 'entry', id: note.entry!.id },
      params: {
        tax: 'micro',
        number: note.entry!.number,
        date: '2026-03-31',
        amount: '60.00',
        periods: ['2026-Q1'],
      },
    });
    await wrong.s.invoke(wrong.s.owner, 'questions.answer', {
      questionId: question.id,
      value: { period: '2026-Q1', evidenceId: (await wrong.s.evidence('nota.pdf')).id },
    });
    expect(await wrong.blocks('2026-03')).toEqual(['MICRO_TAX_MISSING']);
    const rest = await wrong.s.invoke<ProposalView>(wrong.s.owner, 'tax.micro.revise', {
      proposalId: asked.id,
      version: asked.version,
      input: wrong.input,
      basis: { answers: [question.id] },
    });
    expect(rest.effect!.lines.map((line) => `${line.side} ${line.account} ${line.amount}`)).toEqual(
      ['D 698 40.00', 'C 4418 40.00'],
    );
    await wrong.post(rest);
    expect(await wrong.blocks('2026-03')).toEqual([]);

    // Less than the whole base's, with revenue that may be excluded: a person's word is enough.
    const partial = await books();
    await partial.note('2026-03-12', '5311', '7588', '5000.00');
    expect(await partial.listed('MICRO_TAX_MISSING')).toMatchObject([{ severity: 'block' }]);
    await partial.byHand('100.00');
    const [finding] = await partial.missing('2026-03');
    expect(finding).toMatchObject({ code: 'MICRO_TAX_MISSING', acknowledge: true });
    expect(finding!.message).toContain('înregistrat doar printr-o notă contabilă');
    await partial.s.confirm('2026-03', 'MICRO_TAX_MISSING', 'Venitul din 7588 este neimpozabil.');
    expect(await partial.blocks('2026-03')).toEqual([]);
    await partial.byHand('10.00');
    expect(await partial.blocks('2026-03')).toEqual(['MICRO_TAX_MISSING']);
  }, 60_000);

  test('a micro-enterprise without revenue owes none; one whose revenue may be excluded, a word', async () => {
    const { s, note, blocks, listed, at, rates } = await company({ income_tax: 'micro' });
    at('2026-04-05');
    await rates();
    await note('2026-03-10');
    expect(await blocks('2026-03')).toEqual([]);
    await note('2026-03-12', '5311', '7588', '500.00');
    const [item] = await listed('MICRO_TAX_MISSING');
    expect(item).toMatchObject({ severity: 'warn' });
    expect(await blocks('2026-03')).toEqual(['MICRO_TAX_MISSING']);
    await s.confirm('2026-03', 'MICRO_TAX_MISSING', 'Venitul din 7588 se scade din bază.');
    expect(await blocks('2026-03')).toEqual([]);
  });

  test('a profit payer in the first three quarters; the annual system, a word', async () => {
    const quarterly = await company({ income_tax: 'profit', 'profit.system': 'quarterly' });
    quarterly.at('2026-04-05');
    await quarterly.note('2026-03-10');
    expect(await quarterly.blocks('2026-03')).toEqual(['PROFIT_TAX_MISSING']);
    expect((await quarterly.listed('PROFIT_TAX_MISSING'))[0]).toMatchObject({ severity: 'block' });

    const annual = await company({ income_tax: 'profit', 'profit.system': 'annual' });
    annual.at('2026-04-05');
    await annual.note('2026-03-10');
    expect((await annual.listed('PROFIT_TAX_MISSING'))[0]).toMatchObject({ severity: 'warn' });
  });
});

describe('depreciation', () => {
  test('a month’s depreciation due and not posted blocks from the month after commissioning', async () => {
    const { s, note, blocks, at, listed } = await company();
    await note('2026-01-10');
    await asset(s);
    expect(await blocks('2026-01')).toEqual([]);
    await s.closeApproved('2026-01');
    at('2026-03-05');
    await note('2026-02-10');
    expect(await blocks('2026-02')).toEqual(['DEPRECIATION_MISSING']);
    expect((await listed('DEPRECIATION_MISSING'))[0]!.next[0]).toMatchObject({
      inputHint: { treatment: 'assets.depreciate', input: { month: '2026-02' } },
    });
    await s.book('assets.depreciate', { month: '2026-02' });
    expect(await blocks('2026-02')).toEqual([]);
  });
});

describe('the year', () => {
  test('its review lists each month’s missing work and its close waits for it', async () => {
    const { s, note, upload, hire, account, at } = await company({
      employer: 'yes',
      'vat.status': 'normal_vat',
      income_tax: 'micro',
    });
    at('2027-01-10');
    await account('Cont curent', '5121', '2026-12-01');
    const sale = await upload({
      number: 'V-1',
      date: '2026-12-10',
      direction: 'sale',
      net: '10000.00',
      tax: '2100.00',
      gross: '12100.00',
    });
    await s.book('invoices.recognize', { documentId: sale.id, account: '704' });
    await note('2026-12-12', '628', '5121', '10.00');
    await hire('Ionescu', { startDate: '2026-12-01', effectiveFrom: '2026-12-01' });
    await s.invoke(s.owner, 'assets.register', {
      number: 'MF-1',
      name: 'Laptop',
      catalogCode: '2.2.9',
      account: '214',
      depreciationAccount: '2814',
      value: '6000.00',
      lifeMonths: 36,
      fiscalLifeMonths: 36,
      commissionedOn: '2026-11-10',
      evidenceId: (await s.evidence('pv.pdf')).id,
    });
    const { items } = await s.invoke<{
      items: { check: string; severity: string; details: { code?: string; period?: string } }[];
    }>(s.owner, 'yearend.review', { financialYearId: s.year.id });
    const missing = items.filter((item) => item.check === 'work.missing');
    expect(missing.map((item) => [item.details.code, item.details.period, item.severity])).toEqual([
      ['STATEMENT_MISSING', undefined, 'block'],
      ['PAYROLL_MISSING', '2026-12', 'block'],
      ['VAT_UNSETTLED', '2026-12', 'block'],
      ['MICRO_TAX_MISSING', '2026-Q4', 'block'],
      ['DEPRECIATION_MISSING', '2026-12', 'block'],
    ]);
    const closing = await s.invoke<ActionView>(s.owner, 'years.close.request', {
      financialYearId: s.year.id,
    });
    const codes = findingsOf(closing).filter((finding) => finding.code === 'YEAR_END_WORK_MISSING');
    expect(codes).toHaveLength(5);
    expect(JSON.stringify(codes)).not.toContain('CIM-Ionescu');
    // The worklist carries the same items, each with its step.
    const work = (await s.work<WorkItem>(s.owner, { kinds: ['yearend.review'] })).filter(
      (item) => item.details.check === 'work.missing',
    );
    expect(work).toHaveLength(5);
    for (const item of work) expect(item.next.length).toBeGreaterThan(0);
  });
});

/** Requests, approves and executes a close without confirming anything on the way. */
async function closeAsAsked(s: Scenario, month: string) {
  const request = await s.invoke<ActionView>(s.owner, 'periods.close.request', { month });
  await s.invoke(s.reviewer, 'actions.approve', {
    id: request.id,
    previewHash: request.previewHash,
  });
  return (await s.invoke<ActionView>(s.reviewer, 'actions.execute', { id: request.id })).status;
}
const connect = (s: Scenario) =>
  s.db.orm.insert(anafConnections).values({
    companyId: s.company.id,
    seq: 1,
    environment: 'test',
    accessSealed: 'sintetic',
    refreshSealed: 'sintetic',
    accessExpiresAt: 0,
    refreshExpiresAt: 0,
    createdBy: s.owner.actorId,
  });
const reviewed = async (s: Scenario, code: string) =>
  (
    await s.invoke<{ items: { check: string; details: { code?: string; period?: string } }[] }>(
      s.owner,
      'yearend.review',
      { financialYearId: s.year.id },
    )
  ).items.filter((item) => item.check === 'work.missing' && item.details.code === code);

/** A purchase invoice known only from its PDF, as an agent reads it. */
async function pdfInvoice(s: Scenario, date: string) {
  const rows = [
    'Factura PDF-7',
    `Data ${date}`,
    'Furnizor RO87654329',
    `Client RO${s.company.cui}`,
    'Net 100.00',
    'TVA 21.00',
    'Total 121.00',
  ];
  const { id: evidenceId } = await s.invoke<{ id: string }>(s.owner, 'evidence.record', {
    filename: 'factura.pdf',
    mediaType: 'application/pdf',
    base64: Buffer.from(
      pdfDocument([{ content: rows.map((row, i) => show(72, 780 - i * 20, row)).join('\n') }]),
    ).toString('base64'),
  });
  const cite = (line: number) => ({ page: 1, line, text: rows[line - 1]! });
  return s.invoke<{ id: string }>(s.owner, 'documents.record', {
    evidenceId,
    kind: 'invoice.received',
    body: {
      number: 'PDF-7',
      issueDate: date,
      currency: 'RON',
      supplier: { name: 'Furnizor SRL', taxId: 'RO87654329', country: 'RO' },
      customer: { name: 'Pilot SRL', taxId: `RO${s.company.cui}`, country: 'RO' },
      lines: [{ description: 'Servicii', net: '100.00', vatCategory: 'S', vatRate: '21' }],
      taxes: [{ base: '100.00', tax: '21.00', category: 'S', rate: '21' }],
      totals: { net: '100.00', tax: '21.00', gross: '121.00' },
    },
    citations: {
      number: cite(1),
      issueDate: cite(2),
      'supplier.taxId': cite(3),
      'customer.taxId': cite(4),
      'totals.net': cite(5),
      'totals.tax': cite(6),
      'totals.gross': cite(7),
    },
  });
}

describe('what the books cannot show', () => {
  test('a month every contract spent without pay is answered by its prepared run', async () => {
    const { s, note, hire, blocks, listed } = await company({ employer: 'yes' });
    await note('2026-01-10');
    const { contractId } = await hire('Suspendat');
    expect(await blocks('2026-01')).toEqual(['PAYROLL_MISSING']);
    expect((await listed('PAYROLL_MISSING'))[0]!.message).toContain('Pentru el, ');
    const run = await s.invoke<{ id: string }>(s.owner, 'payroll.runs.prepare', {
      month: '2026-01',
      entries: [{ contractId, activeDays: 0, items: [] }],
    });
    // Nothing to book: the run cannot be posted.
    const proposal = await s.propose('payroll.recognize', {
      runId: run.id,
      month: '2026-01',
      round: 1,
      authorityId: contractId,
    });
    expect(proposal.issues.some((issue) => issue.severity === 'block')).toBe(true);
    expect(await blocks('2026-01')).toEqual([]);
    // A contract the run does not cover is still missing, as is one with pay in a later run.
    const other = await hire('Platit');
    expect((await listed('PAYROLL_MISSING'))[0]!.details.items).toEqual([other.contractId]);
    await s.invoke(s.owner, 'payroll.runs.prepare', {
      month: '2026-01',
      entries: [{ contractId, activeDays: 0, items: [] }],
    });
    expect((await listed('PAYROLL_MISSING'))[0]!.details.items).toEqual([other.contractId]);
    await s.invoke(s.owner, 'payroll.runs.prepare', { month: '2026-01', entries: [] });
    expect((await listed('PAYROLL_MISSING'))[0]!.details.count).toBe(2);
  });

  test('a contract whose zero run has issues, or that was added after a posted payroll', async () => {
    const { s, note, hire, blocks, payroll } = await company({ employer: 'yes' });
    await note('2026-01-10');
    await hire('Platit');
    await payroll('2026-01');
    expect(await blocks('2026-01')).toEqual([]);
    const late = await hire('Suspendat');
    expect(await blocks('2026-01')).toEqual(['PAYROLL_MISSING']);
    const evidenceId = (await s.evidence('cerere.pdf')).id;
    const correct = (entry: Record<string, unknown>) =>
      s.invoke(s.owner, 'payroll.runs.prepare', {
        month: '2026-01',
        entries: [{ contractId: late.contractId, ...entry }],
        correction: { reason: 'error', evidenceId },
      });
    // Part of the month without its amounts: computed with an issue, every amount still zero.
    await correct({ activeDays: 5 });
    expect(await blocks('2026-01')).toEqual(['PAYROLL_MISSING']);
    await correct({ activeDays: 0, items: [] });
    expect(await blocks('2026-01')).toEqual([]);
    // Terms changed since are not the ones the run computed.
    await s.invoke(s.owner, 'payroll.contracts.record', {
      employeeId: late.employeeId,
      contractId: late.contractId,
      number: 'CIM-Suspendat',
      startDate: '2025-03-01',
      effectiveFrom: '2026-01-15',
      dailyHours: 8,
      mainJob: true,
      occupation: '251201',
      baseSalary: '7000',
    });
    expect(await blocks('2026-01')).toEqual(['PAYROLL_MISSING']);
  });

  test('a micro quarter whose base is zero owes nothing, whatever the year sold before', async () => {
    const { s, note, at, rates, missing } = await company({ income_tax: 'micro' });
    at('2027-01-05');
    await rates();
    await note('2026-02-10', '5311', '7583', '10000.00');
    // Stock variation is outside the base (art. 53 alin. (1) lit. a)).
    await note('2026-06-10', '331', '711', '500.00');
    // March is empty, so June answers for the first quarter too: only that one is due.
    expect(
      (await missing('2026-06')).filter((f) => f.code === 'MICRO_TAX_MISSING').map((f) => f.period),
    ).toEqual(['2026-Q1']);
    const periods = async () =>
      (await reviewed(s, 'MICRO_TAX_MISSING')).map((item) => item.details.period);
    expect(await periods()).toEqual(['2026-Q1']);
    // Revenue that may be excluded: a word, still without the sales' facts.
    await note('2026-06-11', '5311', '7588', '500.00');
    const finding = (await missing('2026-06')).find((f) => f.period === '2026-Q2');
    expect(finding!.message).toContain(
      'toate veniturile trimestrului sunt neimpozabile (art. 53) și impozitul este zero',
    );
    expect(await periods()).toEqual(['2026-Q1']);
    await note('2026-06-12', '5311', '704', '500.00');
    expect(await periods()).toEqual(['2026-Q1', '2026-Q2']);
  });

  test('the fourth quarter adds the year’s exchange gains; the others read their own months', async () => {
    const { s, note, at, missing } = await company({ income_tax: 'micro' });
    at('2027-01-05');
    await note('2026-02-10', '5311', '704', '500.00');
    // Exchange gains are out of their quarter's base (art. 53 alin. (1) lit. h)) and join the
    // fourth's, net of the losses (alin. (2) lit. b)).
    await note('2026-05-10', '5121', '7651', '500.00');
    expect((await reviewed(s, 'MICRO_TAX_MISSING')).map((item) => item.details.period)).toEqual([
      '2026-Q1',
      '2026-Q4',
    ]);
    expect(
      (await missing('2026-12')).filter((f) => f.code === 'MICRO_TAX_MISSING').map((f) => f.period),
    ).toEqual(['2026-Q1', '2026-Q4']);
  });

  test('revenue kept on 768 in an earlier quarter may be taxed in the fourth: a word', async () => {
    const { note, at, missing } = await company({ income_tax: 'micro' });
    at('2027-01-05');
    // A claim settled by the euro's rate: out of June's base, in the year's difference (art. 53
    // alin. (1) lit. i) and alin. (2) lit. b)), as far as a person says.
    await note('2026-06-10', '5311', '768', '10000.00');
    await note('2026-12-10');
    // June, left open, answers for its own quarter.
    const fourth = (await missing('2026-12')).filter((f) => f.code === 'MICRO_TAX_MISSING');
    expect(fourth.map((f) => [f.period, f.acknowledge])).toEqual([['2026-Q4', true]]);
  });
});

describe('a confirmation and its facts', () => {
  test('more revenue on the account confirmed asks again, without showing an amount', async () => {
    const { s, note, blocks, at, rates, listed } = await company({ income_tax: 'micro' });
    at('2026-04-05');
    await rates();
    await note('2026-03-12', '5311', '7588', '500.00');
    const [before] = await listed('MICRO_TAX_MISSING');
    await s.confirm('2026-03', 'MICRO_TAX_MISSING', 'Venitul din 7588 este neimpozabil.');
    expect(await blocks('2026-03')).toEqual([]);
    await note('2026-03-20', '5311', '7588', '90000.00');
    expect(await blocks('2026-03')).toEqual(['MICRO_TAX_MISSING']);
    const [after] = await listed('MICRO_TAX_MISSING');
    expect(after!.id).toBe(before!.id);
    expect(after!.fingerprint).not.toBe(before!.fingerprint);
    // What changed is only in the fingerprint.
    expect(after!.details).toEqual(before!.details);
    const request = await s.invoke<ActionView>(s.owner, 'periods.close.request', {
      month: '2026-03',
    });
    // The fingerprint is random digits, which may spell an amount, and so are the ids.
    const shown = withoutRandomIds(
      JSON.parse(
        JSON.stringify([after, findingsOf(request)], (key, value: unknown) =>
          key === 'fingerprint' ? undefined : value,
        ),
      ),
    );
    expect(shown).not.toMatch(/500|90[ .]?000|facts/);
  });

  test('two quarters under one close are each confirmed; a new expense asks again', async () => {
    const { s, note, blocks, at, listed } = await company({
      income_tax: 'profit',
      'profit.system': 'annual',
    });
    at('2026-07-05');
    await note('2026-02-10');
    await s.closeApproved('2026-02');
    await note('2026-06-10');
    expect(await blocks('2026-06')).toEqual(['PROFIT_TAX_MISSING', 'PROFIT_TAX_MISSING']);
    expect((await listed('PROFIT_TAX_MISSING')).map((item) => item.subject.id)).toEqual([
      '2026-06/tax.income/PROFIT_TAX_MISSING/2026-Q1',
      '2026-06/tax.income/PROFIT_TAX_MISSING/2026-Q2',
    ]);
    await s.confirm('2026-06', 'PROFIT_TAX_MISSING', 'Plata anticipată nu se datorează.');
    expect(await blocks('2026-06')).toEqual([]);
    // The second quarter's facts change, the first's stand.
    await note('2026-06-20');
    expect((await listed('PROFIT_TAX_MISSING')).map((item) => item.details.period)).toEqual([
      '2026-Q2',
    ]);
    expect(await blocks('2026-06')).toEqual(['PROFIT_TAX_MISSING']);
  });

  test('a connection to ANAF asks again how the invoices were checked', async () => {
    const { s, note, at } = await company();
    await note('2026-01-10');
    await s.confirm('2026-01', 'SPV_NEVER_SYNCED', confirmedSpv);
    const severity = async () =>
      findingsOf(
        await s.invoke<ActionView>(s.owner, 'periods.close.request', { month: '2026-01' }),
      ).map((finding) => finding.severity);
    expect(await severity()).toEqual(['warn']);
    at('2026-06-20');
    expect(await severity()).toEqual(['warn']);
    await connect(s);
    expect(await severity()).toEqual(['block']);
  });

  test('an empty month closed on its own is asked by the next close with entries', async () => {
    const { s, note, at, account, missing } = await company();
    await account('Cont curent', '5121');
    await note('2026-01-10');
    await s.confirm('2026-01', 'STATEMENT_MISSING', 'Contul nu a avut mișcări.');
    await s.closeApproved('2026-01');
    at('2026-05-05');
    expect(await closeAsAsked(s, '2026-02')).toBe('executed');
    await note('2026-03-10');
    const asked = findingsOf(
      await s.invoke<ActionView>(s.owner, 'periods.close.request', { month: '2026-03' }),
    );
    expect(asked.map((finding) => finding.code)).toEqual(['SPV_NEVER_SYNCED', 'STATEMENT_MISSING']);
    expect(asked[0]!.message).toContain('perioada februarie 2026 – martie 2026');
    expect(asked[1]!.message).toContain('2026-02-01 – 2026-03-31');
    await s.confirm('2026-03', 'STATEMENT_MISSING', 'Contul nu a avut mișcări.');
    await s.closeApproved('2026-03');
    // Asked once: April answers only for itself.
    await note('2026-04-10');
    expect((await missing('2026-04')).map((finding) => finding.message)).toEqual([
      expect.stringContaining('2026-04-01 – 2026-04-30'),
    ]);
  });

  test('an empty month closed on its own keeps its own blocks, not the next month’s', async () => {
    const { s, note, at, upload, blocks } = await company();
    await note('2026-01-10');
    await s.closeApproved('2026-01');
    at('2026-04-05');
    expect(await closeAsAsked(s, '2026-02')).toBe('executed');
    await note('2026-03-10');
    // February is closed: its late invoice stays on the worklist.
    await upload({ number: 'TARZIU', date: '2026-02-20' });
    expect(await blocks('2026-03')).toEqual([]);
  });

  test('with duties segregated, who confirmed does not approve the close', async () => {
    for (const level of ['on', 'strict']) {
      const { s, note, listed } = await company({ 'controls.segregation': level });
      await note('2026-01-10');
      const [item] = await listed('SPV_NEVER_SYNCED');
      await s.invoke(s.reviewer, 'work.dispose', {
        id: item!.id,
        fingerprint: item!.fingerprint,
        disposition: 'dealt_with',
        reason: confirmedSpv,
      });
      const request = await s.invoke<ActionView>(s.owner, 'periods.close.request', {
        month: '2026-01',
      });
      const approval = { id: request.id, previewHash: request.previewHash };
      expect(await s.refused(s.invoke(s.reviewer, 'actions.approve', approval))).toMatchObject({
        code: 'SEGREGATION',
        message: expect.stringContaining('confirmat'),
      });
    }
    // One person may do both while duties are not segregated.
    const { s, note, listed } = await company();
    await note('2026-01-10');
    const [item] = await listed('SPV_NEVER_SYNCED');
    await s.invoke(s.reviewer, 'work.dispose', {
      id: item!.id,
      fingerprint: item!.fingerprint,
      disposition: 'dealt_with',
      reason: confirmedSpv,
    });
    expect(await closeAsAsked(s, '2026-01')).toBe('executed');
  });
});

describe('an SPV first read late', () => {
  test('days ANAF no longer lists are confirmed; days still listed must be read', async () => {
    const { s, note, at, listed } = await company({}, { efactura: true });
    await note('2026-01-10');
    at('2026-03-20');
    await connect(s);
    // The last days of January are still listed: they are read first.
    expect((await listed('SPV_NEVER_SYNCED'))[0]).toMatchObject({ severity: 'block' });
    await s.invoke(s.owner, 'spv.sync', {
      from: '2026-01-27T00:00:00Z',
      to: '2026-03-20T08:00:00Z',
    });
    const items = await listed('SPV_COVERAGE_GAP');
    expect(items.map((item) => [item.severity, item.message])).toEqual([
      ['block', expect.stringContaining('2026-01-20 – 2026-01-27')],
      ['warn', expect.stringContaining('2026-01-01 – 2026-01-19')],
    ]);
    expect(items[0]!.next.map((step) => step.operation)).toEqual(['spv.sync']);
    expect(items[1]!.next.map((step) => step.operation)).toEqual(['work.dispose']);
    await s.invoke(s.owner, 'spv.sync', {
      from: '2026-01-19T10:00:00Z',
      to: '2026-01-27T10:00:00Z',
    });
    expect((await listed('SPV_COVERAGE_GAP')).map((item) => item.severity)).toEqual(['warn']);
    await s.confirm('2026-01', 'SPV_COVERAGE_GAP', confirmedSpv);
    expect((await s.closeApproved('2026-01')).status).toBe('executed');
  });
});

describe('VAT periods cut short', () => {
  test('a quarter ended by monthly periods is named and confirmed once', async () => {
    const { s, upload, note, at, missing, listed, anaf } = await company({
      'vat.status': 'normal_vat',
      'vat.period': 'quarterly',
      income_tax: 'profit',
      'profit.system': 'annual',
    });
    const sale = await upload({ number: 'V-1', date: '2026-01-10', direction: 'sale' });
    await s.book('invoices.recognize', { documentId: sale.id, account: '704' });
    // Recorded once January is closed: nothing asked then.
    await s.closeApproved('2026-01');
    await s.invoke(s.owner, 'profile.record', {
      axis: 'vat.period',
      value: 'monthly',
      effectiveFrom: '2026-02-01',
      evidenceId: (await s.evidence('vector.pdf')).id,
    });
    at('2026-05-10');
    await note('2026-02-15');
    await note('2026-03-15');
    const [finding, ...rest] = await missing('2026-02');
    expect(rest).toEqual([]);
    expect(finding).toMatchObject({ code: 'VAT_UNSETTLED', period: '2026-Q1', severity: 'block' });
    expect(finding!.message).toContain('TVA din trimestrul I 2026');
    expect(finding!.message).toContain('de o persoană');
    const items = await listed('VAT_UNSETTLED');
    expect(items.map((item) => [item.period, item.severity])).toEqual([['2026-02', 'warn']]);
    expect(items[0]!.next.map((step) => step.operation)).toEqual(['work.dispose']);
    // The treatment refuses the quarter, which is why a person answers for it.
    const settlement = await s.propose('vat.settle', {
      period: '2026-Q1',
      date: '2026-03-31',
      authorityId: anaf.id,
      evidenceId: (await s.evidence('decont.pdf')).id,
    });
    expect(settlement.issues.map((issue) => issue.code)).toEqual(['VAT_PERIOD']);
    await s.confirm('2026-02', 'VAT_UNSETTLED', 'Regularizarea s-a făcut în afara aplicației.');
    await s.closeApproved('2026-02');
    expect((await missing('2026-03')).map((f) => f.code)).toEqual(['PROFIT_TAX_MISSING']);
  });

  test('one ended in the month asked is confirmed there; more VAT in it asks again', async () => {
    const { s, upload, note, at, missing, blocks } = await company({
      'vat.status': 'normal_vat',
      'vat.period': 'quarterly',
    });
    await s.invoke(s.owner, 'profile.record', {
      axis: 'vat.period',
      value: 'monthly',
      effectiveFrom: '2026-02-01',
      evidenceId: (await s.evidence('vector.pdf')).id,
    });
    const sell = async (number: string) => {
      const sale = await upload({ number, date: '2026-01-10', direction: 'sale' });
      await s.book('invoices.recognize', { documentId: sale.id, account: '704' });
    };
    await sell('V-1');
    expect(await blocks('2026-01')).toEqual(['VAT_UNSETTLED']);
    await s.confirm('2026-01', 'VAT_UNSETTLED', 'Regularizarea s-a făcut în afara aplicației.');
    expect(await blocks('2026-01')).toEqual([]);
    await sell('V-2');
    expect(await blocks('2026-01')).toEqual(['VAT_UNSETTLED']);
    await s.confirm('2026-01', 'VAT_UNSETTLED', 'Regularizarea s-a făcut în afara aplicației.');
    await s.closeApproved('2026-01');
    at('2026-03-10');
    await note('2026-02-15');
    expect(await missing('2026-02')).toEqual([]);
  });
});

describe('VAT in periods that are not the company’s', () => {
  const options = {
    declarant: { lastName: 'Popescu', firstName: 'Ana', role: 'Administrator' },
    caen: '6201',
    bank: 'Banca Exemplu',
    account: 'RO49AAAA1B31007593840000',
  };
  type Refused = { code: string; message: string; details?: { question?: unknown } };
  type Summary = {
    rows: Record<string, number>;
    outside?: unknown;
    outsideDifferences?: { period: string; difference: string }[];
  };

  /** Sales of 1.000 lei with 210 lei of VAT, and the returns that declare them. */
  async function seller(facts: Record<string, string> = {}) {
    const c = await company({ 'vat.status': 'normal_vat', ...facts }, { cui: '18547290' });
    const { s, upload } = c;
    await s.invoke(s.owner, 'sales.seller.record', {
      details: {
        name: 'Pilot SRL',
        vatId: `RO${s.company.cui}`,
        address: { lines: ['Str. Lungă 10'], city: 'Galați', subdivision: 'RO-GL', country: 'RO' },
      },
    });
    const sell = async (number: string, date: string) => {
      const sale = await upload({
        number,
        date,
        direction: 'sale',
        net: '1000.00',
        tax: '210.00',
        gross: '1210.00',
      });
      return s.book('invoices.recognize', { documentId: sale.id, account: '704' });
    };
    const period = async (value: string, effectiveFrom: string) =>
      s.invoke(s.owner, 'profile.record', {
        axis: 'vat.period',
        value,
        effectiveFrom,
        evidenceId: (await s.evidence('vector.pdf')).id,
      });
    const prepare = (of: string, more: Record<string, unknown> = {}) =>
      s.invoke<{ id: string; steps: { detail: string }[] }>(s.owner, 'declarations.prepare', {
        kind: 'D300',
        period: of,
        options: { ...options, ...more },
      });
    const summary = async (of: string, more: Record<string, unknown> = {}) => {
      const { id, steps } = await prepare(of, more);
      return { id, ...(JSON.parse(steps[0]!.detail) as Summary) };
    };
    const problems = async (of: string) =>
      ((await s.refused(prepare(of)))?.details as { problems?: Refused[] } | undefined)?.problems ??
      [];
    /** The return's refusals about such VAT. */
    const left = async (of: string) =>
      (await problems(of)).filter((problem) => problem.code === 'D300_VAT_OUTSIDE');
    /** Records a period's return as filed outside the engine, with its balances. */
    const filed = async (of: string, payable: number, submittedOn: string) => {
      const asked = await s.invoke<{ id: string }>(s.owner, 'questions.ask', {
        kind: 'obligation.filed',
        subject: { kind: 'obligation', id: `D300/${of}` },
        params: { kind: 'D300', period: of },
      });
      await s.invoke(s.owner, 'questions.answer', {
        questionId: asked.id,
        value: {
          registrationNumber: `INTERNT-${of}`,
          submittedOn,
          evidenceId: (await s.evidence('vector.pdf')).id,
          payable,
          negative: 0,
          refundRequested: false,
          booksComplete: true,
        },
      });
    };
    const answer = async (problem: Refused, value: string) => {
      const asked = await s.invoke<{ id: string }>(
        s.owner,
        'questions.ask',
        problem.details!.question as Record<string, unknown>,
      );
      await s.invoke(s.owner, 'questions.answer', { questionId: asked.id, value: { value } });
    };
    return { ...c, sell, period, summary, problems, left, answer, filed };
  }
  const warned = async (s: Scenario) =>
    (
      await s.invoke<{ items: { severity: string; message: string; details: Finding }[] }>(
        s.owner,
        'yearend.review',
        { financialYearId: s.year.id },
      )
    ).items
      .filter((item) => item.details.code === 'VAT_UNSETTLED')
      .map((item) => [item.details.period, item.severity]);

  test('a month booked before the quarterly period is missing from the quarter’s return, which waits for a person', async () => {
    const { s, at, sell, period, summary, left, answer, missing } = await seller();
    at('2026-04-10');
    await sell('V-1', '2026-01-10');
    // April is the next return's.
    await sell('V-3', '2026-04-05');
    await period('quarterly', '2026-01-01');
    await sell('V-2', '2026-02-10');
    const finding = (await missing('2026-01')).find((f) => f.code === 'VAT_UNSETTLED')!;
    expect(finding.period).toBe('2026-01');
    expect(finding.message).toContain('înainte ca perioada fiscală trimestrială să fie trecută');
    expect(finding.message).toContain('decontul pentru trimestrul I 2026');
    expect(finding.message).not.toContain('s-a schimbat în acest interval');
    const [problem, ...others] = await left('2026-Q1');
    expect(others).toEqual([]);
    expect(problem!.message).toContain(
      'ianuarie 2026 (colectată 210.00 lei, deductibilă 0.00 lei)',
    );
    expect(await warned(s)).toContainEqual(['2026-01', 'warn']);
    // Booked again, the sale would not move: a reversal is the quarter's, not January's.
    await answer(problem!, 'separately');
    const declared = await summary('2026-Q1');
    expect(declared.rows.R9_2).toBe(210);
    expect(declared.outside).toEqual([{ period: '2026-01', output: '210.00', input: '0.00' }]);
  });

  test('a quarter booked before the monthly period is missing from its months’ returns', async () => {
    const { at, note, sell, period, left, missing } = await seller({ 'vat.period': 'quarterly' });
    await sell('V-1', '2026-01-10');
    await period('monthly', '2026-01-01');
    at('2026-04-10');
    await note('2026-03-15');
    expect(await left('2026-01')).toHaveLength(1);
    const finding = (await missing('2026-03')).find((f) => f.code === 'VAT_UNSETTLED')!;
    expect(finding.period).toBe('2026-Q1');
    expect(finding.message).toContain('înainte ca perioada fiscală lunară să fie trecută');
    expect(finding.message).toContain('deconturile lunilor din trimestru');
  });

  test('a person says how it was declared; the review still shows it, more VAT asks again', async () => {
    const { s, at, sell, period, summary, left, answer } = await seller({
      'vat.period': 'quarterly',
    });
    await sell('V-1', '2026-01-10');
    await period('monthly', '2026-02-01');
    at('2026-03-10');
    await sell('V-2', '2026-02-10');
    const [problem] = await left('2026-02');
    expect(problem!.message).toContain('trimestrul I 2026 (colectată 210.00 lei');
    await answer(problem!, 'declared');
    const declared = await summary('2026-02');
    expect(declared.rows.R9_2).toBe(210);
    expect(declared.outside).toEqual([{ period: '2026-Q1', output: '210.00', input: '0.00' }]);
    // More VAT in the quarter: the return prepared is stale, and the question is asked again.
    await sell('V-3', '2026-01-12');
    const { preview } = await s.invoke<ActionView>(s.owner, 'declarations.authorize.request', {
      artifactId: declared.id,
    });
    expect((preview as { findings: Finding[] }).findings.map((f) => f.code)).toContain('STALE');
    expect((await left('2026-02'))[0]!.message).toContain('colectată 420.00 lei');
    // The confirmation closes the month; the balance stays on 4427 and in the review.
    await s.confirm('2026-01', 'VAT_UNSETTLED', 'Declarată separat, prin decontul lunii ianuarie.');
    await s.closeApproved('2026-01');
    expect(await warned(s)).toContainEqual(['2026-Q1', 'warn']);
    at('2026-12-28');
    const listed = (await s.work<WorkItem>(s.owner, { kinds: ['yearend.review'] })).filter(
      (item) => item.details.code === 'VAT_UNSETTLED' && item.details.period === '2026-Q1',
    );
    expect(listed.map((item) => item.severity)).toEqual(['warn']);
  });

  test('each leu is asked about once: beside the return filed outside for its day, or as VAT left out', async () => {
    const { at, sell, period, summary, problems, left, answer, filed } = await seller({
      'vat.period': 'quarterly',
    });
    const codes = async (of: string) =>
      (await problems(of)).flatMap(({ code }) =>
        code === 'D300_VAT_OUTSIDE' || code === 'OUTSIDE_VAT_DIFFERS' ? [code] : [],
      );
    at('2026-03-20');
    // Booked on the quarter, before the monthly period was recorded.
    await sell('V-1', '2026-01-10');
    await sell('V-2', '2026-02-10');
    await sell('V-3', '2026-03-10');
    await period('monthly', '2026-01-01');
    await sell('V-4', '2026-03-12');
    at('2026-04-10');
    expect((await left('2026-03'))[0]!.message).toContain('colectată 630.00 lei');
    // January's return, filed outside, holds V-1: the others are in no return yet.
    await filed('2026-01', 210, '2026-02-24');
    expect(await codes('2026-02')).toEqual(['D300_VAT_OUTSIDE']);
    expect((await left('2026-03'))[0]!.message).toContain('colectată 420.00 lei');
    // February's holds V-2 with January's 210 lei unpaid, and 80 lei the books do not have.
    await filed('2026-02', 500, '2026-03-19');
    expect((await codes('2026-03')).sort()).toEqual(['D300_VAT_OUTSIDE', 'OUTSIDE_VAT_DIFFERS']);
    const both = await problems('2026-03');
    expect(both.find(({ code }) => code === 'OUTSIDE_VAT_DIFFERS')!.details).toMatchObject({
      differences: [{ period: '2026-02', filed: '500.00', books: '420.00', difference: '80.00' }],
    });
    const rest = both.find(({ code }) => code === 'D300_VAT_OUTSIDE')!;
    expect(rest.message).toContain('trimestrul I 2026 (colectată 210.00 lei');
    // One answer does not stand for the other, and the summary keeps both.
    await answer(rest, 'separately');
    expect(await codes('2026-03')).toEqual(['OUTSIDE_VAT_DIFFERS']);
    const declared = await summary('2026-03', {
      confirmedOutside: [{ period: '2026-02', difference: '80.00', reason: 'Factură verificată' }],
    });
    expect(declared.rows.R9_2).toBe(210);
    expect(declared.outside).toEqual([{ period: '2026-Q1', output: '210.00', input: '0.00' }]);
    expect(declared.outsideDifferences).toMatchObject([{ period: '2026-02', difference: '8000' }]);
    // March's holds the rest: the quarter's VAT is asked about no more.
    await filed('2026-03', 920, '2026-04-09');
    expect(await codes('2026-04')).toEqual(['OUTSIDE_VAT_DIFFERS']);
  });

  test('a quarter cut short and filed outside is compared by the first month after it, and closes', async () => {
    const { s, at, sell, period, summary, problems, filed, missing } = await seller({
      'vat.period': 'quarterly',
    });
    at('2026-03-10');
    await sell('V-1', '2026-01-10');
    await period('monthly', '2026-02-01');
    await sell('V-2', '2026-02-10');
    await filed('2026-Q1', 210, '2026-02-24');
    expect((await problems('2026-02')).filter(({ code }) => /OUTSIDE/.test(code))).toEqual([]);
    const declared = await summary('2026-02');
    expect(declared.rows.R9_2).toBe(210);
    expect(declared.outside).toBeUndefined();
    expect((await missing('2026-01')).map((f) => f.code)).toContain('VAT_UNSETTLED');
    await s.confirm('2026-01', 'VAT_UNSETTLED', 'Regularizată prin notă contabilă.');
    await s.closeApproved('2026-01');
  });

  test('a month whose return was filed outside closes once its VAT is settled', async () => {
    const { s, at, sell, settle, filed, missing } = await seller();
    at('2026-03-10');
    await sell('V-1', '2026-01-10');
    await filed('2026-01', 210, '2026-02-24');
    expect((await missing('2026-01')).map((f) => f.code)).toContain('VAT_UNSETTLED');
    await settle('2026-01', '2026-01-31');
    expect((await missing('2026-01')).map((f) => f.code)).not.toContain('VAT_UNSETTLED');
    await s.closeApproved('2026-01');
  });
});

describe('the profit tax and the company’s year', () => {
  test('a later quarter posted covers the earlier ones, whose tax it holds', async () => {
    const { s, at, rates, note, blocks, anaf } = await company({
      income_tax: 'profit',
      'profit.system': 'quarterly',
    });
    at('2026-07-05');
    await rates();
    await note('2026-02-10', '5311', '704', '10000.00');
    await note('2026-06-10', '5311', '704', '10000.00');
    expect(await blocks('2026-06')).toEqual([
      'EARLIER_OPEN',
      'PROFIT_TAX_MISSING',
      'PROFIT_TAX_MISSING',
    ]);
    const question = await s.invoke<{ id: string }>(s.owner, 'questions.ask', {
      kind: 'profit.losses',
      subject: { kind: 'company', id: 'losses' },
      params: { asOf: '2026-01-01' },
    });
    await s.invoke(s.owner, 'questions.answer', {
      questionId: question.id,
      value: { vintages: [], evidenceIds: [(await s.evidence('d101.pdf')).id] },
    });
    const tax = await s.invoke<ProposalView>(s.owner, 'proposals.propose', {
      treatment: 'tax.profit',
      input: { period: '2026-Q2', date: '2026-06-30', authorityId: anaf.id },
      basis: { answers: [question.id] },
    });
    await s.post(
      await s.approve(
        tax,
        s.reviewer,
        tax.issues.filter((issue) => issue.severity === 'ack').map((issue) => issue.code),
      ),
    );
    // March has no entries, so June answers for the first quarter too.
    await s.closeApproved('2026-02');
    expect(await blocks('2026-06')).toEqual([]);
    expect((await reviewed(s, 'PROFIT_TAX_MISSING')).map((item) => item.details.period)).toEqual([
      '2026-Q3',
    ]);
  });

  test('a year that is not the calendar’s is warned at its own quarters', async () => {
    const { s, at, note, listed } = await company({
      income_tax: 'profit',
      'profit.system': 'quarterly',
    });
    for (const kind of ['financial', 'fiscal'])
      for (const [label, from, to] of [
        ['2027 scurt', '2027-01-01', '2027-08-31'],
        ['2027-2028', '2027-09-01', '2028-08-31'],
      ])
        await s.invoke(s.owner, 'years.create', { kind, label, from, to });
    at('2028-09-05');
    await note('2027-11-10');
    const items = (await listed('PROFIT_TAX_OTHER_YEAR')).map((item) => [
      item.period,
      item.severity,
    ]);
    expect(items).toEqual([
      ['2027-11', 'warn'],
      ['2028-02', 'warn'],
      ['2028-05', 'warn'],
    ]);
    expect(await listed('PROFIT_TAX_MISSING')).toEqual([]);
  });
});

describe('warnings that do not hold the close', () => {
  test('revenue without a tax regime, bank entries without a bank account, a PDF invoice', async () => {
    const { s, note, at, missing, account, listed } = await company();
    at('2026-04-05');
    await note('2026-03-11', '628', '5121', '100.00');
    expect(await missing('2026-03')).toMatchObject([
      { code: 'BANK_ACCOUNT_UNREGISTERED', severity: 'warn' },
    ]);
    await account('Cont curent', '5121', '2026-04-01');
    expect(await missing('2026-03')).toEqual([]);
    await note('2026-03-10', '5311', '704', '50000.00');
    expect(await missing('2026-03')).toMatchObject([
      { code: 'INCOME_TAX_UNKNOWN', severity: 'warn', period: '2026-Q1' },
    ]);
    expect((await listed('INCOME_TAX_UNKNOWN'))[0]!.next[0]).toMatchObject({
      operation: 'profile.record',
      inputHint: { axis: 'income_tax' },
    });
    await pdfInvoice(s, '2026-03-12');
    const [document] = (await missing('2026-03')).filter((f) => f.code === 'INVOICE_UNBOOKED');
    expect(document).toMatchObject({ severity: 'warn', count: 1 });
    expect(document!.message).toContain('PDF-7 din 2026-03-12');
    expect((await listed('INVOICE_UNBOOKED'))[0]!.next[0]!.operation).toBe('work.list');
    expect((await s.closeApproved('2026-03')).status).toBe('executed');
  });
});

describe('next steps that work', () => {
  test('VAT left after a settlement proposes the next round', async () => {
    const { s, upload, blocks, listed, settle, anaf } = await company({
      'vat.status': 'normal_vat',
    });
    const sell = async (number: string) => {
      const sale = await upload({ number, date: '2026-01-10', direction: 'sale' });
      await s.book('invoices.recognize', { documentId: sale.id, account: '704' });
    };
    await sell('V-1');
    await settle('2026-01', '2026-01-31');
    await sell('V-2');
    const [item] = await listed('VAT_UNSETTLED');
    const hint = item!.next[0]!.inputHint as { treatment: string; input: Record<string, unknown> };
    expect(hint.input).toEqual({ period: '2026-01', round: 2 });
    await s.book(hint.treatment, {
      ...hint.input,
      date: '2026-01-31',
      authorityId: anaf.id,
      evidenceId: (await s.evidence('decont.pdf')).id,
    });
    expect(await blocks('2026-01')).toEqual([]);
  });

  test('an invoice with an open proposal names it and the step it waits for', async () => {
    const { s, upload, note, listed } = await company();
    await note('2026-01-10');
    const document = await upload({ number: 'F-1', date: '2026-01-12' });
    const steps = async () => (await listed('EFACTURA_UNBOOKED'))[0]!;
    expect((await steps()).next.map((step) => step.operation)).toEqual(['work.list']);
    const proposal = await s.propose('invoices.recognize', {
      documentId: document.id,
      account: '628',
      deduction: 'none',
    });
    const waiting = await steps();
    expect(waiting.message).toContain('F-1 din 2026-01-12 (propunerea așteaptă aprobarea)');
    expect(waiting.next).toMatchObject([
      {
        operation: 'proposals.approve',
        by: 'human',
        inputHint: {
          proposalId: proposal.id,
          version: proposal.version,
          effectHash: proposal.effectHash,
        },
      },
    ]);
    await s.approve(proposal);
    const approved = await steps();
    expect(approved.message).toContain('(propunerea este aprobată și necontabilizată)');
    expect(approved.next[0]).toMatchObject({
      operation: 'ledger.post',
      inputHint: { proposalId: proposal.id },
    });
    // Another invoice nobody proposed keeps the way to its own item.
    await upload({ number: 'F-2', date: '2026-01-13' });
    expect((await steps()).next.map((step) => step.operation)).toEqual([
      'ledger.post',
      'work.list',
    ]);
  });

  test('an asset registered after its month was depreciated asks for that month again', async () => {
    const { s, note, at, listed, blocks } = await company();
    await note('2026-01-10');
    await asset(s);
    await s.closeApproved('2026-01');
    at('2026-04-05');
    const february = await s.book('assets.depreciate', { month: '2026-02' });
    expect(await blocks('2026-02')).toEqual([]);
    await asset(s, { number: 'MF-2' });
    // February's own close says so, before the books move on.
    expect(await blocks('2026-02')).toEqual(['DEPRECIATION_MISSING']);
    const [item] = await listed('DEPRECIATION_MISSING');
    expect(item!.message).toContain('înainte ca mijlocul fix MF-2 să fie trecut în registru');
    expect(item!.message).toContain('stornați-o și înregistrați-o din nou');
    expect(item!.next[0]).toMatchObject({
      operation: 'proposals.propose',
      inputHint: { treatment: 'ledger.reverse', input: { entryId: february.entry!.id } },
    });
    await s.book('ledger.reverse', {
      entryId: february.entry!.id,
      date: '2026-02-28',
      reason: 'Amortizarea lunii se reface cu MF-2.',
      method: 'red',
      evidenceId: (await s.evidence('nota.pdf')).id,
    });
    expect((await listed('DEPRECIATION_MISSING'))[0]!.next[0]).toMatchObject({
      inputHint: { treatment: 'assets.depreciate', input: { month: '2026-02' } },
    });
    await s.book('assets.depreciate', { month: '2026-02' });
    expect(await blocks('2026-02')).toEqual([]);
  });

  test('land is not depreciated', async () => {
    const { s, note, at, blocks } = await company();
    await note('2026-01-10');
    await asset(s, { number: 'T-1', name: 'Teren', account: '2111', depreciationAccount: '2811' });
    await s.closeApproved('2026-01');
    at('2026-03-05');
    await note('2026-02-10');
    expect(await blocks('2026-02')).toEqual([]);
  });

  test('payroll of a month whose rules are missing names the rule', async () => {
    const { s, at, note, hire, listed } = await company({ employer: 'yes' });
    await s.invoke(s.owner, 'years.create', {
      kind: 'financial',
      label: '2027',
      from: '2027-01-01',
      to: '2027-12-31',
    });
    // The pay rules are reviewed through June 2027.
    at('2027-08-05');
    await note('2027-07-10');
    await hire('Ionescu', { startDate: '2027-07-01', effectiveFrom: '2027-07-01' });
    const [item] = await listed('PAYROLL_MISSING');
    expect(item!.message).toContain(
      'lipsește o regulă verificată: „Rotunjirea contribuțiilor și a impozitului la leu',
    );
    expect(item!.message).toContain('regula nu este verificată pentru această perioadă');
  });
});

describe('agent-ready', () => {
  test('each finding has its entry, with the operations its steps name', async () => {
    const { s } = await company();
    expect(closeAgent.detectors.map((item) => item.code).toSorted()).toEqual(
      Object.keys(missingWorkSteps).toSorted(),
    );
    for (const detector of closeAgent.detectors) {
      expect(workKinds as readonly string[]).toContain(detector.kind);
      const steps = missingWorkSteps[detector.code]!('2026-03', {
        code: detector.code,
        severity: 'block',
        message: '',
      });
      const named = detector.next.map((step) => step.operation);
      for (const step of steps) expect(named).toContain(step.operation);
      for (const operation of named) expect(s.engine.operations.find(operation)).toBeDefined();
    }
    expect(yearEndAgent.detectors.map((item) => item.check)).toContain('work.missing');
  });
});
