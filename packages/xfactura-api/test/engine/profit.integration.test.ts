import { afterAll, describe, expect, test } from 'bun:test';
import path from 'node:path';
import { questionKindIds } from 'xfactura-core/questions/kinds';
import { agent } from 'xfactura-core/ro/profit';
import { DukIntegrator } from '../../source/engine/adapters/declaration-validator';
import { workKinds } from '../../source/engine/kernel/work';
import type { Actor } from '../../source/engine/kernel/commands';
import type { ProposalView } from '../../source/engine/kernel/views';
import { journal, scenario, type Scenario } from './scenario';
import { formatsThrough2026 } from './fixtures/formats';
import type { ReturnFormats } from 'xfactura-core/ro/declarations/formats';

/*
 * The profit tax end to end (P1) and the micro ↔ profit transitions (P2), synthetic: amounts by
 * hand from Codul fiscal title II, the returns through ANAF's validators when DUKIntegrator and
 * Java are installed (skipped otherwise, never passed).
 */

const open: Scenario[] = [];
afterAll(async () => {
  await Promise.all(open.map((s) => s.dispose()));
});

const dist = path.join(import.meta.dir, '../../../..', '.validators/anaf/dist');
const available = DukIntegrator.available(dist) && Bun.which('java') !== null;

const bnr = (date: string, rate: string) => `<?xml version="1.0" encoding="utf-8"?>
<DataSet xmlns="http://www.bnr.ro/xsd"><Header><Publisher>National Bank of Romania</Publisher><PublishingDate>${date}</PublishingDate><MessageType>DR</MessageType></Header>
<Body><Subject>Reference rates</Subject><OrigCurrency>RON</OrigCurrency>
<Cube date="${date}"><Rate currency="EUR">${rate}</Rate></Cube>
</Body></DataSet>`;

type Question = { id: string; status: string };
type Declaration = { id: string; state: string; steps: { detail: string | null }[] };
const declarant = { lastName: 'Popescu', firstName: 'Ana', role: 'Administrator' };

/** On the registry's layouts unless given: the D101 of FY2026 has none verified. */
async function company(
  facts: Record<string, [string, string][]>,
  formats?: ReturnFormats,
  now = '2026-12-15T10:00:00Z',
) {
  // The engine's day: mid-December 2026, so the worklist reads the year under profit tax.
  const s = await scenario({
    cui: '18547290',
    clock: () => Date.parse(now),
    ...(formats ? { formats } : {}),
    ...(available ? { declarationValidator: new DukIntegrator(dist) } : {}),
  });
  open.push(s);
  for (const [axis, values] of Object.entries(facts))
    for (const [value, effectiveFrom] of values)
      await s.invoke(s.owner, 'profile.record', {
        axis,
        value,
        effectiveFrom,
        evidenceId: (await s.evidence(`${axis}.pdf`)).id,
      });
  for (const [date, rate] of [
    ['2025-12-31', '5.0800'],
    ['2026-03-31', '5.0900'],
    ['2026-06-30', '5.0900'],
    ['2026-09-30', '5.0900'],
    ['2026-12-31', '5.0900'],
  ] as const) {
    const { id } = await s.invoke<{ id: string }>(s.owner, 'evidence.record', {
      filename: `bnr-${date}.xml`,
      mediaType: 'application/xml',
      base64: Buffer.from(bnr(date, rate)).toString('base64'),
    });
    await s.importRatesAhead(id);
  }
  await s.invoke(s.owner, 'sales.seller.record', {
    details: {
      name: 'Exemplu Servicii SRL',
      vatId: 'RO18547290',
      address: { lines: ['Str. Lungă 10'], city: 'Galați', subdivision: 'RO-GL', country: 'RO' },
    },
  });
  const anaf = await s.invoke<{ id: string }>(s.owner, 'parties.create', {
    kind: 'ro_public_institution',
    country: 'RO',
    name: 'ANAF',
  });
  /** A cash note: revenue or expense against the bank, on a day. */
  const note = async (date: string, account: string, amount: string) => {
    const revenue = account.startsWith('7');
    return s.book(
      'ledger.general',
      journal(
        (await s.evidence('nota.pdf')).id,
        [
          { account: revenue ? '5121' : account, side: 'D', amount },
          { account: revenue ? account : '5121', side: 'C', amount },
        ],
        { date },
      ),
    );
  };
  const acks = (proposal: ProposalView) =>
    proposal.issues.filter((issue) => issue.severity === 'ack').map((issue) => issue.code);
  const post = async (proposal: ProposalView) =>
    s.post(await s.approve(proposal, s.reviewer, acks(proposal)));
  /** Asks what a blocked proposal's issue names, answers it as the owner, returns the question. */
  const answerIssue = async (
    proposal: ProposalView,
    code: string,
    value: unknown,
    about?: string,
  ) => {
    const issue = proposal.issues.find(
      (item) =>
        item.code === code &&
        (about === undefined ||
          (item.details as { question: { subject: { id: string } } }).question.subject.id ===
            about),
    )!;
    const question = (issue.details as { question: Record<string, unknown> }).question;
    const asked = await s.invoke<Question>(s.owner, 'questions.ask', question);
    await s.invoke(s.owner, 'questions.answer', { questionId: asked.id, value });
    return asked.id;
  };
  const prepare = (kind: string, period: string, options: Record<string, unknown>) =>
    s.invoke<Declaration>(s.owner, 'declarations.prepare', {
      kind,
      period,
      options: { declarant, ...options },
    });
  return { s, anaf, note, post, acks, answerIssue, prepare };
}

const lines = (proposal: ProposalView) =>
  proposal.effect?.lines.map((line) => `${line.side} ${line.account} ${line.amount}`) ?? [];
const codes = (proposal: ProposalView) => proposal.issues.map((issue) => issue.code);
const position = (proposal: ProposalView) =>
  (proposal.effect?.explanation.details as { position: { rows: Record<string, string> } }).position;
const rowsOf = (proposal: ProposalView, ...names: string[]) =>
  names.map((name) => position(proposal).rows[name]);

async function work(s: Scenario, actor: Actor, kinds: string[]) {
  return s.work(actor, { kinds });
}

describe('the module is agent-ready', () => {
  test('its detectors are worklist kinds, its questions question kinds, its steps operations', async () => {
    const { s } = await company({});
    for (const detector of agent.detectors) {
      expect(workKinds).toContain(detector.kind);
      for (const step of detector.next)
        expect(s.engine.operations.find(step.operation)).toBeDefined();
    }
    for (const question of agent.questions) expect(questionKindIds).toContain(question.kind);
    expect(s.engine.operations.find('tax.profit.propose')?.toolset).toBe('tax');
    expect(agent.templates).toEqual([]);
  });
});

describe('profit tax (P1)', () => {
  test('deducts fiscal depreciation from the original commissioning of a taken-over asset', async () => {
    const { s, anaf, note, post, acks, answerIssue } = await company({
      'entity.form': [['srl', '2020-01-01']],
      'vat.status': [['non_vat', '2020-01-01']],
      income_tax: [['profit', '2026-01-01']],
      'profit.system': [['quarterly', '2026-01-01']],
    });
    await s.book(
      'ledger.general',
      journal(
        (await s.evidence('balanta-deschidere.pdf')).id,
        [
          { account: '214', side: 'D', amount: '3600.00' },
          { account: '2814', side: 'C', amount: '1200.00' },
          { account: '1012', side: 'C', amount: '2400.00' },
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
      commissionedOn: '2024-10-15',
      evidenceId: (await s.evidence('pv-punere-in-functiune.pdf')).id,
    });
    const takeoverInput = {
      date: '2026-01-01',
      evidenceId: (await s.evidence('registru-mijloace-fixe.pdf')).id,
      assets: [{ assetId, depreciated: '1200.00', remainingMonths: 22 }],
    };
    let takeover = await s.propose('assets.takeover', takeoverInput);
    expect(takeover.effect).toBeNull();
    expect(takeover.issues).toMatchObject([
      {
        code: 'ASSET_FISCAL',
        severity: 'block',
        message: expect.stringContaining('assets.recordFiscal'),
      },
    ]);
    const recordBasis = async (method: string) =>
      s.invoke(s.owner, 'assets.recordFiscal', {
        assetId,
        method,
        value: '6000.00',
        m1: false,
        evidenceId: (await s.evidence('fisa-fiscala.pdf')).id,
      });
    await recordBasis('linear');
    takeover = await s.revise('assets.takeover', takeover, takeoverInput);
    const acknowledged = await s.approve(takeover, s.reviewer, acks(takeover));
    await recordBasis('degressive');
    expect((await s.refused(s.post(acknowledged)))?.code).toBe('STALE');
    takeover = await s.revise('assets.takeover', acknowledged, takeoverInput);
    expect(takeover.issues).toContainEqual(
      expect.objectContaining({
        code: 'ASSET_TAKEOVER_FISCAL',
        severity: 'ack',
        details: {
          assets: [
            {
              assetId,
              number: 'MF-PRELUAT',
              basis: { value: '6000.00', method: 'degressive', lifeMonths: 36 },
              fiscalDepreciation: '3250.00',
            },
          ],
        },
      }),
    );
    await post(takeover);

    await note('2026-01-20', '704', '10000.00');
    for (let month = 1; month <= 12; month++)
      await s.book('assets.depreciate', { month: `2026-${String(month).padStart(2, '0')}` });
    const input = { period: '2026', date: '2026-12-31', authorityId: anaf.id };
    let tax = await s.propose('tax.profit', input);
    const losses = await answerIssue(tax, 'PROFIT_LOSSES', {
      vintages: [],
      evidenceIds: [(await s.evidence('d101-2025.pdf')).id],
    });
    tax = await s.invoke<ProposalView>(s.owner, 'tax.profit.revise', {
      proposalId: tax.id,
      version: tax.version,
      input,
      basis: { answers: [losses] },
    });
    // Book depreciation is added back. The fiscal line is in years two and three of the basis.
    expect(rowsOf(tax, 'P28', 'P11', 'P40')).toEqual(['1309', '1500', '8500']);
    expect((await post(tax)).status).toBe('posted');
  });

  test('a year under the quarterly system: questions, fiscal depreciation, D100 and D101', async () => {
    // The D101 of FY2026, in the layout of 2025: the engine refuses it until someone verifies one.
    const { s, anaf, note, post, answerIssue, prepare } = await company(
      {
        'entity.form': [['srl', '2020-01-01']],
        'vat.status': [['non_vat', '2020-01-01']],
        income_tax: [['profit', '2026-01-01']],
        'profit.system': [['quarterly', '2026-01-01']],
      },
      formatsThrough2026,
    );
    await note('2026-02-10', '704', '50000.00');
    await note('2026-02-15', '628', '20000.00');
    await note('2026-03-05', '623', '1000.00');
    const input = (period: string, date: string, extra: Record<string, unknown> = {}) => ({
      period,
      date,
      authorityId: anaf.id,
      ...extra,
    });

    // The worklist names the account to classify before anyone proposes.
    const items = await work(s, s.owner, ['profit.unclassified']);
    expect(items.map((item) => item.subject.id)).toEqual(['623/2026']);

    // Q1: the protocol account and the losses carried in are asked, never guessed.
    let q1 = await s.propose('tax.profit', input('2026-Q1', '2026-03-31'));
    expect(codes(q1)).toEqual(expect.arrayContaining(['PROFIT_CLASSIFICATION', 'PROFIT_LOSSES']));
    const evidence = (await s.evidence('analiza-623.pdf')).id;
    const protocol = await answerIssue(q1, 'PROFIT_CLASSIFICATION', {
      nature: 'protocol',
      evidenceIds: [evidence],
    });
    const losses = await answerIssue(q1, 'PROFIT_LOSSES', {
      vintages: [],
      evidenceIds: [(await s.evidence('d101-2025.pdf')).id],
    });
    q1 = await s.invoke<ProposalView>(s.owner, 'tax.profit.revise', {
      proposalId: q1.id,
      version: q1.version,
      input: input('2026-Q1', '2026-03-31'),
      basis: { answers: [protocol, losses] },
    });
    // 50,000 − 21,000 = 29,000; protocol limit 2% × 30,000 = 600, 400 over; 29,400 × 16% = 4,704.
    expect(rowsOf(q1, 'P7', 'P26', 'P40', 'P41')).toEqual(['29000', '400', '29400', '4704']);
    expect(lines(q1)).toEqual(['D 691 4704.00', 'C 4411 4704.00']);
    expect(codes(q1)).toEqual(['PROFIT_MINIMUM_TAX']);
    await post(q1);
    expect(await work(s, s.owner, ['profit.unclassified'])).toEqual([]);

    // A fixed asset put into use in November: degressive fiscally, linear in the books.
    const { id: assetId } = await s.invoke<{ id: string }>(s.owner, 'assets.register', {
      number: 'MF-1',
      name: 'Server',
      catalogCode: '2.2.9',
      account: '214',
      depreciationAccount: '2814',
      expenseAccount: '6811',
      value: '6000.00',
      lifeMonths: 36,
      fiscalLifeMonths: 36,
      commissionedOn: '2026-11-20',
      evidenceId: (await s.evidence('pv-mf1.pdf')).id,
    });
    expect(
      (await work(s, s.owner, ['asset.fiscalMissing'])).map((item) => item.next[0]!.operation),
    ).toEqual(['assets.recordFiscal']);
    await s.invoke(s.owner, 'assets.recordFiscal', {
      assetId,
      method: 'degressive',
      value: '6000.00',
      m1: false,
      evidenceId: (await s.evidence('fisa-mf1.pdf')).id,
    });
    await s.book('assets.depreciate', { month: '2026-12' });
    await note('2026-10-10', '704', '30000.00');
    await note('2026-11-12', '6581', '500.00');
    let year = await s.propose('tax.profit', input('2026', '2026-12-31'));
    expect(codes(year)).toContain('PROFIT_CLASSIFICATION');
    const fine = await answerIssue(
      year,
      'PROFIT_CLASSIFICATION',
      { nature: 'fine', evidenceIds: [(await s.evidence('pv-amenda.pdf')).id] },
      '6581',
    );
    year = await s.invoke<ProposalView>(s.owner, 'tax.profit.revise', {
      proposalId: year.id,
      version: year.version,
      input: input('2026', '2026-12-31'),
      basis: { answers: [protocol, losses, fine] },
    });
    // Revenue 80,000; expenses 21,000 + 500 + 166.67 depreciation + 4,704 tax. For the year the
    // protocol is within 2% × (53,629.33 + 4,704 + 1,000) = 1,186.67: nothing over. Added back:
    // the fine 500 and the book depreciation 167; deducted: the fiscal depreciation 250
    // (degressive, 6,000 × 1.5 / 3 years, a twelfth for December).
    expect(rowsOf(year, 'P26', 'P25', 'P28', 'P11', 'P40')).toEqual([
      '0',
      '500',
      '167',
      '250',
      '58750',
    ]);
    // 58,750 × 16% = 9,400 for the year, 4,704 declared: 4,696 for the year.
    expect(rowsOf(year, 'P48', 'P50', 'P52')).toEqual(['9400', '4704', '4696']);
    expect(lines(year)).toEqual(['D 691 4696.00', 'C 4411 4696.00']);
    await post(year);

    const register = await s.invoke<{ items: { explanation: string; entries: unknown[] }[] }>(
      s.owner,
      'profit.register',
      { year: 2026 },
    );
    expect(register.items.some((item) => item.explanation.includes('cont 6581'))).toBe(true);
    expect(
      register.items.find((item) => item.explanation.includes('cont 6581'))!.entries,
    ).toHaveLength(1);
    const vintages = await s.list<{ year: number; after: unknown[] }>(s.owner, 'profit.losses', {
      year: 2026,
    });
    expect(vintages).toEqual([expect.objectContaining({ year: 2026, after: [] })]);

    // The returns: D100 for March with the profit tax (103), D101 for the year.
    if (available) {
      const d100 = await prepare('D100', '2026-03', {});
      expect([d100.state, JSON.parse(d100.steps[0]!.detail!).obligations]).toEqual([
        'validated_official',
        ['profit'],
      ]);
      const d101 = await prepare('D101', '2026', { caen: '6201' });
      expect(d101.state).toBe('validated_official');
      expect(JSON.parse(d101.steps[0]!.detail!)).toMatchObject({
        tax: '9400',
        declared: '4704',
        payable: '4696',
      });
    }
    const calendar = await s.invoke<{
      items: { kind: string; period: string; due: string | null }[];
    }>(s.owner, 'obligations.calendar', { from: '2026-03', to: '2026-12' });
    expect(calendar.items.filter((item) => item.kind === 'D101' || item.kind === 'D100')).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'D100', period: '2026-03', due: '2026-04-27' }),
        expect.objectContaining({ kind: 'D101', period: '2026', due: '2027-06-25' }),
      ]),
    );
  }, 180_000);
});

describe('a later round of a period', () => {
  test('books only the difference, and D100, D101 and 4411 hold the same tax', async () => {
    const { s, anaf, note, post, answerIssue, prepare } = await company(
      {
        'entity.form': [['srl', '2020-01-01']],
        'vat.status': [['non_vat', '2020-01-01']],
        income_tax: [['profit', '2026-01-01']],
        'profit.system': [['quarterly', '2026-01-01']],
      },
      formatsThrough2026,
    );
    let losses: string | null = null;
    const compute = async (period: string, date: string, round: number) => {
      const input = { period, date, authorityId: anaf.id, round };
      const proposal = await s.propose('tax.profit', input);
      losses ??= await answerIssue(proposal, 'PROFIT_LOSSES', {
        vintages: [],
        evidenceIds: [(await s.evidence('d101-2025.pdf')).id],
      });
      return s.invoke<ProposalView>(s.owner, 'tax.profit.revise', {
        proposalId: proposal.id,
        version: proposal.version,
        input,
        basis: { answers: [losses] },
      });
    };
    const balance = async (account: string) =>
      (await s.trialBalance()).rows.find((row) => row.account === account)?.closing;
    /** What the period's D100 declares for the profit tax, from the file prepared. */
    const declared = async () => {
      const { evidenceId } = await s.invoke<{ evidenceId: string }>(
        s.owner,
        'declarations.prepare',
        { kind: 'D100', period: '2026-03', options: { declarant } },
      );
      const { base64 } = await s.invoke<{ base64: string }>(s.owner, 'evidence.get', {
        id: evidenceId,
      });
      return /suma_dat="(\d+)"/.exec(Buffer.from(base64, 'base64').toString())?.[1];
    };

    await note('2026-02-10', '704', '100000.00');
    expect(lines(await post(await compute('2026-Q1', '2026-03-31', 1)))).toEqual([
      'D 691 16000.00',
      'C 4411 16000.00',
    ]);
    // A late sale of 10,000, then an expense of 30,000: 17,600, then 12,800 in all.
    await note('2026-03-20', '704', '10000.00');
    expect(lines(await post(await compute('2026-Q1', '2026-03-31', 2)))).toEqual([
      'D 691 1600.00',
      'C 4411 1600.00',
    ]);
    expect(await declared()).toBe('17600');
    await note('2026-03-25', '628', '30000.00');
    // The latest round's item first, then the first's.
    expect(lines(await post(await compute('2026-Q1', '2026-03-31', 3)))).toEqual([
      'D 4411 1600.00',
      'D 4411 3200.00',
      'C 691 4800.00',
    ]);
    expect(await balance('4411')).toEqual({ debit: '0.00', credit: '12800.00' });
    expect(await declared()).toBe('12800');

    // The year: 80,000 + 50,000 = 130,000; 20,800, then 24,000 with 20,000 more.
    await note('2026-10-10', '704', '50000.00');
    expect(lines(await post(await compute('2026', '2026-12-31', 1)))).toEqual([
      'D 691 8000.00',
      'C 4411 8000.00',
    ]);
    await note('2026-11-10', '704', '20000.00');
    const year = await post(await compute('2026', '2026-12-31', 2));
    expect(lines(year)).toEqual(['D 691 3200.00', 'C 4411 3200.00']);
    expect(rowsOf(year, 'P48', 'P50', 'P52')).toEqual(['24000', '12800', '11200']);
    expect(await balance('4411')).toEqual({ debit: '0.00', credit: '24000.00' });
    if (available) {
      const d101 = await prepare('D101', '2026', { caen: '6201' });
      expect(d101.state).toBe('validated_official');
      expect(JSON.parse(d101.steps[0]!.detail!)).toMatchObject({
        tax: '24000',
        declared: '12800',
        payable: '11200',
      });
    }
  }, 180_000);
});

describe('a quarter taxed by hand before xFactura computes', () => {
  test('is asked about, computed without a new booking, and not doubled by the next quarter', async () => {
    const { s, anaf, note, post, answerIssue } = await company(
      {
        'entity.form': [['srl', '2020-01-01']],
        'vat.status': [['non_vat', '2020-01-01']],
        income_tax: [['profit', '2026-01-01']],
        'profit.system': [['quarterly', '2026-01-01']],
      },
      formatsThrough2026,
    );
    const answers: string[] = [];
    const compute = async (period: string, date: string, round = 1) => {
      const input = { period, date, authorityId: anaf.id, round };
      const proposal = await s.propose('tax.profit', input);
      if (!answers.length)
        answers.push(
          await answerIssue(proposal, 'PROFIT_LOSSES', {
            vintages: [],
            evidenceIds: [(await s.evidence('d101-2025.pdf')).id],
          }),
        );
      return s.invoke<ProposalView>(s.owner, 'tax.profit.revise', {
        proposalId: proposal.id,
        version: proposal.version,
        input,
        basis: { answers },
      });
    };
    await note('2026-02-10', '704', '100000.00');
    await s.book(
      'ledger.general',
      journal(
        (await s.evidence('impozit-t1.pdf')).id,
        [
          { account: '691', side: 'D', amount: '16000.00' },
          { account: '4411', side: 'C', amount: '16000.00', newItem: 't1' },
        ],
        { date: '2026-03-31', newItems: [{ ref: 't1', partyId: anaf.id }] },
      ),
    );
    await note('2026-05-10', '704', '50000.00');
    // 24,000 in all, 16,000 of it booked by hand for the first quarter.
    const asked = await compute('2026-Q2', '2026-06-30');
    expect(asked.effect).toBeNull();
    expect(codes(asked)).toContain('TAX_CORRECTION');
    answers.push(
      await answerIssue(asked, 'TAX_CORRECTION', {
        period: '2026-Q1',
        evidenceId: (await s.evidence('nota-t1.pdf')).id,
      }),
    );
    const named = await compute('2026-Q2', '2026-06-30', 2);
    expect(named.effect).toBeNull();
    expect(codes(named)).toContain('PROFIT_QUARTER_BOOKED');
    expect(lines(await post(await compute('2026-Q1', '2026-04-20')))).toEqual([]);
    expect(lines(await post(await compute('2026-Q2', '2026-06-30', 3)))).toEqual([
      'D 691 8000.00',
      'C 4411 8000.00',
    ]);
    expect((await s.trialBalance()).rows.find((row) => row.account === '4411')?.closing).toEqual({
      debit: '0.00',
      credit: '24000.00',
    });
  }, 180_000);
});

type Line = [side: 'D' | 'C', account: string, amount: string];

/** A company under one of the two taxes, its notes, its computations and its D100. */
async function taxed(tax: 'micro' | 'profit') {
  const c = await company(
    {
      'entity.form': [['srl', '2020-01-01']],
      'vat.status': [['non_vat', '2020-01-01']],
      employer: [['yes', '2026-01-01']],
      income_tax: [[tax, '2026-01-01']],
      ...(tax === 'profit' ? { 'profit.system': [['quarterly', '2026-01-01']] } : {}),
    } as Record<string, [string, string][]>,
    formatsThrough2026,
  );
  const { s, anaf, answerIssue } = c;
  const book = async (date: string, booked: Line[], extra: Record<string, unknown> = {}) =>
    s.book(
      'ledger.general',
      journal(
        (await s.evidence('nota.pdf')).id,
        booked.map(([side, account, amount]) => ({ side, account, amount })),
        { date, ...extra },
      ),
    );
  const answers = new Map<string, string>();
  /** A computation, with the losses and the accounts it asks about answered once. */
  const compute = async (period: string, date: string, extra: Record<string, unknown> = {}) => {
    if (tax === 'micro')
      return s.propose('tax.micro', { quarter: period, date, authorityId: anaf.id, ...extra });
    const input = { period, date, authorityId: anaf.id, ...extra };
    const proposal = await s.propose('tax.profit', input);
    const evidenceIds = [(await s.evidence('analiza.pdf')).id];
    for (const [code, about, value] of [
      ['PROFIT_LOSSES', 'losses', { vintages: [], evidenceIds }],
      ['PROFIT_CLASSIFICATION', '6581', { nature: 'fine', evidenceIds }],
      ['PROFIT_CLASSIFICATION', '623', { nature: 'protocol', evidenceIds }],
      ['PROFIT_CLASSIFICATION', '668', { nature: 'deductible', evidenceIds }],
      ['PROFIT_CLASSIFICATION', '768', { nature: 'taxable', evidenceIds }],
    ] as const)
      if (
        !answers.has(about) &&
        proposal.issues.some(
          (issue) =>
            issue.code === code &&
            (issue.details as { question?: { subject: { id: string } } }).question?.subject.id ===
              about,
        )
      )
        answers.set(about, await answerIssue(proposal, code, value, about));
    return s.invoke<ProposalView>(s.owner, 'tax.profit.revise', {
      proposalId: proposal.id,
      version: proposal.version,
      input,
      basis: { answers: [...answers.values()] },
    });
  };
  const declared = async (kind: 'D100' | 'D101', period: string) => {
    const { evidenceId } = (await c.prepare(
      kind,
      period,
      kind === 'D101'
        ? { caen: '6201' }
        : period.endsWith('-12')
          ? { fourthQuarterDue: 'june' }
          : {},
    )) as unknown as { evidenceId: string };
    const { base64 } = await s.invoke<{ base64: string }>(s.owner, 'evidence.get', {
      id: evidenceId,
    });
    return Buffer.from(base64, 'base64').toString();
  };
  const reverse = async (entry: ProposalView, date: string, method: 'black' | 'red') =>
    s.book('ledger.reverse', {
      entryId: entry.entry!.id,
      date,
      reason: 'Notă reluată',
      evidenceId: (await s.evidence('nota.pdf')).id,
      method,
    });
  return { ...c, book, compute, declared, reverse };
}

describe('classes 6 and 7 closed to 121 by hand during the year', () => {
  const lastDay = (month: number) => new Date(Date.UTC(2026, month, 0)).toISOString().slice(0, 10);

  /** A year of the same books, closed at the end of every month or never: each computation's
   * lines, base and rows, and each return's file. */
  async function year(tax: 'micro' | 'profit', closing: boolean) {
    const c = await taxed(tax);
    const results: unknown[] = [];
    const moved = new Map<string, bigint>();
    const bank = async (month: number, account: string, lei: number) => {
      const revenue = account.startsWith('7') !== (account === '709' || account === '609');
      const amount = `${lei}.00`;
      await c.book(`2026-${String(month).padStart(2, '0')}-10`, [
        [revenue ? 'C' : 'D', account, amount],
        [revenue ? 'D' : 'C', '5121', amount],
      ]);
      moved.set(account, (moved.get(account) ?? 0n) + BigInt(revenue ? lei : -lei));
    };
    /** Revenue to 121 in one note, 121 to the expenses in another. */
    const close = async (month: number) => {
      for (const revenue of [true, false]) {
        const own = [...moved].filter(
          ([account, net]) => net !== 0n && account.startsWith('7') === revenue,
        );
        if (!own.length) continue;
        const net = own.reduce((sum, [, lei]) => sum + lei, 0n);
        const line = (account: string, lei: bigint): Line => [
          lei > 0n ? 'D' : 'C',
          account,
          `${lei > 0n ? lei : -lei}.00`,
        ];
        await c.book(lastDay(month), [
          ...own.map(([account, lei]) => line(account, lei)),
          line('121', -net),
        ]);
      }
      moved.clear();
    };
    const evidenceId = (await c.s.evidence('diferente.pdf')).id;
    for (let month = 1; month <= 12; month++) {
      await bank(month, '704', 9000 + month * 100);
      await bank(month, '628', 4000);
      if (month === 2) {
        await bank(month, '7651', 900);
        await bank(month, '6651', 200);
        await bank(month, '6581', 500);
      }
      if (month === 3) await bank(month, '623', 700);
      if (month === 4) await bank(month, '709', 300);
      if (month === 5) {
        await bank(month, '768', 600);
        await bank(month, '668', 100);
        await bank(month, '641', 3000);
      }
      if (month === 7) await bank(month, '609', 250);
      const last = month === 12;
      if (closing && !last) await close(month);
      if (month % 3) continue;
      const period = tax === 'profit' && last ? '2026' : `2026-Q${month / 3}`;
      const proposal = await c.compute(
        period,
        lastDay(month),
        tax === 'profit'
          ? {}
          : {
              ...(month === 6
                ? {
                    determinations: [
                      { account: '768', letter: 'i', excluded: '600.00', evidenceId },
                    ],
                  }
                : {}),
              ...(last
                ? { indexedDifferences: { revenue: '600.00', expenses: '100.00', evidenceId } }
                : {}),
            },
      );
      expect(proposal.issues.filter((issue) => issue.severity === 'block')).toEqual([]);
      const details = proposal.effect!.explanation.details as {
        base?: string;
        turnover?: string;
        position?: { rows: Record<string, string> };
      };
      results.push({
        period,
        codes: codes(proposal),
        lines: lines(proposal),
        base: details.base,
        turnover: details.turnover,
        rows: details.position?.rows,
      });
      await c.post(proposal);
      // The tax's expense is closed with the next month's.
      for (const line of proposal.effect!.lines)
        if (line.account.startsWith('69'))
          moved.set(
            line.account,
            BigInt(line.side === 'D' ? -1 : 1) * BigInt(parseInt(line.amount)),
          );
      results.push(
        tax === 'profit' && last
          ? await c.declared('D101', '2026')
          : await c.declared('D100', lastDay(month).slice(0, 7)),
      );
    }
    if (closing) {
      await close(12);
      const refused = await c.compute(tax === 'profit' ? '2026' : '2026-Q4', '2026-12-31', {
        round: 2,
      });
      expect(codes(refused)).toContain('YEAR_CLOSED');
      const { rows } = await c.s.trialBalance();
      for (const row of rows.filter(({ account }) => /^[67]/.test(account)))
        expect(row.closing).toEqual({ debit: '0.00', credit: '0.00' });
    }
    return results as { lines?: string[] }[];
  }

  test('twelve closings change nothing in a micro-enterprise’s tax, limit or D100', async () => {
    const open = await year('micro', false);
    expect(await year('micro', true)).toEqual(open);
    // 27,600; 28,500 less the 300 of 709; 29,400 and the 250 of 609; 30,300 and the year's 1,200 of
    // exchange differences (900 − 200 + 600 − 100).
    expect(open.flatMap((item) => item.lines ?? []).filter((line) => line.startsWith('C'))).toEqual(
      ['C 4418 276.00', 'C 4418 282.00', 'C 4418 297.00', 'C 4418 315.00'],
    );
  }, 240_000);

  test('nor in a profit company’s tax, its bridge, D100 or D101', async () => {
    const open = await year('profit', false);
    expect(await year('profit', true)).toEqual(open);
    expect(open.flatMap((item) => item.lines ?? []).length).toBe(8);
  }, 240_000);

  test('an account closed by hand is still asked about, with the entries that booked it', async () => {
    const c = await taxed('profit');
    await c.book('2026-01-10', [
      ['D', '623', '700.00'],
      ['C', '5121', '700.00'],
    ]);
    await c.book('2026-01-31', [
      ['D', '121', '700.00'],
      ['C', '623', '700.00'],
    ]);
    expect(
      (await work(c.s, c.s.owner, ['profit.unclassified'])).map((item) => item.subject.id),
    ).toEqual(['623/2026']);
    // The whole 700 lei is over the limit, a loss having no protocol to deduct; the register names
    // the note that booked it, not the one that closed it.
    await c.post(await c.compute('2026-Q1', '2026-03-31'));
    const { items } = await c.s.invoke<{
      items: { explanation: string; entries: { date: string }[] }[];
    }>(c.s.owner, 'profit.register', { year: 2026 });
    const booked = items.filter((item) => item.explanation.includes('cont 623'));
    expect(booked.map((item) => item.entries.map((entry) => entry.date))).toEqual([['2026-01-10']]);
  });

  test('a note that closes accounts beside other lines loses no revenue', async () => {
    const c = await taxed('micro');
    let round = 0;
    const tax = async (quarter: string, date: string) =>
      lines(await c.compute(quarter, date, { round: ++round })).filter((line) =>
        line.startsWith('C'),
      );
    // A sale and its month's closing in one note; the profit set aside in the closing's own note.
    await c.book('2026-01-31', [
      ['D', '5121', '10000.00'],
      ['C', '704', '10000.00'],
      ['D', '704', '10000.00'],
      ['C', '121', '10000.00'],
    ]);
    await c.book('2026-02-10', [
      ['D', '5121', '20000.00'],
      ['C', '704', '20000.00'],
    ]);
    await c.book('2026-02-28', [
      ['D', '704', '20000.00'],
      ['C', '121', '20000.00'],
      ['D', '129', '1000.00'],
      ['C', '1061', '1000.00'],
    ]);
    expect(await tax('2026-Q1', '2026-03-31')).toEqual(['C 4418 300.00']);
    // That second note taken back by hand, line by line.
    await c.book('2026-03-05', [
      ['D', '121', '20000.00'],
      ['C', '704', '20000.00'],
      ['D', '1061', '1000.00'],
      ['C', '129', '1000.00'],
    ]);
    expect(await tax('2026-Q1', '2026-03-31')).toEqual(['C 4418 300.00']);
    // A loss covered from last year's profit in the note that closes; then a closing with a
    // discount granted, beside a sale of the day.
    await c.book('2026-04-10', [
      ['D', '5121', '5000.00'],
      ['C', '704', '5000.00'],
    ]);
    await c.book('2026-04-15', [
      ['D', '628', '8000.00'],
      ['C', '5121', '8000.00'],
    ]);
    await c.book('2026-04-30', [
      ['D', '704', '5000.00'],
      ['D', '121', '3000.00'],
      ['C', '628', '8000.00'],
      ['D', '1171', '3000.00'],
      ['C', '121', '3000.00'],
    ]);
    await c.book('2026-05-10', [
      ['D', '5121', '10000.00'],
      ['C', '704', '10000.00'],
    ]);
    await c.book('2026-05-12', [
      ['D', '709', '1000.00'],
      ['C', '5121', '1000.00'],
    ]);
    await c.book('2026-05-31', [
      ['D', '5121', '2000.00'],
      ['C', '704', '2000.00'],
      ['D', '704', '12000.00'],
      ['C', '709', '1000.00'],
      ['C', '121', '11000.00'],
    ]);
    expect(await tax('2026-Q2', '2026-06-30')).toEqual(['C 4418 160.00']);
    // The sale and closing in one note, reversed either way, leave the other sale alone; a
    // closing taken back by hand counts for nothing.
    await c.book('2026-07-10', [
      ['D', '5121', '30000.00'],
      ['C', '704', '30000.00'],
    ]);
    for (const method of ['black', 'red'] as const)
      await c.reverse(
        await c.book('2026-07-31', [
          ['D', '5121', '4000.00'],
          ['C', '704', '4000.00'],
          ['D', '704', '4000.00'],
          ['C', '121', '4000.00'],
        ]),
        '2026-08-05',
        method,
      );
    expect(await tax('2026-Q3', '2026-09-30')).toEqual(['C 4418 300.00']);
    await c.book('2026-08-31', [
      ['D', '704', '30000.00'],
      ['C', '121', '30000.00'],
    ]);
    await c.book('2026-09-10', [
      ['D', '121', '30000.00'],
      ['C', '704', '30000.00'],
    ]);
    expect(await tax('2026-Q3', '2026-09-30')).toEqual(['C 4418 300.00']);
  }, 240_000);

  test('an opening that carries class 7 with 121 is no closing', async () => {
    for (const [tax, period, amount] of [
      ['micro', '2026-Q1', 'C 4418 700.00'],
      // (60,000 − 25,000 + 10,000) × 16%.
      ['profit', '2026-Q1', 'C 4411 7200.00'],
    ] as const) {
      const c = await taxed(tax);
      await c.book(
        '2026-01-01',
        [
          ['D', '628', '25000.00'],
          ['D', '121', '45000.00'],
          ['C', '704', '60000.00'],
          ['C', '1012', '10000.00'],
        ],
        { purpose: 'opening' },
      );
      await c.note('2026-02-10', '704', '10000.00');
      await c.book('2026-02-28', [
        ['D', '704', '70000.00'],
        ['C', '121', '70000.00'],
      ]);
      expect(lines(await c.compute(period, '2026-03-31'))).toContain(amount);
    }
  }, 120_000);

  test('a quarter, a year with December open and a year of expenses alone keep their amounts', async () => {
    const c = await taxed('profit');
    for (const [month, end] of [
      ['01', '31'],
      ['02', '28'],
      ['03', '31'],
      ['12', null],
    ] as const) {
      await c.note(`2026-${month}-10`, '704', '100000.00');
      await c.note(`2026-${month}-11`, '628', '40000.00');
      if (!end) continue;
      await c.book(`2026-${month}-${end}`, [
        ['D', '704', '100000.00'],
        ['C', '628', '40000.00'],
        ['C', '121', '60000.00'],
      ]);
    }
    expect(lines(await c.compute('2026-Q1', '2026-03-31'))).toEqual([
      'D 691 28800.00',
      'C 4411 28800.00',
    ]);
    expect(lines(await c.compute('2026', '2026-12-31'))).toEqual([
      'D 691 38400.00',
      'C 4411 38400.00',
    ]);

    const loss = await taxed('profit');
    const close = (date: string) =>
      loss.book(date, [
        ['D', '121', '5000.00'],
        ['C', '628', '5000.00'],
      ]);
    await loss.note('2026-05-10', '628', '5000.00');
    await close('2026-05-31');
    await loss.note('2026-12-10', '628', '5000.00');
    // The loss of the whole year, to recover later; once December is closed too, a refusal.
    expect(rowsOf(await loss.compute('2026', '2026-12-31'), 'P40a')).toEqual(['10000']);
    await close('2026-12-31');
    const closed = await loss.compute('2026', '2026-12-31', { round: 2 });
    expect(codes(closed)).toEqual(['YEAR_CLOSED']);
    expect(closed.effect).toBeNull();
  }, 180_000);

  test('last year’s result leaving 121 beside a discount asks an ordinary micro-enterprise nothing', async () => {
    for (const [side, other] of [
      ['C', 'D'],
      ['D', 'C'],
    ] as const) {
      const c = await taxed('micro');
      await c.book(
        '2026-01-01',
        [
          ['D', '5121', side === 'D' ? '100000.00' : '60000.00'],
          [other, '121', '20000.00'],
          ['C', '1012', '80000.00'],
        ],
        { purpose: 'opening' },
      );
      await c.book('2026-01-20', [
        [side, '121', '20000.00'],
        [other, '1171', '20000.00'],
      ]);
      await c.note('2026-01-10', '704', '50000.00');
      await c.book('2026-01-20', [
        ['D', '709', '1000.00'],
        ['C', '5121', '1000.00'],
      ]);
      await c.note('2026-05-10', '704', '10000.00');
      for (const [quarter, date, amount] of [
        ['2026-Q1', '2026-03-31', '490.00'],
        ['2026-Q2', '2026-06-30', '100.00'],
      ] as const) {
        const proposal = await c.compute(quarter, date);
        expect(codes(proposal)).toEqual(['MICRO_EMPLOYEE']);
        expect(lines(proposal)).toEqual([`D 698 ${amount}`, `C 4418 ${amount}`]);
      }
    }
  }, 120_000);
});

describe('the periods of a year in order', () => {
  test('a quarter before a posted one is refused until that one is reversed', async () => {
    const c = await taxed('profit');
    const owed = async () => {
      const { rows } = await c.s.trialBalance();
      return ['4411', '691'].map((code) => {
        const row = rows.find(({ account }) => account === code);
        return row && [row.closing.debit, row.closing.credit];
      });
    };
    await c.note('2026-02-10', '704', '10000.00');
    await c.note('2026-05-10', '704', '10000.00');
    // Computed while nothing later stood, and approved: the second quarter makes it stale.
    const early = await c.compute('2026-Q1', '2026-03-31');
    const approved = await c.s.approve(early, c.s.reviewer, c.acks(early));
    // The second quarter alone holds both: 20,000 × 16% = 3,200.
    const second = await c.post(await c.compute('2026-Q2', '2026-06-30'));
    expect((await c.s.refused(c.s.post(approved)))?.code).toBe('STALE');
    const refused = await c.compute('2026-Q1', '2026-03-31', { round: 2 });
    expect(refused.effect).toBeNull();
    const issue = refused.issues.find(({ code }) => code === 'PROFIT_ORDER')!;
    expect(issue.message).toContain(`2026-Q2 (nota nr. ${second.entry!.number} din 2026-06-30)`);
    expect(await owed()).toEqual([
      ['0.00', '3200.00'],
      ['3200.00', '0.00'],
    ]);
    // Reversed, it no longer counts: the quarters in order hold the same 3,200.
    await c.reverse(second, '2026-06-30', 'black');
    const first = await c.post(await c.compute('2026-Q1', '2026-03-31', { round: 2 }));
    expect(lines(first)).toEqual(['D 691 1600.00', 'C 4411 1600.00']);
    const again = await c.post(await c.compute('2026-Q2', '2026-06-30', { round: 2 }));
    expect(lines(again)).toEqual(['D 691 1600.00', 'C 4411 1600.00']);
    expect(await owed()).toEqual([
      ['0.00', '3200.00'],
      ['3200.00', '0.00'],
    ]);

    // After the year, a quarter waits for the year's reversal, a memorandum included.
    const year = await c.post(await c.compute('2026', '2026-12-31'));
    expect(lines(year)).toEqual([]);
    // Its third quarter without any tax changes nothing the year took off; one with tax does.
    expect(codes(await c.compute('2026-Q3', '2026-09-30'))).not.toContain('PROFIT_ORDER');
    await c.note('2026-08-10', '704', '5000.00');
    const third = await c.compute('2026-Q3', '2026-09-30');
    expect(third.issues.find(({ code }) => code === 'PROFIT_ORDER')?.message).toContain(
      `2026 (nota nr. ${year.entry!.number} din 2026-12-31)`,
    );
    const reversed = await c.reverse(year, '2026-12-31', 'black');
    expect([reversed.effect!.journalClass, lines(reversed)]).toEqual(['memo', []]);
    expect(codes(await c.compute('2026-Q3', '2026-09-30', { round: 2 }))).not.toContain(
      'PROFIT_ORDER',
    );
  }, 180_000);

  test('a first quarter without tax, computed after the second, is booked and declared', async () => {
    const c = await taxed('profit');
    await c.note('2026-05-10', '704', '50000.00');
    await c.post(await c.compute('2026-Q2', '2026-06-30'));
    const first = await c.compute('2026-Q1', '2026-03-31');
    expect(codes(first)).not.toContain('PROFIT_ORDER');
    expect(lines(await c.post(first))).toEqual([]);
    expect(await c.declared('D100', '2026-03')).toContain('suma_dat="0"');
    // With a sale of the first quarter found since, it has a tax the second one took off.
    await c.note('2026-02-10', '704', '1000.00');
    expect(codes(await c.compute('2026-Q1', '2026-03-31', { round: 2 }))).toContain('PROFIT_ORDER');
  }, 120_000);

  test('the micro tax’s quarters stand alone: any order books the same', async () => {
    for (const order of [
      [1, 2],
      [2, 1],
    ]) {
      const c = await taxed('micro');
      await c.note('2026-02-10', '704', '10000.00');
      await c.note('2026-05-10', '704', '20000.00');
      const post = async (quarter: number, round: number) =>
        c.post(
          await c.compute(`2026-Q${quarter}`, quarter === 1 ? '2026-03-31' : '2026-06-30', {
            round,
          }),
        );
      const booked = [await post(order[0]!, 1), await post(order[1]!, 1)];
      expect(booked.map((item) => lines(item)[1])).toEqual(
        order.map((quarter) => `C 4418 ${quarter}00.00`),
      );
      await c.reverse(booked[0]!, '2026-06-30', 'black');
      expect(lines(await post(order[0]!, 2))[1]).toBe(`C 4418 ${order[0]}00.00`);
      const { rows } = await c.s.trialBalance();
      expect(rows.find(({ account }) => account === '4418')?.closing.credit).toBe('300.00');
    }
  }, 180_000);
});

describe('micro ↔ profit (P2)', () => {
  test('leaving micro in Q3: micro D100 for Q1–Q2, profit tax from 1 July, a partial D101 and its D700', async () => {
    // The D101 of FY2026, in the layout of 2025: the engine refuses it until someone verifies one.
    const { s, anaf, note, post, answerIssue, prepare } = await company(
      {
        'entity.form': [['srl', '2020-01-01']],
        'vat.status': [['non_vat', '2020-01-01']],
        employer: [['yes', '2020-01-01']],
        income_tax: [
          ['micro', '2026-01-01'],
          ['profit', '2026-07-01'],
        ],
      },
      formatsThrough2026,
    );
    await note('2026-02-10', '704', '120000.00');
    await note('2026-05-10', '704', '200000.00');
    await note('2026-08-10', '704', '300000.00');
    await note('2026-08-20', '628', '100000.00');
    const micro = async (quarter: string, date: string) => {
      const proposal = await s.propose('tax.micro', { quarter, date, authorityId: anaf.id });
      return post(proposal);
    };
    expect(lines(await micro('2026-Q1', '2026-03-31'))).toEqual([
      'D 698 1200.00',
      'C 4418 1200.00',
    ]);
    expect(lines(await micro('2026-Q2', '2026-06-30'))).toEqual([
      'D 698 2000.00',
      'C 4418 2000.00',
    ]);
    // Q3 is no longer micro: its revenue crossed 100,000 € (508,000 lei at 5.0800).
    const refused = await s.propose('tax.micro', {
      quarter: '2026-Q3',
      date: '2026-09-30',
      authorityId: anaf.id,
    });
    expect(codes(refused)).toContain('NOT_MICRO');

    let q3 = await s.propose('tax.profit', {
      period: '2026-Q3',
      date: '2026-09-30',
      authorityId: anaf.id,
    });
    const losses = await answerIssue(q3, 'PROFIT_LOSSES', {
      vintages: [],
      evidenceIds: [(await s.evidence('d101-2025.pdf')).id],
    });
    q3 = await s.invoke<ProposalView>(s.owner, 'tax.profit.revise', {
      proposalId: q3.id,
      version: q3.version,
      input: { period: '2026-Q3', date: '2026-09-30', authorityId: anaf.id },
      basis: { answers: [losses] },
    });
    // From 1 July only (art. 52 alin. (6)): 300,000 − 100,000 = 200,000; 32,000.
    expect(rowsOf(q3, 'P1', 'P2', 'P40', 'P41')).toEqual(['300000', '100000', '200000', '32000']);
    await post(q3);
    await note('2026-11-10', '704', '50000.00');
    const proposed = await s.propose('tax.profit', {
      period: '2026',
      date: '2026-12-31',
      authorityId: anaf.id,
    });
    // The losses stated for the books' start, cited again.
    const year = await s.invoke<ProposalView>(s.owner, 'tax.profit.revise', {
      proposalId: proposed.id,
      version: proposed.version,
      input: { period: '2026', date: '2026-12-31', authorityId: anaf.id },
      basis: { answers: [losses] },
    });
    expect(year.issues.filter((issue) => issue.severity === 'block')).toEqual([]);
    // The year from 1 July: 350,000 − 100,000 − 32,000 tax + 32,000 added back = 250,000; 40,000.
    expect(rowsOf(year, 'P40', 'P48', 'P50', 'P52')).toEqual(['250000', '40000', '32000', '8000']);
    expect(position(year)).toMatchObject({ start: '2026-07-01', microExitQuarter: 3 });
    await post(year);

    // The calendar: micro D100 for March and June, profit D100 for September, D101 from July,
    // and the D700 that declares the exit within 15 days of 10 August, the day the
    // revenue crossed the limit (art. 55 alin. (1), procedure code art. 88 alin. (1)).
    const calendar = await s.invoke<{
      items: {
        kind: string;
        period: string;
        deadline: string;
        due: string | null;
        status: string;
      }[];
    }>(s.owner, 'obligations.calendar', { from: '2026-01', to: '2026-12' });
    const returns = calendar.items
      .filter((item) => ['D100', 'D101', 'D700.micro_exit'].includes(item.kind))
      .map((item) => `${item.kind} ${item.period} ${item.deadline} ${item.due}`);
    expect(returns).toEqual(
      expect.arrayContaining([
        'D100 2026-03 D100.micro 2026-04-27',
        'D100 2026-06 D100.micro 2026-07-27',
        'D100 2026-09 D100.profit 2026-10-26',
        'D101 2026 D101 2027-06-25',
        'D700.micro_exit 2026 D700.micro_exit 2026-08-25',
      ]),
    );
    const closure = await s.invoke<{ unsupported: { trigger: string }[] }>(
      s.owner,
      'closure.evaluate',
      {
        from: '2026-01',
        to: '2026-12',
      },
    );
    expect(closure.unsupported.map((item) => item.trigger)).not.toContain(
      'MICRO_PROFIT_TRANSITION',
    );
    // The D700 is filed through ANAF's portal: a person records it, and the calendar shows it.
    const asked = await s.invoke<Question>(s.owner, 'questions.ask', {
      kind: 'obligation.filed',
      subject: { kind: 'obligation', id: 'D700.micro_exit/2026' },
      params: { kind: 'D700.micro_exit', period: '2026' },
    });
    await s.invoke(s.owner, 'questions.answer', {
      questionId: asked.id,
      value: {
        registrationNumber: 'INTERNT-12345',
        submittedOn: '2026-10-15',
        evidenceId: (await s.evidence('recipisa-d700.pdf')).id,
      },
    });
    const after = await s.invoke<{ items: { kind: string; status: string }[] }>(
      s.owner,
      'obligations.calendar',
      {
        from: '2026-01',
        to: '2026-12',
      },
    );
    expect(after.items.find((item) => item.kind === 'D700.micro_exit')?.status).toBe('filed');

    if (available) {
      expect((await prepare('D100', '2026-06', {})).state).toBe('validated_official');
      const september = await prepare('D100', '2026-09', {});
      expect([september.state, JSON.parse(september.steps[0]!.detail!).obligations]).toEqual([
        'validated_official',
        ['profit'],
      ]);
      const d101 = await prepare('D101', '2026', { caen: '6201' });
      expect(d101.state).toBe('validated_official');
      expect(JSON.parse(d101.steps[0]!.detail!)).toMatchObject({
        period: { from: '2026-07-01', to: '2026-12-31' },
        microExitQuarter: 3,
      });
    }
  }, 180_000);

  test('set up on 5 August and past the limit in September: profit tax from 1 July, recorded after the micro', async () => {
    const { s, anaf, note, post, answerIssue, prepare } = await company(
      {
        'entity.form': [['srl', '2026-08-05']],
        'vat.status': [['non_vat', '2026-08-05']],
        employer: [['yes', '2026-08-05']],
        income_tax: [['micro', '2026-08-05']],
      },
      formatsThrough2026,
    );
    await note('2026-08-20', '704', '100000.00');
    await note('2026-09-10', '704', '500000.00');
    // The day art. 52 alin. (1) gives, before the company's own first day.
    const recorded = await s.invoke<{ warning?: string }>(s.owner, 'profile.record', {
      axis: 'income_tax',
      value: 'profit',
      effectiveFrom: '2026-07-01',
      evidenceId: (await s.evidence('iesire-micro.pdf')).id,
    });
    expect(recorded.warning).toBeUndefined();
    const current = await s.invoke<{
      items: { axis: string; current: { value: string; effectiveFrom: string } | null }[];
    }>(s.owner, 'profile.current', { date: '2026-12-31' });
    expect(current.items.find((item) => item.axis === 'income_tax')?.current).toMatchObject({
      value: 'profit',
      effectiveFrom: '2026-07-01',
    });
    const refused = await s.propose('tax.micro', {
      quarter: '2026-Q3',
      date: '2026-09-30',
      authorityId: anaf.id,
    });
    expect(codes(refused)).toContain('NOT_MICRO');

    let losses: string | undefined;
    const profit = async (period: string, date: string) => {
      const input = { period, date, authorityId: anaf.id };
      const proposed = await s.propose('tax.profit', input);
      losses ??= await answerIssue(proposed, 'PROFIT_LOSSES', {
        vintages: [],
        evidenceIds: [(await s.evidence('fara-pierderi.pdf')).id],
      });
      return post(
        await s.invoke<ProposalView>(s.owner, 'tax.profit.revise', {
          proposalId: proposed.id,
          version: proposed.version,
          input,
          basis: { answers: [losses] },
        }),
      );
    };
    await s.invoke(s.owner, 'profile.record', {
      axis: 'profit.system',
      value: 'quarterly',
      effectiveFrom: '2026-07-01',
      evidenceId: (await s.evidence('sistem-trimestrial.pdf')).id,
    });
    expect(position(await profit('2026-Q3', '2026-09-30'))).toMatchObject({
      start: '2026-07-01',
      microExitQuarter: 3,
    });
    await profit('2026', '2026-12-31');

    const calendar = await s.invoke<{
      items: { kind: string; period: string; deadline: string; due: string | null }[];
    }>(s.owner, 'obligations.calendar', { from: '2026-09', to: '2026-12' });
    // The D700's 15 days run from the day the limit was crossed, not from the fact's date.
    expect(
      calendar.items
        .filter((item) => /^D(100|101|700)/.test(item.kind))
        .map((item) => `${item.kind} ${item.period} ${item.deadline} ${item.due}`),
    ).toEqual([
      'D700.micro_exit 2026 D700.micro_exit 2026-09-25',
      'D100 2026-09 D100.profit 2026-10-26',
      'D101 2026 D101 2027-06-25',
    ]);
    if (available) {
      const d101 = await prepare('D101', '2026', { caen: '6201' });
      expect(d101.state).toBe('validated_official');
      expect(JSON.parse(d101.steps[0]!.detail!)).toMatchObject({
        period: { from: '2026-07-01', to: '2026-12-31' },
        microExitQuarter: 3,
      });
    }
  }, 180_000);

  test('the exit undone by a later micro, and kept when the micro it left is corrected', async () => {
    const start = async () => {
      const { s } = await company({
        'entity.form': [['srl', '2026-08-05']],
        'vat.status': [['non_vat', '2026-08-05']],
        employer: [['no', '2026-08-05']],
        income_tax: [
          ['micro', '2026-08-05'],
          ['profit', '2026-07-01'],
        ],
      });
      const current = async () =>
        (
          await s.invoke<{
            items: {
              axis: string;
              current: { value: string; factId: string } | null;
              history: { value: string; factId: string }[];
            }[];
          }>(s.owner, 'profile.current', { date: '2026-12-31' })
        ).items.find((item) => item.axis === 'income_tax')!;
      const micro = async (effectiveFrom: string, supersedesId?: string) =>
        s.invoke<{ id: string; warning?: string }>(s.owner, 'profile.record', {
          axis: 'income_tax',
          value: 'micro',
          effectiveFrom,
          evidenceId: (await s.evidence(`micro-${effectiveFrom}.pdf`)).id,
          ...(supersedesId ? { supersedesId } : {}),
        });
      const exits = async () =>
        (
          await s.invoke<{ items: { kind: string }[] }>(s.owner, 'obligations.calendar', {
            from: '2026-08',
            to: '2026-12',
          })
        ).items.filter((item) => item.kind === 'D700.micro_exit').length;
      return { current, micro, exits };
    };
    for (const day of ['2026-07-01', '2026-08-01', '2026-08-05']) {
      const undo = await start();
      expect((await undo.micro(day)).warning).toBeUndefined();
      expect((await undo.current()).current?.value).toBe('micro');
      expect(await undo.exits()).toBe(0);
    }
    for (const day of ['2026-08-05', '2026-08-06']) {
      const kept = await start();
      const left = (await kept.current()).history.find((item) => item.value === 'micro')!;
      const first = await kept.micro(day, left.factId);
      expect(first.warning).toContain(`de la ${day} nu se aplică`);
      expect(first.warning).toContain(`înregistrați-o din nou de la ${day}`);
      // The correction corrected.
      await kept.micro('2026-08-07', first.id);
      expect((await kept.current()).current?.value).toBe('profit');
      expect(await kept.exits()).toBe(1);
    }
  }, 180_000);

  test('entering micro on 1 January: the D101 of the last profit year and the D700 by 31 March', async () => {
    const { s } = await company({
      'entity.form': [['srl', '2020-01-01']],
      'vat.status': [['non_vat', '2020-01-01']],
      employer: [['yes', '2020-01-01']],
      income_tax: [
        ['profit', '2026-01-01'],
        ['micro', '2027-01-01'],
      ],
      'profit.system': [['quarterly', '2026-01-01']],
    });
    for (const kind of ['financial', 'fiscal'])
      await s.invoke(s.owner, 'years.create', {
        kind,
        label: '2027',
        from: '2027-01-01',
        to: '2027-12-31',
      });
    const closure = await s.invoke<{
      obligations: {
        kind: string;
        period: string;
        deadline: string;
        deadlinePeriod: string | null;
      }[];
    }>(s.owner, 'closure.evaluate', { from: '2026-12', to: '2027-03' });
    expect(
      closure.obligations.filter((item) => ['D101', 'D700.micro_entry'].includes(item.kind)),
    ).toEqual([
      expect.objectContaining({ kind: 'D101', period: '2026', deadline: 'D101' }),
      expect.objectContaining({
        kind: 'D700.micro_entry',
        period: '2027',
        deadline: 'D700.micro_entry',
        deadlinePeriod: '2026',
      }),
    ]);
    const calendar = await s.invoke<{ items: { kind: string; due: string | null }[] }>(
      s.owner,
      'obligations.calendar',
      {
        from: '2026-12',
        to: '2027-03',
      },
    );
    expect(calendar.items.find((item) => item.kind === 'D700.micro_entry')?.due).toBe('2027-03-31');
  }, 120_000);

  test('FP-03: a 2026 error corrected in 2027 on 1174, the year rectified and its D101 too', async () => {
    // The D101 of FY2026, in the layout of 2025: the engine refuses it until someone verifies one.
    const { s, anaf, note, post, answerIssue, prepare } = await company(
      {
        'entity.form': [['srl', '2020-01-01']],
        'vat.status': [['non_vat', '2020-01-01']],
        income_tax: [['profit', '2026-01-01']],
        'profit.system': [['quarterly', '2026-01-01']],
      },
      formatsThrough2026,
    );
    await note('2026-04-10', '704', '100000.00');
    await note('2026-05-10', '628', '40000.00');
    let year = await s.propose('tax.profit', {
      period: '2026',
      date: '2026-12-31',
      authorityId: anaf.id,
    });
    const losses = await answerIssue(year, 'PROFIT_LOSSES', {
      vintages: [],
      evidenceIds: [(await s.evidence('d101-2025.pdf')).id],
    });
    year = await s.invoke<ProposalView>(s.owner, 'tax.profit.revise', {
      proposalId: year.id,
      version: year.version,
      input: { period: '2026', date: '2026-12-31', authorityId: anaf.id },
      basis: { answers: [losses] },
    });
    expect(rowsOf(year, 'P40', 'P48')).toEqual(['60000', '9600']);
    await post(year);
    for (const kind of ['financial', 'fiscal'])
      await s.invoke(s.owner, 'years.create', {
        kind,
        label: '2027',
        from: '2027-01-01',
        to: '2027-12-31',
      });
    const supplier = await s.party('Furnizor SRL', '14399840');
    const correction = await s.propose('correction.priorYear', {
      date: '2027-07-15',
      year: 2026,
      reference: 'COR-2026-1',
      description: 'Factura de servicii din 2026, omisă',
      evidenceId: (await s.evidence('factura-omisa.pdf')).id,
      lines: [
        { account: '1174', side: 'D', amount: '5000.00' },
        {
          account: '401',
          side: 'C',
          amount: '5000.00',
          partyId: supplier.id,
          newItem: { kind: 'payable' },
        },
      ],
      fiscalChange: '-5000',
    });
    expect(codes(correction)).toEqual(['PRIOR_YEAR_D101']);
    await post(correction);
    const [item] = await work(s, s.owner, ['profit.correction']);
    expect(item!.next[0]!.operation).toBe('tax.profit.propose');
    const rectified = await s.propose('tax.profit', {
      period: '2026',
      date: '2027-07-15',
      authorityId: anaf.id,
      rectification: true,
    });
    // 60,000 − 5,000 = 55,000; 8,800, 800 less than declared: back on 1174.
    expect(rowsOf(rectified, 'P9', 'P40', 'P48')).toEqual(['5000', '55000', '8800']);
    expect(lines(rectified)).toEqual(['D 4411 800.00', 'C 1174 800.00']);
    await post(rectified);
    expect(await work(s, s.owner, ['profit.correction'])).toEqual([]);
    if (available) {
      const d101 = await prepare('D101', '2026', { caen: '6201' });
      expect([d101.state, JSON.parse(d101.steps[0]!.detail!).rectifying]).toEqual([
        'validated_official',
        true,
      ]);
    }
  }, 180_000);
});

describe('a year closed by hand', () => {
  type Note = [date: string, ...lines: [account: string, side: 'D' | 'C', amount: string][]];
  const sale: Note = ['2026-06-10', ['5121', 'D', '10000.00'], ['704', 'C', '10000.00']];
  const cancelled = (amount: string): Note => [
    '2026-07-10',
    ['704', 'D', amount],
    ['5121', 'C', amount],
  ];
  const expense = (account: string, amount: string): Note => [
    '2026-06-20',
    [account, 'D', amount],
    ['5121', 'C', amount],
  ];
  test.each<[string, boolean, Note[]]>([
    [
      'a profit in one line',
      true,
      [
        sale,
        expense('628', '1600.00'),
        ['2026-12-31', ['704', 'D', '10000.00'], ['628', 'C', '1600.00'], ['121', 'C', '8400.00']],
      ],
    ],
    [
      'a loss in one line',
      true,
      [
        sale,
        expense('628', '15000.00'),
        ['2026-12-31', ['704', 'D', '10000.00'], ['121', 'D', '5000.00'], ['628', 'C', '15000.00']],
      ],
    ],
    [
      'two lines, a sale reversed on the debit of 704',
      true,
      [
        sale,
        cancelled('2000.00'),
        expense('628', '6000.00'),
        ['2026-12-31', ['704', 'D', '8000.00'], ['121', 'C', '8000.00']],
        ['2026-12-31', ['121', 'D', '6000.00'], ['628', 'C', '6000.00']],
      ],
    ],
    [
      'the only invoice cancelled, last year’s profit carried on 1 January',
      false,
      [
        ['2026-01-01', ['121', 'D', '500.00'], ['1171', 'C', '500.00']],
        sale,
        cancelled('10000.00'),
      ],
    ],
  ])('%s: closed %p', async (_name, closed, notes) => {
    const { s, anaf } = await company({
      'vat.status': [['non_vat', '2026-01-01']],
      income_tax: [['profit', '2026-01-01']],
      'profit.system': [['quarterly', '2026-01-01']],
    });
    for (const [date, ...rows] of notes)
      await s.book(
        'ledger.general',
        journal(
          (await s.evidence('nota.pdf')).id,
          rows.map(([account, side, amount]) => ({ account, side, amount })),
          { date },
        ),
      );
    const proposal = await s.propose('tax.profit', {
      period: '2026',
      date: '2026-12-31',
      authorityId: anaf.id,
    });
    expect(codes(proposal).includes('YEAR_CLOSED')).toBe(closed);
  });
});

describe('the quarters after last year’s result left 121', () => {
  /**
   * 2026 with these entries and a server (6,000 over 36 months, 500 a quarter), its tax booked,
   * closed and carried to 1171 on 1 January 2027; then the tax of two quarters, with revenue of
   * 3,000 and 4,000.
   */
  async function nextYear(entries: [string, string][], sold = false) {
    const books = await company(
      {
        'vat.status': [['non_vat', '2026-01-01']],
        income_tax: [['profit', '2026-01-01']],
        'profit.system': [['quarterly', '2026-01-01']],
        'policy.assets.disposal_month': [['excluded', '2026-01-01']],
      },
      undefined,
      '2027-07-20T10:00:00Z',
    );
    const { s, note, anaf, post, answerIssue } = books;
    const evidence = async () => (await s.evidence('nota.pdf')).id;
    for (const [account, amount] of entries) await note('2026-06-10', account, amount);
    {
      const { id } = await s.invoke<{ id: string }>(s.owner, 'assets.register', {
        number: 'MF-1',
        name: 'Server',
        catalogCode: '2.2.9',
        account: '214',
        depreciationAccount: '2814',
        expenseAccount: '6811',
        value: '6000.00',
        lifeMonths: 36,
        fiscalLifeMonths: 36,
        commissionedOn: '2026-01-10',
        evidenceId: await evidence(),
      });
      await s.book(
        'ledger.general',
        journal(
          await evidence(),
          [
            { account: '214', side: 'D', amount: '6000.00' },
            { account: '5121', side: 'C', amount: '6000.00' },
          ],
          { date: '2026-01-10' },
        ),
      );
      await s.invoke(s.owner, 'assets.recordFiscal', {
        assetId: id,
        method: 'linear',
        value: '6000.00',
        m1: false,
        evidenceId: await evidence(),
      });
      for (let month = 2; month <= (sold ? 11 : 12); month++)
        await s.book('assets.depreciate', { month: `2026-${String(month).padStart(2, '0')}` });
      if (sold) {
        await s.invoke(s.owner, 'assets.dispose', {
          assetId: id,
          date: '2026-12-10',
          evidenceId: await evidence(),
        });
        await s.book('assets.derecognize', { assetId: id });
        await note('2026-12-10', '7583', '5000.00');
      }
    }
    const year = { period: '2026', date: '2026-12-31', authorityId: anaf.id };
    const asked = await s.propose('tax.profit', year);
    const losses = await answerIssue(asked, 'PROFIT_LOSSES', {
      vintages: [],
      evidenceIds: [await evidence()],
    });
    await post(
      await s.invoke<ProposalView>(s.owner, 'tax.profit.revise', {
        proposalId: asked.id,
        version: asked.version,
        input: year,
        basis: { answers: [losses] },
      }),
    );
    await s.book('year.closeResult', { yearEnd: '2026-12-31', evidenceId: await evidence() });
    await s.invoke(s.owner, 'years.create', {
      kind: 'financial',
      label: '2027',
      from: '2027-01-01',
      to: '2027-12-31',
    });
    const carried = await s.book('year.transferResult', {
      yearEnd: '2026-12-31',
      evidenceId: await evidence(),
    });
    expect(carried.effect?.date).toBe('2027-01-01');
    const tax = (period: string, date: string) =>
      s.propose('tax.profit', { period, date, authorityId: anaf.id });
    const quarters: string[][] = [];
    for (const [period, day, end, amount] of [
      ['2027-Q1', '2027-02-10', '2027-03-31', '3000.00'],
      ['2027-Q2', '2027-05-10', '2027-06-30', '4000.00'],
    ] as const) {
      await note(day, '704', amount);
      const proposal = await tax(period, end);
      quarters.push(lines(proposal));
      await post(proposal);
    }
    return { ...books, tax, evidence, quarters };
  }

  test('a profit: open until 2027 itself is closed', async () => {
    const { s, tax, evidence, quarters } = await nextYear([
      ['704', '60000.00'],
      ['628', '20000.00'],
    ]);
    // (3,000 - 500) x 16%, then (4,000 - 500) x 16%.
    expect(quarters).toEqual([
      ['D 691 400.00', 'C 4411 400.00'],
      ['D 691 560.00', 'C 4411 560.00'],
    ]);
    await s.book('year.closeResult', { yearEnd: '2027-12-31', evidenceId: await evidence() });
    expect(codes(await tax('2027', '2027-12-31'))).toContain('YEAR_CLOSED');
  }, 60_000);

  test('a loss', async () => {
    const { quarters } = await nextYear([
      ['704', '10000.00'],
      ['628', '15000.00'],
    ]);
    // 2026's loss covers 70% of the profit (art. 31): 2,500 x 30% x 16%, then 3,500 x 30% x 16%.
    expect(quarters).toEqual([
      ['D 691 120.00', 'C 4411 120.00'],
      ['D 691 168.00', 'C 4411 168.00'],
    ]);
  }, 60_000);

  test('an asset sold', async () => {
    const { quarters } = await nextYear(
      [
        ['704', '60000.00'],
        ['628', '20000.00'],
      ],
      true,
    );
    // No depreciation any more: 3,000 x 16%, then 4,000 x 16%.
    expect(quarters).toEqual([
      ['D 691 480.00', 'C 4411 480.00'],
      ['D 691 640.00', 'C 4411 640.00'],
    ]);
  }, 60_000);
});
