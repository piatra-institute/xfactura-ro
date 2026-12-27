import { afterAll, describe, expect, test } from 'bun:test';
import { canonical } from 'xfactura-core/hash';
import { agent as module } from 'xfactura-core/ro/determinations';
import { eq } from 'drizzle-orm';
import { profileFacts, questionAnswers, questions } from '../../source/engine/db/schema';
import type { Actor } from '../../source/engine/kernel/commands';
import { invoiceXml, type XmlInput } from './fixtures/invoice';
import { scenario, type Scenario } from './scenario';

const open: Scenario[] = [];
afterAll(async () => {
  await Promise.all(open.map((s) => s.dispose()));
});

// Synthetic BNR rates at the close of 2025, as the micro-tax tests use it (100.000 € =
// 508.000,00 lei); not the published rate.
const bnr = (date: string, rate: string) => `<?xml version="1.0" encoding="utf-8"?>
<DataSet xmlns="http://www.bnr.ro/xsd"><Header><Publisher>National Bank of Romania</Publisher><PublishingDate>${date}</PublishingDate><MessageType>DR</MessageType></Header>
<Body><Subject>Reference rates</Subject><OrigCurrency>RON</OrigCurrency>
<Cube date="${date}"><Rate currency="EUR">${rate}</Rate></Cube>
</Body></DataSet>`;
const CUI = '18547290';

type Determination = {
  axis: string;
  year: number;
  status: string;
  value: string | null;
  changes: { value: string; effectiveFrom: string }[];
  lines: string[];
  questions: { kind: string; subject: { id: string } }[];
  unsupported: { trigger: string } | null;
  recorded: {
    agrees: boolean | null;
    confirmed: boolean;
    values: { value: string; effectiveFrom: string }[];
  };
};
type Proposed = {
  determinations: Determination[];
  asked: { kind: string; subject: { id: string }; questionId: string; reused: boolean }[];
};
type Closure = {
  status: string;
  obligations: { kind: string; period: string; state: string; rule: string; facts: string[] }[];
  needs: { code: string; fact: string; question: { kind: string } }[];
  unsupported: { trigger: string; evidenceIds: string[] }[];
};
type Calendar = { kind: string; period: string; due: string | null; status: string }[];

/** A company on a fixed engine date, its facts recorded with documents, its rates imported. */
async function company(options: {
  year: number;
  today: string;
  facts: Record<string, [string, string]>;
}) {
  let now = Date.parse(`${options.today}T10:00:00Z`);
  const s = await scenario({ year: options.year, cui: CUI, clock: () => now });
  open.push(s);
  const record = async (axis: string, value: string, effectiveFrom: string) =>
    s.invoke(s.owner, 'profile.record', {
      axis,
      value,
      effectiveFrom,
      evidenceId: (await s.evidence(`${axis}-${value}.pdf`)).id,
    });
  for (const [axis, [value, from]] of Object.entries(options.facts))
    await record(axis, value, from);
  const file = async (filename: string, text: string) =>
    (
      await s.invoke<{ id: string }>(s.owner, 'evidence.record', {
        filename,
        mediaType: 'application/xml',
        base64: Buffer.from(text).toString('base64'),
      })
    ).id;
  await s.invoke(s.owner, 'fx.importBnr', {
    evidenceId: await file('bnr-2025.xml', bnr('2025-12-31', '5.0800')),
  });
  const sell = async (input: XmlInput) => {
    const document = await s.invoke<{ id: string }>(s.owner, 'invoices.import', {
      evidenceId: await file(
        `${input.number}.xml`,
        invoiceXml({ company: CUI, direction: 'sale', ...input }),
      ),
    });
    return s.book('invoices.recognize', { documentId: document.id, account: '704' });
  };
  const answer = (actor: Actor, questionId: string, value: unknown) =>
    s.invoke<{ profileFactIds?: string[] }>(actor, 'questions.answer', { questionId, value });
  return {
    s,
    record,
    sell,
    answer,
    setToday: (date: string) => (now = Date.parse(`${date}T10:00:00Z`)),
    evaluate: (year: number) =>
      s.invoke<{ determinations: Determination[]; watches: { key: string; percent: number }[] }>(
        s.owner,
        'determinations.evaluate',
        { year },
      ),
    closure: (from: string, to: string) =>
      s.invoke<Closure>(s.owner, 'closure.evaluate', { from, to }),
    calendar: async (from: string, to: string) =>
      (await s.list<Calendar[number]>(s.owner, 'obligations.calendar', { from, to })).map(
        (item) => `${item.kind} ${item.period} ${item.due ?? '-'} ${item.status}`,
      ),
  };
}
async function tax(s: Scenario): Promise<Actor> {
  const grant = await s.invoke<{ token: string }>(s.reviewer, 'agents.issue', {
    name: 'Asistent fiscal',
    scopes: ['toolset:tax', 'work.list'],
    expiresAt: s.expiresIn(7),
  });
  return s.engine.agents.authenticate(grant.token, s.company.id);
}
const find = (items: Determination[], axis: string) => items.find((item) => item.axis === axis)!;
const work = (s: Scenario, actor: Actor) => s.work(actor, { limit: 200 });

const scope = {
  'entity.form': ['srl', '2020-01-01'],
  'activity.goods': ['no', '2020-01-01'],
  'regime.excluded': ['none', '2020-01-01'],
  employer: ['no', '2020-01-01'],
} as Record<string, [string, string]>;

describe('determinations', () => {
  test('a company moves from micro to profit tax at a year boundary', async () => {
    const { s, sell, evaluate, closure, calendar, answer } = await company({
      year: 2025,
      today: '2026-02-16',
      facts: {
        ...scope,
        'vat.status': ['normal_vat', '2020-01-01'],
        'vat.cash': ['no', '2020-01-01'],
        'vat.period': ['monthly', '2025-01-01'],
        income_tax: ['micro', '2025-01-01'],
        'size.category': ['micro', '2025-01-01'],
      },
    });
    for (const kind of ['financial', 'fiscal'])
      await s.invoke(s.owner, 'years.create', {
        kind,
        label: '2026',
        from: '2026-01-01',
        to: '2026-12-31',
      });
    // 2025's turnover in the books: 600.000 lei, above 100.000 € at the BNR rate of 31.12.2025.
    await sell({
      number: 'V-2025',
      date: '2025-11-10',
      net: '600000.00',
      tax: '126000.00',
      gross: '726000.00',
    });

    const year = await evaluate(2026);
    expect(find(year.determinations, 'income_tax')).toMatchObject({
      status: 'proposed',
      value: 'profit',
      recorded: { agrees: false, confirmed: false },
    });
    expect(find(year.determinations, 'income_tax').lines.join('\n')).toContain(
      'Lit. c): NEÎNDEPLINITĂ. Cifra de afaceri 2025: 600.000,00 lei',
    );
    // Not yet confirmed: the first quarter's return is blocked, never assumed micro.
    expect(await calendar('2026-03', '2026-03')).toContain('D100 2026-03 - blocked');

    // An agent opens the questions; a person confirms the computation, which records the fact.
    const bot = await tax(s);
    const proposed = await s.invoke<Proposed>(bot, 'determinations.propose', { year: 2026 });
    const confirm = proposed.asked.find((item) => item.subject.id === 'income_tax/2026')!;
    expect(confirm).toMatchObject({ kind: 'determination.confirm', reused: false });
    expect(proposed.asked.find((item) => item.subject.id === 'vat.period/2026')).toMatchObject({
      kind: 'determination.confirm',
    });
    expect((await s.refused(answer(bot, confirm.questionId, { confirm: true })))?.code).toBe(
      'AGENT_SCOPE',
    );
    expect(
      (await answer(s.reviewer, confirm.questionId, { confirm: true })).profileFactIds,
    ).toHaveLength(1);
    const vatPeriod = proposed.asked.find((item) => item.subject.id === 'vat.period/2026')!;
    await answer(s.reviewer, vatPeriod.questionId, { confirm: true });

    expect(find((await evaluate(2026)).determinations, 'income_tax').recorded).toEqual({
      agrees: true,
      confirmed: true,
      values: [{ value: 'profit', effectiveFrom: '2026-01-01' }],
    });
    // The calendar follows the closure: micro tax for 2025's last quarter, profit tax for 2026's
    // first (quarterly by law after a micro year, art. 41 alin. (6) lit. d)), and the D700 that
    // declares leaving the regime from 1 January, by the earlier reading of art. 55 alin. (5).
    const rows = await calendar('2025-12', '2026-03');
    // Quarter IV of 2025's micro tax: 25 June 2026 (OUG nr. 153/2020 art. I alin. (13) lit. b)).
    expect(rows).toContain('D100 2025-12 2026-06-25 due');
    expect(rows.filter((row) => row.startsWith('D100 2026'))).toEqual([
      'D100 2026-03 2026-04-27 due',
    ]);
    expect(rows).toContain('D700.micro_exit_january 2026 2026-03-31 due');
    const result = await closure('2025-12', '2026-03');
    expect(result.status).toBe('ELIGIBLE');
    expect(result.unsupported).toEqual([]);
    expect(
      result.obligations.find((item) => item.kind === 'D700.micro_exit_january'),
    ).toMatchObject({
      deadline: 'D700.micro_exit_january',
      deadlinePeriod: '2025',
    });
    expect(
      result.obligations.find((item) => item.kind === 'D100' && item.period === '2025-12'),
    ).toMatchObject({
      state: 'applies',
      rule: 'obligation.income_tax@2025-12',
      facts: ['incomeTax@2025-12=micro (fapt income_tax 2025)'],
    });
    // 2025 stays micro: its limit is checked at 2024's rate, a year the register does not hold.
    expect(find((await evaluate(2025)).determinations, 'income_tax').status).toBe('rule_gap');
  });

  test('VAT on collection: the day the ceiling was passed is asked, and December keeps the system until 1 February', async () => {
    const { s, evaluate, answer } = await company({
      year: 2026,
      today: '2026-10-30',
      facts: {
        ...scope,
        'vat.status': ['normal_vat', '2020-01-01'],
        'vat.cash': ['yes', '2020-01-01'],
        income_tax: ['profit', '2026-01-01'],
        'size.category': ['small', '2025-01-01'],
      },
    });
    const bot = await tax(s);
    const statements = (await s.evidence('situatii-financiare-2025.pdf')).id;
    const figures = async (values: Record<string, string>) => {
      const { asked } = await s.invoke<Proposed>(bot, 'determinations.propose', { year: 2026 });
      const question = asked.filter((item) => item.kind === 'year.figures').at(-1)!;
      await answer(s.reviewer, question.questionId, { values, evidenceIds: [statements] });
    };
    await figures({
      turnover: '4600000.00',
      netTurnover: '4600000.00',
      totalRevenue: '4600000.00',
      vatTurnover: '4600000.00',
      exemptionTurnover: '4600000.00',
      totalAssets: '900000.00',
      averageEmployees: '3',
      euGoodsAcquisitions: 'no',
    });
    const cash = async () => find((await evaluate(2026)).determinations, 'vat.cash');
    expect(await cash()).toMatchObject({ status: 'needs_evidence' });
    await figures({ cashVatCeilingDay: '2025-12-15' });
    expect(await cash()).toMatchObject({
      status: 'proposed',
      value: 'yes',
      changes: [{ value: 'no', effectiveFrom: '2026-02-01' }],
    });
  });

  test('a quarterly VAT payer: the figures of a year the books lack, the owner conditions, a conflict', async () => {
    const { s, record, evaluate, closure, calendar, answer } = await company({
      year: 2026,
      today: '2026-10-30',
      facts: {
        ...scope,
        'vat.status': ['normal_vat', '2020-01-01'],
        'vat.cash': ['no', '2020-01-01'],
        income_tax: ['micro', '2025-01-01'],
      },
    });
    const bot = await tax(s);
    // The worklist names what is missing for 2026, and the returns it blocks.
    const before = await work(s, bot);
    expect(
      before
        .filter((item) => item.kind === 'determination.missing')
        .map((item) => item.subject.id)
        .sort(),
    ).toEqual(['income_tax/2026', 'size.category/2026', 'vat.period/2026']);
    expect(before.find((item) => item.subject.id === 'D300|2026-07')).toMatchObject({
      severity: 'block',
      details: { status: 'blocked' },
      next: [{ operation: 'determinations.propose', by: 'agent', inputHint: { year: 2026 } }],
    });

    // The agent asks; 2025 is not in the books, so its figures are asked with the filed returns.
    const first = await s.invoke<Proposed>(bot, 'determinations.propose', { year: 2026 });
    expect(first.asked.map((item) => `${item.kind} ${item.subject.id}`).sort()).toEqual([
      'micro.conditions 2026',
      'profile.fact size.category/2025',
      'year.figures 2025',
    ]);
    const asked = (kind: string) => first.asked.find((item) => item.kind === kind)!.questionId;
    const statements = (await s.evidence('situatii-financiare-2025.pdf')).id;
    await answer(s.reviewer, asked('year.figures'), {
      values: {
        // Given without the operating subsidies of 7411: the net turnover of F20 rd. 01 counts.
        turnover: '290000.00',
        netTurnover: '300000.00',
        totalRevenue: '305000.00',
        vatTurnover: '300000.00',
        exemptionTurnover: '300000.00',
        totalAssets: '150000.00',
        averageEmployees: '0',
        euGoodsAcquisitions: 'no',
      },
      evidenceIds: [statements],
    });
    // The owner's conditions, with the trade register's certificate and the shareholders'
    // register (module.documentTypes).
    expect(module.documentTypes.map((item) => item.id)).toContain('onrc.extract');
    await answer(s.reviewer, asked('micro.conditions'), {
      stateOwned: false,
      dissolution: false,
      excludedActivity: false,
      shareholders: 'only_micro',
      statementsOnTime: 'yes',
      mandate: true,
      established: null,
      lateStatementsFrom: null,
      linked: [],
      evidenceIds: [
        (await s.evidence('certificat-constatator.pdf')).id,
        (await s.evidence('registrul-asociatilor.pdf')).id,
      ],
    });
    const computed = (await evaluate(2026)).determinations;
    expect(find(computed, 'income_tax')).toMatchObject({ status: 'proposed', value: 'micro' });
    expect(find(computed, 'income_tax').lines.join('\n')).toContain(
      'Cifra de afaceri 2025: 300.000,00 lei',
    );
    expect(find(computed, 'vat.period')).toMatchObject({ status: 'proposed', value: 'quarterly' });
    expect(find(computed, 'vat.period').lines[0]).toContain(
      '300.000,00 lei, față de 100000 € × 5.0800',
    );

    // The closure needs the yearly VAT period confirmed: an agent asks, and a person who knows
    // the year's period may record it, from the day the determination starts.
    const confirm = (await s.work(s.owner, { kinds: ['closure.need'], limit: 200 })).find(
      (item) => item.subject.id === 'determination.confirm|profile:vat.period/2026',
    )!;
    expect(confirm.next.map((step) => [step.operation, step.by, step.allowed])).toEqual([
      ['determinations.propose', 'agent', true],
      ['profile.record', 'human', true],
    ]);
    expect(confirm.next[1]).toMatchObject({
      inputHint: { axis: 'vat.period', effectiveFrom: '2026-01-01' },
      complete: false,
      missing: ['value'],
    });

    // The owner records monthly from habit: the books contradict it, and the closure says so.
    await record('vat.period', 'monthly', '2026-01-01');
    const conflict = await closure('2026-07', '2026-09');
    expect(conflict.status).toBe('NEEDS_EVIDENCE');
    expect(conflict.needs).toContainEqual(
      expect.objectContaining({
        code: 'DETERMINATION_CONFLICT',
        fact: 'vat.period/2026',
        question: expect.objectContaining({ kind: 'determination.confirm' }),
      }),
    );
    expect(
      (await work(s, bot)).find((item) => item.subject.id === 'vat.period/2026'),
    ).toMatchObject({
      kind: 'determination.missing',
      severity: 'block',
      details: { conflict: true },
    });

    const second = await s.invoke<Proposed>(bot, 'determinations.propose', { year: 2026 });
    for (const subject of ['income_tax/2026', 'vat.period/2026'])
      await answer(
        s.reviewer,
        second.asked.find(
          (item) => item.subject.id === subject && item.kind === 'determination.confirm',
        )!.questionId,
        { confirm: true },
      );
    // Asked again, the confirmed computations are not reopened.
    const third = await s.invoke<Proposed>(bot, 'determinations.propose', { year: 2026 });
    expect(third.asked.filter((item) => item.kind === 'determination.confirm')).toEqual([]);

    expect(await calendar('2026-07', '2026-09')).toEqual([
      'D100 2026-09 2026-10-26 overdue',
      'D300 2026-Q3 2026-10-26 overdue',
      'D394 2026-Q3 2026-10-30 due',
      'D406 2026-Q3 2026-11-02 due',
    ]);
    expect((await closure('2026-07', '2026-09')).status).toBe('ELIGIBLE');
    // The module's agent contract: no booking template fields.
    expect(module.templates).toEqual([]);
  });

  test('a non-payer approaching the small-enterprise threshold: warned at 80%, registration due past it', async () => {
    const { s, sell, evaluate, closure } = await company({
      year: 2026,
      today: '2026-10-30',
      facts: {
        ...scope,
        'vat.status': ['non_vat', '2020-01-01'],
        'vat.eu': ['none', '2020-01-01'],
        income_tax: ['profit', '2026-01-01'],
      },
    });
    const sale = (number: string, date: string, net: string) =>
      sell({ number, date, category: 'O', rate: '0', tax: '0.00', net, gross: net });
    await sale('V-1', '2026-03-10', '200000.00');
    await sale('V-2', '2026-09-15', '130000.00');
    const bot = await tax(s);
    const watched = (await work(s, bot)).find((item) => item.kind === 'threshold.approaching')!;
    expect(watched).toMatchObject({
      subject: { kind: 'threshold', id: 'ro.vat.exemption.threshold/2026' },
      severity: 'warn',
      details: {
        key: 'ro.vat.exemption.threshold',
        limit: '395000.00',
        value: '330000.00',
        level: 80,
      },
      next: [{ operation: 'determinations.propose', by: 'agent', inputHint: { year: 2026 } }],
    });
    expect(find((await evaluate(2026)).determinations, 'vat.threshold')).toMatchObject({
      status: 'proposed',
      value: 'under',
    });
    // Under the threshold with nothing recorded is not a conflict.
    expect(
      (await work(s, bot)).filter((item) => item.kind === 'determination.missing'),
    ).not.toContainEqual(
      expect.objectContaining({ subject: { kind: 'determination', id: 'vat.threshold/2026' } }),
    );

    await sale('V-3', '2026-10-05', '70000.00');
    const crossed = (await work(s, bot)).find((item) => item.kind === 'threshold.approaching')!;
    expect(crossed).toMatchObject({
      severity: 'block',
      details: { level: 100, value: '400000.00' },
    });
    expect(crossed.fingerprint).not.toBe(watched.fingerprint);
    const threshold = find((await evaluate(2026)).determinations, 'vat.threshold');
    expect(threshold).toMatchObject({
      status: 'proposed',
      changes: [{ value: 'exceeded', effectiveFrom: '2026-10-05' }],
      unsupported: null,
    });
    // Registration under art. 316 is due from the crossing day (V1): the closure asks for it,
    // never assumes it, and the worklist blocks on it.
    expect(find((await evaluate(2026)).determinations, 'vat.status')).toMatchObject({
      changes: [{ value: 'normal_vat', effectiveFrom: '2026-10-05' }],
      recorded: { agrees: false },
    });
    const result = await closure('2026-10', '2026-10');
    expect(result.status).toBe('NEEDS_EVIDENCE');
    expect(result.needs).toContainEqual(
      expect.objectContaining({ code: 'DETERMINATION_CONFLICT', fact: 'vat.status/2026' }),
    );
    expect(
      (await work(s, bot)).find((item) => item.subject.id === 'vat.status/2026'),
    ).toMatchObject({ kind: 'determination.missing', severity: 'block' });
  });

  test('twelve months closed to 121 by hand cross the micro limit and the VAT threshold on the same day', async () => {
    const lastDay = (month: number) =>
      new Date(Date.UTC(2026, month, 0)).toISOString().slice(0, 10);
    /** 50,000 lei sold on every month's last day, closed the same day or never. */
    const year = async (closing: boolean) => {
      const { s, sell, evaluate, setToday } = await company({
        year: 2026,
        today: '2026-01-31',
        facts: {
          ...scope,
          'vat.status': ['non_vat', '2020-01-01'],
          'vat.eu': ['none', '2020-01-01'],
          income_tax: ['micro', '2026-01-01'],
        },
      });
      const months: Record<string, string>[] = [];
      for (let month = 1; month <= 12; month++) {
        const date = lastDay(month);
        setToday(date);
        // August's sales in two invoices, the first one closed before the second is booked.
        for (const [number, amount] of month === 8
          ? [
              ['V-8', '20000.00'],
              ['V-8b', '30000.00'],
            ]
          : [[`V-${month}`, '50000.00']]) {
          await sell({
            number: number!,
            date,
            category: 'O',
            rate: '0',
            tax: '0.00',
            net: amount!,
            gross: amount!,
          });
          if (closing)
            await s.book('ledger.general', {
              date,
              purpose: 'general',
              reference: `NC-${number}`,
              description: 'Închiderea conturilor de venituri',
              evidenceId: (await s.evidence('nota.pdf')).id,
              lines: [
                { account: '704', side: 'D', amount },
                { account: '121', side: 'C', amount },
              ],
            });
        }
        const { watches } = await evaluate(2026);
        months.push(Object.fromEntries(watches.map((watch) => [watch.key, `${watch.percent}`])));
      }
      const { determinations } = await evaluate(2026);
      return {
        months,
        determined: ['income_tax', 'vat.threshold', 'vat.status', 'size.category'].map((axis) => {
          const { status, value, changes, lines } = find(determinations, axis);
          return { axis, status, value, changes, lines };
        }),
        registration: await s
          .invoke<{
            threshold: { crossed: string | null; transaction: { number: string | null } | null };
            exposure: { consideration: string } | null;
          }>(s.owner, 'vat.registration', { year: 2026 })
          .then(({ threshold, exposure }) => [
            threshold.crossed,
            threshold.transaction?.number,
            exposure?.consideration,
          ]),
        work: (await work(s, s.owner))
          .filter((item) => /^(threshold|determination)\./.test(item.kind))
          .map((item) => [item.kind, item.subject.id, item.severity, item.message]),
      };
    };
    const open = await year(false);
    expect(await year(true)).toEqual(open);
    // 8 × 50,000 = 400,000 over 395,000 lei; 11 × 50,000 = 550,000 over 508,000, in quarter IV.
    const first = (key: string) =>
      open.months.findIndex((watches) => Number(watches[key] ?? 0) >= 100) + 1;
    expect([first('ro.vat.exemption.threshold'), first('ro.micro.revenue_limit_eur')]).toEqual([
      8, 11,
    ]);
    // Owed with VAT: the second invoice of August and the four months after it.
    expect(open.registration).toEqual(['2026-08-31', 'V-8b', '230000.00']);
    expect(open.determined[1]!.changes).toMatchObject([
      { value: 'exceeded', effectiveFrom: '2026-08-31' },
    ]);
  }, 240_000);

  test('books from 1 January 2026: the worklist asks nothing of 2025, and offers no D212 while the form is unknown', async () => {
    const from = '2026-01-01';
    const { s, record, setToday } = await company({
      year: 2026,
      today: '2026-01-15',
      facts: {
        'activity.goods': ['no', from],
        'regime.excluded': ['none', from],
        employer: ['no', from],
        'vat.status': ['normal_vat', from],
        'vat.cash': ['no', from],
        'vat.period': ['monthly', from],
      },
    });
    let bot = await tax(s);
    const returns = async () =>
      (await work(s, bot)).filter((item) => item.kind === 'obligation.due');
    const form = {
      operation: 'questions.ask',
      by: 'agent',
      inputHint: { kind: 'profile.fact', subject: { kind: 'profile', id: 'entity.form' } },
    };
    // In January the worklist reaches back to October 2025, before the books: nothing of it.
    const january = await returns();
    expect(january.filter((item) => /\|2025/.test(item.subject.id))).toEqual([]);
    expect(
      january.flatMap((item) => item.next).filter((step) => step.inputHint.year === 2025),
    ).toEqual([]);
    expect(january.filter((item) => item.subject.id.startsWith('D212|'))).toEqual([]);
    expect(january.find((item) => item.subject.id === 'D300|2026-01')).toMatchObject({
      details: { status: 'due' },
    });
    // The form nobody recorded is asked through what reads it: D406 (a company's return, an open
    // question for an individual) and the micro tax.
    expect(january.find((item) => item.subject.id === 'D406|2026-01')).toMatchObject({
      severity: 'block',
      next: [form],
    });
    expect(january.find((item) => item.subject.id === 'D100|2026-03')).toMatchObject({
      next: [form],
    });

    // In November the window holds December: still no D212, whose form is unknown.
    setToday('2026-11-10');
    bot = await tax(s);
    const november = await returns();
    expect(november.filter((item) => item.subject.id.startsWith('D212|'))).toEqual([]);
    expect(november.find((item) => item.subject.id === 'D100|2026-09')).toMatchObject({
      next: [form],
    });
    // An SRL: D406 is due, and D212 never listed.
    await record('entity.form', 'srl', from);
    const known = await returns();
    expect(known.find((item) => item.subject.id === 'D406|2026-10')).toMatchObject({
      details: { status: 'due' },
    });
    expect(known.filter((item) => item.subject.id.startsWith('D212|'))).toEqual([]);
  });

  test("a non-payer's purchase from an Irish supplier: UNSUPPORTED with the invoice", async () => {
    const { s, closure } = await company({
      year: 2026,
      today: '2026-10-30',
      facts: {
        ...scope,
        'vat.status': ['non_vat', '2020-01-01'],
        'vat.eu': ['none', '2020-01-01'],
        income_tax: ['micro', '2026-01-01'],
      },
    });
    const purchase = await s.invoke<{ id: string }>(s.owner, 'invoices.import', {
      evidenceId: (
        await s.invoke<{ id: string }>(s.owner, 'evidence.record', {
          filename: 'ie-software.xml',
          mediaType: 'application/xml',
          base64: Buffer.from(
            invoiceXml({
              company: CUI,
              number: 'IE-77',
              date: '2026-08-04',
              country: 'IE',
              counterparty: 'IE6388047V',
              category: 'AE',
              rate: '0',
              tax: '0.00',
              net: '450.00',
              gross: '450.00',
            }),
          ).toString('base64'),
        })
      ).id,
    });
    const result = await closure('2026-08', '2026-08');
    expect(result.status).toBe('UNSUPPORTED');
    expect(result.unsupported).toEqual([
      expect.objectContaining({ trigger: 'FOREIGN_SERVICE_PURCHASE', evidenceIds: [purchase.id] }),
    ]);
  });

  describe('the D700s of a year', () => {
    /** An SRL paying VAT monthly, its books kept in 2025 and 2026. */
    const payer = async (
      incomeTax: [string, string][],
      today: string,
      vatPeriods: [string, string] = ['monthly', 'monthly'],
    ) => {
      const c = await company({
        year: 2025,
        today,
        facts: {
          ...scope,
          'vat.status': ['normal_vat', '2020-01-01'],
          'vat.cash': ['no', '2020-01-01'],
          'vat.period': [vatPeriods[0], '2025-01-01'],
          'size.category': ['micro', '2025-01-01'],
        },
      });
      for (const kind of ['financial', 'fiscal'])
        await c.s.invoke(c.s.owner, 'years.create', {
          kind,
          label: '2026',
          from: '2026-01-01',
          to: '2026-12-31',
        });
      await c.record('vat.period', vatPeriods[1], '2026-01-01');
      await c.record('size.category', 'micro', '2026-01-01');
      for (const [value, from] of incomeTax) await c.record('income_tax', value, from);
      const declared = async (prefix = 'D700.micro_') =>
        (await c.calendar('2026-01', '2026-12')).filter((row) => row.startsWith(prefix));
      /** The worklist's D700 of a kind. */
      const listed = async (kind: string) =>
        (await work(c.s, c.s.owner)).find((item) => item.subject.id === `${kind}|2026`);
      const filed = async (kind: string, submittedOn: string) => {
        const asked = await c.s.invoke<{ id: string }>(c.s.owner, 'questions.ask', {
          kind: 'obligation.filed',
          subject: { kind: 'obligation', id: `${kind}/2026` },
          params: { kind, period: '2026' },
        });
        await c.answer(c.s.owner, asked.id, {
          registrationNumber: `INTERNT-${kind}`,
          submittedOn,
          evidenceId: (await c.s.evidence(`${kind}-${submittedOn}.pdf`)).id,
        });
      };
      /** An answer under `D700/2026`, as it was recorded before the year's D700s were told apart:
       * the copy of an answer given now, as such a question is no longer asked. */
      const filedBefore = async (submittedOn: string) => {
        await filed('D710', submittedOn);
        await c.s.db.write(async (tx) => {
          const [question] = await tx
            .select()
            .from(questions)
            .where(eq(questions.subjectId, 'D710/2026'));
          const [given] = await tx
            .select()
            .from(questionAnswers)
            .where(eq(questionAnswers.questionId, question!.id));
          const id = crypto.randomUUID();
          await tx.insert(questions).values({
            ...question!,
            id,
            subjectId: 'D700/2026',
            params: canonical({ kind: 'D700', period: '2026' }),
          });
          await tx
            .insert(questionAnswers)
            .values({ ...given!, id: crypto.randomUUID(), questionId: id });
        });
      };
      return { ...c, declared, listed, filed, filedBefore };
    };

    test('micro left in the first quarter: listed with its day before the confirmation, one fact after it', async () => {
      const c = await payer(
        [
          ['micro', '2025-01-01'],
          ['micro', '2026-01-01'],
        ],
        '2026-02-12',
      );
      const { s } = c;
      await c.sell({
        number: 'V-1',
        date: '2026-02-10',
        net: '600000.00',
        tax: '126000.00',
        gross: '726000.00',
      });
      const propose = async (subject: string) =>
        (await s.invoke<Proposed>(s.owner, 'determinations.propose', { year: 2026 })).asked.find(
          (item) => item.subject.id === subject,
        )!;
      await c.answer(s.owner, (await propose('2026')).questionId, {
        stateOwned: false,
        dissolution: false,
        excludedActivity: false,
        shareholders: 'only_micro',
        statementsOnTime: 'yes',
        mandate: true,
        established: null,
        lateStatementsFrom: null,
        linked: [],
        evidenceIds: [(await s.evidence('registrul-asociatilor.pdf')).id],
      });
      // The books contradict the recorded regime: the D700 blocks at once, its 15 days running.
      expect(await c.declared()).toEqual(['D700.micro_exit 2026 2026-02-25 blocked']);
      const waiting = (await c.listed('D700.micro_exit'))!;
      expect(waiting).toMatchObject({ severity: 'block', due: '2026-02-25' });
      expect(waiting.message).toStartWith(
        'Declarația de mențiuni (D700): ieșirea din sistemul micro pentru anul 2026, cu termen la 2026-02-25, depinde de: ',
      );
      // So does the return in progress of a VAT period recorded otherwise than the books compute.
      expect(
        (await work(s, s.owner)).find((item) => item.subject.id === 'D300|2026-02'),
      ).toMatchObject({ severity: 'block', details: { status: 'blocked' } });
      const { profileFactIds } = await c.answer(
        s.owner,
        (await propose('income_tax/2026')).questionId,
        { confirm: true },
      );
      expect(profileFactIds).toHaveLength(1);
      expect(find((await c.evaluate(2026)).determinations, 'income_tax').recorded).toMatchObject({
        agrees: true,
        confirmed: true,
      });
      expect(await c.declared()).toEqual(['D700.micro_exit 2026 2026-02-25 due']);
      c.setToday('2026-02-26');
      expect(await c.declared()).toEqual(['D700.micro_exit 2026 2026-02-25 overdue']);

      // An earlier confirmation wrote both values on 1 January, and the one never in force is
      // read: confirmed, yet not what was confirmed. It is asked again, once.
      await s.db.write(async (tx) => {
        const [profit] = await tx
          .select()
          .from(profileFacts)
          .where(eq(profileFacts.id, profileFactIds![0]!));
        await tx
          .insert(profileFacts)
          .values({ ...profit!, id: 'ffffffff-ffff-4fff-bfff-ffffffffffff', value: 'micro' });
      });
      const recorded = async () =>
        find((await c.evaluate(2026)).determinations, 'income_tax').recorded;
      expect(await recorded()).toMatchObject({ agrees: false, confirmed: false });
      expect((await c.closure('2026-01', '2026-03')).needs).toContainEqual(
        expect.objectContaining({ code: 'DETERMINATION_CONFLICT', fact: 'income_tax/2026' }),
      );
      expect(
        (await work(s, s.owner)).find((item) => item.subject.id === 'income_tax/2026'),
      ).toMatchObject({ kind: 'determination.missing', severity: 'block' });
      // The worklist reads the calendar over both years: this year's return waits there too.
      expect((await c.listed('D700.micro_exit'))?.message).toContain('diferă de calcul');
      const again = await propose('income_tax/2026');
      expect(again).toMatchObject({ kind: 'determination.confirm', reused: false });
      expect(await propose('income_tax/2026')).toMatchObject({
        questionId: again.questionId,
        reused: true,
      });
      await c.answer(s.owner, again.questionId, { confirm: true });
      expect(await recorded()).toMatchObject({ agrees: true, confirmed: true });
      expect(await propose('income_tax/2026')).toBeUndefined();
      expect(await c.declared()).toEqual(['D700.micro_exit 2026 2026-02-25 overdue']);
    });

    test('the only employee left on 20 December: the D700 of January is listed while 2027 waits for answers', async () => {
      const c = await payer(
        [
          ['micro', '2025-01-01'],
          ['micro', '2026-01-01'],
        ],
        '2027-01-25',
      );
      const { s } = c;
      const person = await s.invoke<{ id: string }>(s.owner, 'payroll.employees.record', {
        lastName: 'Ionescu',
        firstName: 'Ion',
        cnp: '1781105170030',
        healthFund: 'RO-CJ',
      });
      await s.invoke(s.owner, 'payroll.contracts.record', {
        employeeId: person.id,
        number: 'CIM-1',
        startDate: '2025-06-01',
        endDate: '2026-12-20',
        effectiveFrom: '2025-06-01',
        dailyHours: 8,
        mainJob: true,
        occupation: '251201',
        baseSalary: '6000',
        evidenceId: (await s.evidence('contract.pdf')).id,
      });
      const asked = (
        await s.invoke<Proposed>(s.owner, 'determinations.propose', { year: 2026 })
      ).asked.find((item) => item.subject.id === '2026')!;
      await c.answer(s.owner, asked.questionId, {
        stateOwned: false,
        dissolution: false,
        excludedActivity: false,
        shareholders: 'only_micro',
        statementsOnTime: 'yes',
        mandate: false,
        established: null,
        lateStatementsFrom: null,
        linked: [],
        evidenceIds: [(await s.evidence('registrul-asociatilor.pdf')).id],
      });
      const [year, next] = [await c.evaluate(2026), await c.evaluate(2027)].map((result) =>
        find(result.determinations, 'income_tax'),
      );
      expect(year!.changes).toMatchObject([{ value: 'profit', effectiveFrom: '2027-01-01' }]);
      expect(next!.status).toBe('needs_evidence');
      // The 30 days ended on 19 January 2027, so the D700 is due by 3 February.
      const exits = async (from: string, to: string) =>
        (await c.calendar(from, to)).filter((row) => row.startsWith('D700.micro_'));
      expect(await exits('2027-01', '2027-03')).toEqual([
        'D700.micro_exit 2027 2027-02-03 blocked',
      ]);
      expect(await exits('2026-10', '2027-03')).toEqual([
        'D700.micro_exit 2027 2027-02-03 blocked',
      ]);
    });

    test('a computation corrected on purpose is not asked again', async () => {
      const c = await payer([['micro', '2026-01-01']], '2026-02-12');
      const propose = async () =>
        (
          await c.s.invoke<Proposed>(c.s.owner, 'determinations.propose', { year: 2026 })
        ).asked.find((item) => item.subject.id === 'vat.period/2026');
      const asked = (await propose())!;
      await c.answer(c.s.owner, asked.questionId, {
        value: 'monthly',
        effectiveFrom: '2026-01-01',
        reason: 'Decizia de înregistrare din oficiu.',
        evidenceId: (await c.s.evidence('decizie.pdf')).id,
      });
      expect(find((await c.evaluate(2026)).determinations, 'vat.period').recorded).toMatchObject({
        agrees: false,
        confirmed: true,
      });
      expect(await propose()).toBeUndefined();
    });

    test('entered on 1 January and left in July: two returns; an answer under D700/2026 covers the one begun', async () => {
      const c = await payer(
        [
          ['profit', '2025-01-01'],
          ['micro', '2026-01-01'],
          ['profit', '2026-07-01'],
        ],
        '2026-09-20',
      );
      // The day of the exit is asked: no deadline is invented and nothing reads as overdue.
      expect(await c.declared()).toEqual([
        'D700.micro_entry 2026 2026-03-31 overdue',
        'D700.micro_exit 2026 - blocked',
      ]);
      // An exit without its day has not begun for an earlier answer: the entry is what it covers.
      await c.filedBefore('2026-03-20');
      expect(await c.declared()).toEqual([
        'D700.micro_entry 2026 2026-03-31 filed',
        'D700.micro_exit 2026 - blocked',
      ]);
      // A new one names its D700, and one left open from before is not answered.
      const retired = {
        code: 'QUESTION_RETIRED',
        message: expect.stringContaining('D700.micro_entry (intrarea în sistemul micro)'),
      };
      await expect(
        c.s.invoke(c.s.owner, 'questions.ask', {
          kind: 'obligation.filed',
          subject: { kind: 'obligation', id: 'D700/2027' },
          params: { kind: 'D700', period: '2027' },
        }),
      ).rejects.toMatchObject(retired);
      const [before] = await c.s.db.read((tx) =>
        tx.select().from(questions).where(eq(questions.subjectId, 'D700/2026')),
      );
      await expect(
        c.answer(c.s.owner, before!.id, {
          registrationNumber: 'INTERNT-2',
          submittedOn: '2026-03-20',
          evidenceId: (await c.s.evidence('recipisa.pdf')).id,
        }),
      ).rejects.toMatchObject(retired);
      // Left open, its next step is to withdraw it.
      const left = crypto.randomUUID();
      await c.s.db.write((tx) => tx.insert(questions).values({ ...before!, id: left }));
      const open = (await work(c.s, c.s.owner)).find((item) => item.subject.id === left)!;
      expect(open.next.map((step) => step.operation)).toEqual(['questions.withdraw']);
      expect(open.message).toEndWith('nu mai primește răspuns: retrageți-o.');
      await c.s.invoke(c.s.owner, 'questions.withdraw', {
        questionId: left,
        reason: 'Fiecare declarație D700 are întrebarea ei.',
      });
      const exit = (await c.listed('D700.micro_exit'))!;
      expect(exit).toMatchObject({ severity: 'block', due: null });
      expect(exit.next[0]).toMatchObject({
        operation: 'questions.ask',
        inputHint: { kind: 'micro.exitDay', params: { year: 2026, from: '2026-07-01' } },
      });
      const asked = await c.s.invoke<{ id: string }>(
        c.s.owner,
        'questions.ask',
        exit.next[0]!.inputHint as Record<string, unknown>,
      );
      await c.answer(c.s.owner, asked.id, {
        date: '2026-09-14',
        evidenceId: (await c.s.evidence('balanta-septembrie.pdf')).id,
      });
      expect(await c.declared()).toEqual([
        'D700.micro_entry 2026 2026-03-31 filed',
        'D700.micro_exit 2026 2026-09-29 due',
      ]);
      await c.filed('D700.micro_exit', '2026-09-20');
      expect(await c.declared()).toEqual([
        'D700.micro_entry 2026 2026-03-31 filed',
        'D700.micro_exit 2026 2026-09-29 filed',
      ]);
    });

    test("the VAT period changed by last year's turnover: declared by 16 January", async () => {
      const c = await payer([['micro', '2025-01-01']], '2026-01-10', ['quarterly', 'monthly']);
      await c.sell({
        number: 'V-2025',
        date: '2025-11-10',
        net: '600000.00',
        tax: '126000.00',
        gross: '726000.00',
      });
      const rows = () => c.declared('D700.vat_');
      expect(await rows()).toEqual(['D700.vat_monthly_turnover 2026 2026-01-16 due']);
      c.setToday('2026-01-12');
      await c.filed('D700.vat_monthly_turnover', '2026-01-12');
      expect(await rows()).toEqual(['D700.vat_monthly_turnover 2026 2026-01-16 filed']);
      // Counted from 2024, by the Code as it read in 2025.
      await c.record('vat.period', 'quarterly', '2024-01-01');
      expect((await c.calendar('2025-01', '2025-12')).filter((row) => /D700/.test(row))).toEqual([
        'D700.vat_quarterly 2025 2025-01-27 overdue',
      ]);

      const back = await payer([['micro', '2026-01-01']], '2026-01-10', ['monthly', 'quarterly']);
      expect(await back.declared('D700.vat_')).toEqual([
        'D700.vat_quarterly_turnover 2026 2026-01-16 due',
      ]);
      expect((await back.listed('D700.vat_quarterly_turnover'))!.message).toStartWith(
        'Declarația de mențiuni (D700): trecerea la TVA trimestrial după scăderea cifrei de afaceri',
      );
    });

    test("last year's VAT period is asked once at the books' first January, and recorded for that year", async () => {
      // As the setup records a company that moves its books here: everything from the first day.
      const from = '2027-01-01';
      const c = await company({
        year: 2027,
        today: '2027-01-08',
        facts: {
          'entity.form': ['srl', from],
          'vat.status': ['normal_vat', from],
          'vat.period': ['monthly', from],
          employer: ['no', from],
          income_tax: ['micro', from],
        },
      });
      const { s } = c;
      const rows = async () =>
        (await c.calendar('2027-01', '2027-06')).filter((row) => row.startsWith('D700.vat_'));
      expect(await rows()).toEqual(['D700.vat_monthly_turnover 2027 2027-01-18 blocked']);
      const about = async () =>
        (await work(s, s.owner)).filter(
          (item) =>
            item.kind === 'closure.need' &&
            (item.details as { fact: string }).fact === 'vat.period/2026',
        );
      const [need, ...more] = await about();
      expect(more).toEqual([]);
      // The step records it for the year asked about, not from the books' first day.
      expect(need!.next.find((step) => step.operation === 'profile.record')?.inputHint).toEqual({
        axis: 'vat.period',
        effectiveFrom: '2026-01-01',
      });
      await c.record('vat.period', 'quarterly', '2026-01-01');
      expect(await rows()).toEqual(['D700.vat_monthly_turnover 2027 2027-01-18 due']);
      expect(await about()).toEqual([]);
    });

    test("an II begun with its books is not asked last year's VAT period; one with an older source is", async () => {
      const from = '2026-01-01';
      const { s, closure } = await company({
        year: 2026,
        today: '2026-01-08',
        facts: {
          'entity.form': ['ii', '2025-06-01'],
          'vat.status': ['normal_vat', from],
          'vat.period': ['monthly', from],
          employer: ['no', from],
        },
      });
      const source = async (name: string, startedOn: string) =>
        s.invoke(s.owner, 'pfa.sources.record', {
          effectiveFrom: startedOn,
          name,
          caen: '7022',
          place: 'Cluj-Napoca',
          county: 'CJ',
          authorization: { number: 'F12/345/2025', date: '2025-05-20' },
          startedOn,
          liberal: false,
          method: 'sistem_real',
          realBasis: 'required',
          evidenceId: (await s.evidence(`${name}.pdf`)).id,
        });
      const asked = async () =>
        (await closure('2026-01', '2026-12')).needs.filter((need) =>
          need.fact.startsWith('vat.period'),
        );
      await source('Consultanta', from);
      expect(await asked()).toEqual([]);
      await source('Traduceri', '2025-06-01');
      expect((await asked()).map((need) => need.fact)).toEqual(['vat.period/2025']);
    });

    test('a value a later-dated one stops: said when it is recorded, and on the worklist until settled', async () => {
      const c = await payer([['micro', '2026-01-01']], '2026-06-10', ['quarterly', 'quarterly']);
      const { s } = c;
      const record = (value: string, effectiveFrom: string) =>
        c.record('payroll.period', value, effectiveFrom) as Promise<{ warning?: string }>;
      const listed = async () =>
        (await work(s, s.owner)).find((item) => item.subject.id === 'payroll.period/2026');
      expect((await record('quarterly', '2026-05-01')).warning).toBeUndefined();
      const { warning } = await record('monthly', '2026-03-01');
      expect(warning).toContain('de la 2026-03-01 se aplică doar până la 2026-05-01');
      const item = (await listed())!;
      expect(item.severity).toBe('block');
      expect(item.message).toContain(warning!);
      // Made to hold from that day too: settled.
      expect((await record('monthly', '2026-05-01')).warning).toBeUndefined();
      expect((await listed())?.message ?? '').not.toContain('se aplică doar până la');
    });

    test('a quarterly VAT payer: the D700 by 25 January, a warning until then while only unrecorded', async () => {
      const c = await payer([['micro', '2026-01-01']], '2026-01-10', ['quarterly', 'quarterly']);
      expect(await c.declared('D700.vat_')).toEqual(['D700.vat_quarterly 2026 2026-01-26 due']);
      c.setToday('2026-01-20');
      await c.filed('D700.vat_quarterly', '2026-01-20');
      expect(await c.declared('D700.vat_')).toEqual(['D700.vat_quarterly 2026 2026-01-26 filed']);

      const unrecorded = await company({
        year: 2026,
        today: '2026-01-10',
        facts: {
          ...scope,
          'vat.status': ['normal_vat', '2020-01-01'],
          'vat.cash': ['no', '2020-01-01'],
        },
      });
      const severity = async (id = 'D700.vat_quarterly|2026') =>
        (await work(unrecorded.s, unrecorded.s.owner)).find((item) => item.subject.id === id);
      expect(await severity()).toMatchObject({ severity: 'warn', due: '2026-01-26' });
      expect(await severity('D300|2026-01')).toMatchObject({ severity: 'warn' });
      unrecorded.setToday('2026-01-27');
      expect(await severity()).toMatchObject({ severity: 'block', due: '2026-01-26' });
    });
  });

  test('the half-year report of a year without its order: a warning in June, naming its own rule', async () => {
    const { s, setToday } = await company({
      year: 2027,
      today: '2027-06-05',
      facts: { ...scope, 'vat.status': ['non_vat', '2020-01-01'] },
    });
    const report = async () =>
      (await work(s, s.owner)).find((item) => item.subject.id === 'SF.halfyear|2027-06')!;
    expect(await report()).toMatchObject({ severity: 'warn' });
    expect((await report()).message).not.toContain('D406');
    expect((await report()).message).toContain('30 iunie');
    setToday('2027-07-01');
    expect(await report()).toMatchObject({ severity: 'block' });
  });
});
