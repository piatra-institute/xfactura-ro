import { afterAll, describe, expect, test } from 'bun:test';
import path from 'node:path';
import { z } from 'zod';
import type { Treatment } from 'xfactura-core/kernel';
import { monthEnd, parseLocalDate, type Month } from 'xfactura-core/time';
import type { ActionView } from '../../source/engine/kernel/actions';
import {
  DukIntegrator,
  type DeclarationValidator,
} from '../../source/engine/adapters/declaration-validator';
import { camt, camtEntry, iban } from './fixtures/bank';
import { invoiceXml, type XmlInput } from './fixtures/invoice';
import { lockTaxPeriod } from './fixtures/locks';
import { pdfDocument, show } from './fixtures/pdf';
import { scenario, type Scenario } from './scenario';

const open: Scenario[] = [];
afterAll(async () => {
  await Promise.all(open.map((s) => s.dispose()));
});

const dist = path.join(import.meta.dir, '../../../..', '.validators/anaf/dist');
const official = DukIntegrator.available(dist) && Bun.which('java') ? test : test.skip;
const cui = '18547290';
const options = {
  declarant: { lastName: 'Popescu', firstName: 'Ana', role: 'Administrator' },
  caen: '6201',
  bank: 'Banca Exemplu',
  account: 'RO49AAAA1B31007593840000',
};
/** Supplied in July, invoiced in September: its VAT, chargeable in July, is deducted then. */
const late: XmlInput = {
  date: '2026-09-05',
  deliveryDate: '2026-07-31',
  net: '1000.00',
  tax: '210.00',
  gross: '1210.00',
};
type Artifact = {
  id: string;
  state: string;
  xmlHash: string;
  steps: { state: string; detail: string | null; evidenceId: string | null }[];
};

/** A purchase whose tax entry deducts 22.00 lei of its 21.00 lei of VAT, which no real treatment
 * books: the return must still refuse it. */
const overDeduction: Treatment<{ reference: string }> = {
  id: 'test.overDeduction',
  version: 1,
  description: 'Achiziție de test cu TVA dedusă peste cea aferentă.',
  summary: 'Test purchase whose tax entry deducts more than its VAT.',
  input: z.object({ reference: z.string() }).strict(),
  agent: true,
  subject: (input) => `test:${input.reference}`,
  plan: () => ({}),
  evaluate: () => {
    const date = parseLocalDate('2026-10-10');
    return {
      effect: {
        schema: 'effect@1',
        date,
        journalClass: 'general',
        journalCode: 'DIVERSE',
        description: 'Achiziție de test',
        lines: [
          { account: '628', side: 'D', bani: 10000n },
          { account: '4426', side: 'D', bani: 2200n },
          { account: '5121', side: 'C', bani: 12200n },
        ],
        openItems: [],
        taxEntries: [
          {
            key: 'vat',
            tax: 'VAT',
            code: 'S-21',
            direction: 'input',
            baseBani: 10000n,
            taxBani: 2100n,
            deductibleBani: 2200n,
            taxPoint: date,
            exigibility: date,
            taxPeriod: '2026-10',
            line: 1,
            ledgerBani: 2200n,
            attributes: {},
          },
        ],
        schedules: [],
        explanation: { summary: 'test' },
      },
      issues: [],
    };
  },
};

async function company(
  validator?: DeclarationValidator,
  year = 2026,
  treatments?: Treatment[],
  clock?: () => number,
) {
  const s = await scenario({
    cui,
    year,
    ...(validator ? { declarationValidator: validator } : {}),
    ...(treatments ? { treatments } : {}),
    ...(clock ? { clock, filesArrive: true } : {}),
  });
  open.push(s);
  await s.invoke(s.owner, 'profile.record', {
    axis: 'vat.status',
    value: 'normal_vat',
    effectiveFrom: '2026-01-01',
    evidenceId: (await s.evidence('certificat.pdf')).id,
  });
  await s.invoke(s.owner, 'sales.seller.record', {
    details: {
      name: 'Exemplu Servicii SRL',
      vatId: `RO${cui}`,
      address: { lines: ['Str. Lungă 10'], city: 'Galați', subdivision: 'RO-GL', country: 'RO' },
    },
  });
  const book = async (
    input: XmlInput,
    account: string,
    deduction?: 'full' | 'none' | 'limited',
  ) => {
    const { id } = await s.invoke<{ id: string }>(s.owner, 'evidence.record', {
      filename: `${input.number}.xml`,
      mediaType: 'application/xml',
      base64: Buffer.from(invoiceXml({ company: cui, ...input })).toString('base64'),
    });
    const document = await s.invoke<{ id: string }>(s.owner, 'invoices.import', { evidenceId: id });
    const proposal = await s.propose('invoices.recognize', {
      documentId: document.id,
      account,
      ...(deduction ? { deduction } : {}),
    });
    // The reviewer confirms what the proposal asks to (a reduced rate, a vehicle's deduction).
    const acknowledge = proposal.issues
      .filter((issue) => issue.severity === 'ack')
      .map((issue) => issue.code);
    return s.post(await s.approve(proposal, s.reviewer, acknowledge));
  };
  const prepare = (period = '2026-10') =>
    s.invoke<Artifact>(s.owner, 'declarations.prepare', { kind: 'D300', period, options });
  return { s, book, prepare };
}

const rows = (artifact: Artifact) =>
  (JSON.parse(artifact.steps[0]!.detail!) as { rows: Record<string, number> }).rows;

/** The rows the prepared XML writes, the computed totals among them. */
const written = async (s: Scenario, artifact: Artifact) =>
  Object.fromEntries(
    [
      ...(await s.objects.get(s.company.id, artifact.xmlHash))
        .toString()
        .matchAll(/ (R\d+(?:_\d+)+)="(-?\d+)"/g),
    ].map(([, element, value]) => [element, Number(value)]),
  );

describe('D300 from the books', () => {
  test('collected VAT by rate, purchases with all their VAT, and the VAT deducted, in whole lei', async () => {
    const { book, prepare } = await company();
    await book(
      { number: 'V-1', direction: 'sale', net: '1000.40', tax: '210.08', gross: '1210.48' },
      '704',
    );
    await book({ number: 'F-1', net: '500.00', tax: '105.00', gross: '605.00' }, '628');
    await book({ number: 'F-2', net: '100.00', tax: '21.00', gross: '121.00' }, '623', 'none');
    const prepared = await prepare();
    expect(prepared.state).toBe('prepared');
    expect(rows(prepared)).toEqual({ R9_1: 1000, R9_2: 210, R22_1: 600, R22_2: 126, R28_2: 105 });
  });

  test('rd. 31 sums the deduction of each row of rd. 30 rounded as that row: rounding alone never takes it above rd. 30', async () => {
    const { s, book, prepare } = await company();
    // 10.40 lei of VAT on rd. 24 and 5.40 lei on rd. 25, both deducted: 10 + 5 lei, where the
    // 15.80 lei deducted rounded once would be 16.
    await book({ number: 'F-21', net: '49.52', tax: '10.40', gross: '59.92' }, '628');
    await book({ number: 'F-11', rate: '11', net: '49.09', tax: '5.40', gross: '54.49' }, '628');
    const prepared = await prepare();
    expect(prepared.state).toBe('prepared');
    expect(rows(prepared)).toEqual({ R22_1: 50, R22_2: 10, R23_1: 49, R23_2: 5, R28_2: 15 });
    expect(await written(s, prepared)).toMatchObject({ R27_2: 15, R28_2: 15 });
  });

  test("a vehicle's half deduction: rd. 31 holds its row's deducted share rounded, plus the other rows'", async () => {
    const { s, book, prepare } = await company();
    // rd. 24: fuel for a car not used only for the business, 5.20 of its 10.40 lei deducted
    // (art. 298), and 2.10 lei deducted in full: 7.30 lei deducted on the row, 7 lei; rd. 25: 5.40
    // lei, 5 lei. The 12.70 lei deducted rounded once would be 13.
    await book({ number: 'F-CAR', net: '49.52', tax: '10.40', gross: '59.92' }, '6022', 'limited');
    await book({ number: 'F-21', net: '10.00', tax: '2.10', gross: '12.10' }, '628');
    await book({ number: 'F-11', rate: '11', net: '49.09', tax: '5.40', gross: '54.49' }, '628');
    const prepared = await prepare();
    expect(rows(prepared)).toEqual({ R22_1: 60, R22_2: 13, R23_1: 49, R23_2: 5, R28_2: 12 });
    expect(await written(s, prepared)).toMatchObject({ R27_2: 18, R28_2: 12 });
  });

  test('a purchase of July invoiced in September is booked once July is declared, on rd. 33 of September', async () => {
    const { s, book, prepare } = await company();
    await lockTaxPeriod(s.db, s.company.id, s.owner.actorId, 'VAT', '2026-07');
    await book({ ...late, number: 'F-LATE' }, '628');
    // The purchase journal lists it in the period it is deducted in, with its tax point.
    const journal = await s.invoke<{ rows: { taxPeriod: string; exigibility: string }[] }>(
      s.owner,
      'vat.journal',
      { direction: 'input', from: '2026-07', to: '2026-09' },
    );
    expect(journal.rows).toMatchObject([{ exigibility: '2026-07-31', taxPeriod: '2026-09' }]);
    // Beside it a purchase of September (rd. 24) and a late one for a car, half of whose VAT is
    // deducted; a late one deducting nothing has no deduction to regularize.
    await book({ number: 'F-SEP', date: '2026-09-10' }, '628');
    await book({ ...late, number: 'F-CAR' }, '6022', 'limited');
    await book({ ...late, number: 'F-NONE' }, '623', 'none');
    const prepared = await prepare('2026-09');
    expect(rows(prepared)).toEqual({ R22_1: 100, R22_2: 21, R28_2: 21, R30_1: 2000, R30_2: 315 });
    // The VAT of rd. 33 is deducted beside rd. 31 (rd. 35).
    expect(await written(s, prepared)).toMatchObject({ R28_2: 21, R30_2: 315, R32_2: 336 });
  });

  test('an entry deducting more than its VAT is still refused (D300_DEDUCTED)', async () => {
    const { s, prepare } = await company(undefined, 2026, [overDeduction]);
    await s.book('test.overDeduction', { reference: 'F-OVER' });
    expect((await s.refused(prepare()))?.code).toBe('D300_DEDUCTED');
  });

  test('a balance of exactly 5,000 lei is carried forward, one above it is asked about', async () => {
    for (const [net, tax, gross, asked] of [
      ['23809.52', '5000.00', '28809.52', false],
      ['23814.29', '5001.00', '28815.29', true],
    ] as const) {
      const { s, book } = await company();
      await book({ number: 'F-5000', date: '2026-09-10', net, tax, gross }, '628');
      const prepared = s.invoke<Artifact>(s.owner, 'declarations.prepare', {
        kind: 'D300',
        period: '2026-09',
        options,
      });
      if (asked) expect((await s.refused(prepared))?.code).toBe('VAT_REFUND_CHOICE');
      else expect(await written(s, await prepared)).toMatchObject({ R42_2: 5000 });
    }
  });

  test("carries the previous return's negative balance unless a refund was requested", async () => {
    const accept: DeclarationValidator = {
      id: 'validator de test',
      validate: async () => ({ ok: true, messages: [] }),
      pdf: async () => ({ ok: false, messages: [] }),
    };
    for (const refundRequested of [false, true]) {
      const { s, book } = await company(accept);
      await book(
        { number: 'F-5', date: '2026-09-10', net: '30000.00', tax: '6300.00', gross: '36300.00' },
        '628',
      );
      const september = await s.invoke<Artifact>(s.owner, 'declarations.prepare', {
        kind: 'D300',
        period: '2026-09',
        options: { ...options, refundRequested },
      });
      const request = await s.invoke<ActionView>(s.owner, 'declarations.authorize.request', {
        artifactId: september.id,
      });
      await s.invoke(s.reviewer, 'actions.approve', {
        id: request.id,
        previewHash: request.previewHash,
      });
      await s.invoke(s.reviewer, 'actions.execute', { id: request.id });
      await book({ number: 'V-5', direction: 'sale', date: '2026-10-05' }, '704');
      // October carries September's 6,300 lei unless refunded: carrying it forward is the
      // company's choice (art. 303 alin. (7)).
      const october = await s.invoke<Artifact>(s.owner, 'declarations.prepare', {
        kind: 'D300',
        period: '2026-10',
        options: { ...options, refundRequested: false },
      });
      if (refundRequested) expect(rows(october).R38_2).toBeUndefined();
      else expect(rows(october).R38_2).toBe(6300);
      expect(
        (
          await s.refused(
            s.invoke(s.owner, 'declarations.prepare', {
              kind: 'D300',
              period: '2026-10',
              options: { ...options, previous: { negative: 5 } },
            }),
          )
        )?.code,
      ).toBe('PREVIOUS_KNOWN');
    }
  });

  describe('a payment facility or insolvency (OPANAF 174/2026, rd. 38 and rd. 41)', () => {
    type Problem = { code: string; message: string; details?: { question?: unknown } };
    type Facts = [value: string, from: string][];
    const accept: DeclarationValidator = {
      id: 'validator de test',
      validate: async () => ({ ok: true, messages: [] }),
      pdf: async () => ({ ok: false, messages: [] }),
    };
    const reason = 'Conform tabelului definitiv al creanțelor.';
    const summary = (artifact: Artifact) =>
      JSON.parse(artifact.steps[0]!.detail!) as {
        facility?: Record<string, string>;
        notices?: Problem[];
      };
    const steps = (s: Scenario) => {
      const record = async (facts: Facts) => {
        for (const [value, effectiveFrom] of facts)
          await s.invoke(s.owner, 'profile.record', {
            axis: 'tax.facilities',
            value,
            effectiveFrom,
            evidenceId: (await s.evidence('hotarare.pdf')).id,
          });
      };
      const problemsOf = async (prepared: Promise<Artifact>) => {
        const refusal = await s.refused(prepared);
        const details = refusal?.details as { problems?: Problem[] } | Problem[] | undefined;
        return Array.isArray(details) ? details : (details?.problems ?? []);
      };
      const answer = async (question: unknown, value: object) => {
        const asked = await s.invoke<{ id: string }>(s.owner, 'questions.ask', question);
        return s.invoke(s.owner, 'questions.answer', { questionId: asked.id, value });
      };
      const request = (artifact: Artifact) =>
        s.invoke<ActionView & { preview: { findings: Problem[]; notices?: Problem[] } }>(
          s.owner,
          'declarations.authorize.request',
          { artifactId: artifact.id },
        );
      const authorize = async (artifact: Artifact) => {
        const { id, previewHash } = await request(artifact);
        await s.invoke(s.reviewer, 'actions.approve', { id, previewHash });
        await s.invoke(s.reviewer, 'actions.execute', { id });
      };
      return { record, problemsOf, answer, request, authorize };
    };

    /** A company whose return for September left one balance, before October's. */
    const carrying = async (
      facts: Facts,
      { unpaid = 0, negative = 0 }: { unpaid?: number; negative?: number },
    ) => {
      const { s, book, record, problemsOf, answer, request, authorize, ...books } =
        await declaring();
      await books.month('2026-09', unpaid || negative, unpaid ? 'sale' : 'purchase');
      await authorize(await books.prepare('2026-09'));
      await book({ number: 'V-9', direction: 'sale', date: '2026-10-05' }, '704');
      await record(facts);
      const prepare = () => books.prepare('2026-10');
      return {
        s,
        record,
        request,
        authorize,
        prepare,
        problems: () => problemsOf(prepare()),
        answer: (problem: Problem, value: object) => answer(problem.details!.question, value),
      };
    };

    /** A company whose returns are all its own: a month's VAT booked, settled and declared. */
    const declaring = async () => {
      const { s, book } = await company(accept);
      const { id: authorityId } = await s.invoke<{ id: string }>(s.owner, 'parties.create', {
        kind: 'ro_public_institution',
        country: 'RO',
        name: 'ANAF',
      });
      const month = async (
        period: string,
        tax: number,
        direction: 'sale' | 'purchase' = 'sale',
        offsetCarried = false,
      ) => {
        const net = (tax * 100) / 21;
        await book(
          {
            number: `${direction}-${period}`,
            direction,
            date: `${period}-10`,
            net: net.toFixed(2),
            tax: tax.toFixed(2),
            gross: (net + tax).toFixed(2),
          },
          direction === 'sale' ? '704' : '628',
        );
        await settle(period, offsetCarried);
      };
      const settlement = async (period: string, offsetCarried: boolean, round: number) => ({
        period,
        round,
        date: monthEnd(period as Month),
        authorityId,
        evidenceId: (await s.evidence('decont.pdf')).id,
        ...(offsetCarried ? { offsetCarried } : {}),
      });
      /** What a settlement that offsets the balance carried says before it is booked. */
      const offsetIssues = async (period: string, round = 1) =>
        (await s.propose('vat.settle', await settlement(period, true, round))).issues;
      const settle = async (period: string, offsetCarried: boolean, round = 1) =>
        s.book('vat.settle', await settlement(period, offsetCarried, round));
      const prepare = (period: string) =>
        s.invoke<Artifact>(s.owner, 'declarations.prepare', {
          kind: 'D300',
          period,
          options: { ...options, refundRequested: false },
        });
      /** Pays VAT to the state from the bank, on a day of 2026. */
      const pay = async (amount: number, date: string) => {
        const { id } = await s.invoke<{ id: string }>(s.owner, 'evidence.record', {
          filename: 'extras.xml',
          mediaType: 'application/xml',
          base64: Buffer.from(
            camt({
              opening: '5000.00',
              closing: (5000 - amount).toFixed(2),
              from: `${date.slice(0, 7)}-01`,
              to: monthEnd(date.slice(0, 7) as Month),
              entries: camtEntry({ amount: amount.toFixed(2), bankRef: 'TVA', date, text: 'TVA' }),
            }),
          ).toString('base64'),
        });
        await s.invoke(s.owner, 'treasury.createAccount', {
          kind: 'bank',
          name: 'Cont curent',
          iban,
          currency: 'RON',
          ledgerAccount: '5121',
          openedOn: s.year.from,
        });
        await s.invoke(s.owner, 'bank.import', { evidenceId: id, financialYearId: s.year.id });
        const [movement] = await s.list<{ id: string }>(s.owner, 'bank.movements');
        await s.book('tax.pay', { movementId: movement!.id, authorityId, to: 'vat' });
      };
      /** A sale of 100.00 + 21.00 lei, not settled. */
      const sale = (number: string, date: string) =>
        book(
          { number, direction: 'sale', date, net: '100.00', tax: '21.00', gross: '121.00' },
          '704',
        );
      return { s, book, sale, ...steps(s), month, prepare, pay, settle, offsetIssues };
    };

    test('the negative balance is not carried into the period insolvency was opened in', async () => {
      const b = await carrying([['insolvency', '2026-10-12']], { negative: 6300 });
      const [problem, ...rest] = await b.problems();
      expect(rest).toEqual([]);
      expect(problem).toMatchObject({
        code: 'VAT_CARRIED_FACILITY',
        details: {
          question: {
            kind: 'vat.carried',
            subject: { kind: 'vatPeriod', id: '2026-10' },
            params: { facility: 'insolvency', since: '2026-10-12', negative: '6300' },
          },
        },
      });
      expect(problem!.message).toContain('prin corectarea decontului precedent');
      // What a person reads names the day as they write it, and no operation.
      expect(problem!.message).toContain('12.10.2026');
      expect(problem!.message).not.toMatch(/questions\.ask|vat\.carried/);
      expect(await b.s.refused(b.answer(problem!, { negative: '6301', reason }))).toBeDefined();
      await b.answer(problem!, { negative: '0', reason });
      const prepared = await b.prepare();
      expect(rows(prepared).R38_2 ?? 0).toBe(0);
      expect(summary(prepared).facility).toEqual({
        facility: 'insolvency',
        since: '2026-10-12',
        negative: '0',
        negativeLeftOut: '6300',
        reason,
      });
    });

    test('unpaid VAT waits for the part a facility covers, whenever approved before the filing', async () => {
      for (const [value, since] of [
        ['rescheduling', '2026-09-20'],
        ['deferral', '2026-11-10'],
        // Prepared months later: the day of the filing decides, not the period.
        ['rescheduling', '2026-12-01'],
      ] as const) {
        const b = await carrying([[value, since]], { unpaid: 900 });
        const [problem] = await b.problems();
        expect(problem?.code).toBe('VAT_CARRIED_FACILITY');
        expect(problem!.message).toContain('după aprobarea înlesnirii');
        await b.answer(problem!, { unpaid: '150', reason });
        const prepared = await b.prepare();
        expect(rows(prepared).R35_2).toBe(150);
        expect(summary(prepared).facility).toMatchObject({ unpaid: '150', leftOut: '750' });
      }
    });

    test('the approver reads what a person stated and why', async () => {
      const b = await carrying([['rescheduling', '2026-09-20']], { unpaid: 900 });
      const [problem] = await b.problems();
      await b.answer(problem!, { unpaid: '150', reason });
      const { preview } = await b.request(await b.prepare());
      const notice = preview.notices!.find((item) => item.code === 'VAT_CARRIED_STATED');
      expect(notice!.message).toContain('150 lei');
      expect(notice!.message).toContain('750 lei');
      expect(notice!.message).toContain('eșalonare');
      expect(notice!.message).toContain(reason);
    });

    test('an answer changed after the return was prepared makes it stale', async () => {
      const b = await carrying([['rescheduling', '2026-09-20']], { unpaid: 900 });
      const [problem] = await b.problems();
      await b.answer(problem!, { unpaid: '150', reason });
      const prepared = await b.prepare();
      expect((await b.request(prepared)).preview.findings).toEqual([]);
      await b.answer(problem!, { unpaid: '300', reason });
      expect((await b.request(prepared)).preview.findings).toMatchObject([{ code: 'STALE' }]);
      expect(rows(await b.prepare()).R35_2).toBe(300);
    });

    test('in insolvency the day of the entry in the creditors’ table is asked with the figure', async () => {
      for (const proceedings of ['insolvency', 'restructuring']) {
        const b = await carrying([[proceedings, '2026-08-03']], { unpaid: 900 });
        const [problem] = await b.problems();
        expect(problem!.message).toContain('masa credală');
        const refused = async (value: object) =>
          (await b.s.refused(b.answer(problem!, { unpaid: '0', reason, ...value }))) !== undefined;
        // A part left out without the day the authority was entered is refused, and a day before
        // the proceedings began or still to come.
        expect(await refused({})).toBe(true);
        expect(await refused({ enteredOn: '2026-08-02' })).toBe(true);
        expect(await refused({ enteredOn: '2999-01-01' })).toBe(true);
        await b.answer(problem!, { unpaid: '0', enteredOn: '2026-10-02', reason });
        expect(rows(await b.prepare()).R35_2 ?? 0).toBe(0);
      }
    });

    test('state aid to repay does not hide the insolvency recorded before it', async () => {
      const b = await carrying(
        [
          ['insolvency', '2026-08-03'],
          ['state_aid', '2026-09-01'],
        ],
        { unpaid: 900 },
      );
      expect(await b.problems()).toMatchObject([
        { details: { question: { params: { facility: 'insolvency', since: '2026-08-03' } } } },
      ]);
    });

    test('the state is told as begun, true also once it ended', async () => {
      const b = await carrying(
        [
          ['rescheduling', '2026-09-20'],
          ['none', '2026-11-15'],
        ],
        { unpaid: 900 },
      );
      const [problem] = await b.problems();
      expect(problem!.message).toContain('20.09.2026');
      expect(problem!.message).not.toContain('Compania este');
    });

    test('unpaid VAT carried while nobody said whether there is a facility is noticed, not refused', async () => {
      const b = await carrying([], { unpaid: 900 });
      const prepared = await b.prepare();
      expect(rows(prepared).R35_2).toBe(900);
      expect(summary(prepared).notices?.map((item) => item.code)).toEqual(['VAT_FACILITY_UNKNOWN']);
      expect((await b.request(prepared)).preview.findings).toEqual([]);
      await b.record([['none', '2026-01-01']]);
      expect(summary(await b.prepare()).notices ?? []).toEqual([]);
    });

    test('nothing is asked without a state that bears on the balance', async () => {
      const cases: [facts: Facts, previous: { unpaid?: number; negative?: number }][] = [
        [[['none', '2026-01-01']], { unpaid: 900 }],
        [[['state_aid', '2026-01-01']], { unpaid: 900 }],
        // Ended before the period: the returns filed while it lasted were the ones to ask.
        [
          [
            ['rescheduling', '2026-02-01'],
            ['none', '2026-09-15'],
          ],
          { unpaid: 900 },
        ],
        // Insolvency opened before the period, or a facility: the negative balance is carried.
        [[['insolvency', '2026-08-03']], { negative: 700 }],
        [[['rescheduling', '2026-10-03']], { negative: 700 }],
      ];
      for (const [facts, previous] of cases) {
        const { prepare } = await carrying(facts, previous);
        const { R35_2 = 0, R38_2 = 0 } = rows(await prepare());
        expect([R35_2, R38_2]).toEqual([previous.unpaid ?? 0, previous.negative ?? 0]);
      }
    });

    test('only the first return filed after the approval asks', async () => {
      const b = await declaring();
      await b.month('2026-08', 840);
      await b.authorize(await b.prepare('2026-08'));
      await b.record([['rescheduling', '2026-10-01']]);
      await b.month('2026-09', 210);
      const [problem] = await b.problemsOf(b.prepare('2026-09'));
      expect(problem).toMatchObject({ details: { question: { params: { unpaid: '840' } } } });
      await b.answer(problem!.details!.question, { unpaid: '0', reason });
      const september = await b.prepare('2026-09');
      // Preparing the same return again reads the same answer.
      expect(rows(await b.prepare('2026-09')).R35_2 ?? 0).toBe(0);
      await b.authorize(september);
      // Nor does its own authorization settle the question for the return that corrects it.
      expect(rows(await b.prepare('2026-09')).R35_2 ?? 0).toBe(0);
      await b.month('2026-10', 21);
      expect(rows(await b.prepare('2026-10')).R35_2).toBe(210);
    });

    test('in insolvency every return asks until the authority’s entry in the table is stated', async () => {
      const b = await declaring();
      await b.month('2026-08', 840);
      await b.authorize(await b.prepare('2026-08'));
      await b.record([['insolvency', '2026-09-05']]);
      await b.month('2026-09', 210);
      const [first] = await b.problemsOf(b.prepare('2026-09'));
      await b.answer(first!.details!.question, { unpaid: '840', reason });
      await b.authorize(await b.prepare('2026-09'));
      await b.month('2026-10', 21);
      const [second] = await b.problemsOf(b.prepare('2026-10'));
      expect(second).toMatchObject({ details: { question: { params: { unpaid: '1050' } } } });
      await b.answer(second!.details!.question, { unpaid: '210', enteredOn: '2026-10-20', reason });
      await b.authorize(await b.prepare('2026-10'));
      await b.month('2026-11', 21);
      await b.prepare('2026-11');
    });

    test('insolvency recorded after its period’s return carried the negative balance: that return is corrected', async () => {
      const b = await declaring();
      await b.month('2026-08', 630, 'purchase');
      await b.authorize(await b.prepare('2026-08'));
      await b.month('2026-09', 21);
      const september = await b.prepare('2026-09');
      expect(rows(september).R38_2).toBe(630);
      await b.authorize(september);
      await b.record([['insolvency', '2026-09-05']]);
      await b.month('2026-10', 21);
      const [problem] = await b.problemsOf(b.prepare('2026-10'));
      expect(problem).toMatchObject({ code: 'VAT_CARRIED_INSOLVENCY' });
      expect(problem!.message).toContain('630 lei');
      const reopen = await b.s.invoke<ActionView>(b.s.owner, 'declarations.reopen.request', {
        artifactId: september.id,
        reason: 'Soldul negativ nu se prelua',
      });
      await b.s.invoke(b.s.reviewer, 'actions.approve', {
        id: reopen.id,
        previewHash: reopen.previewHash,
      });
      await b.s.invoke(b.s.reviewer, 'actions.execute', { id: reopen.id });
      // The return of the opening period asks, and once it stands corrected the next one goes on.
      const [question] = await b.problemsOf(b.prepare('2026-09'));
      await b.answer(question!.details!.question, { negative: '0', reason });
      const corrected = await b.s.invoke<Artifact>(b.s.owner, 'declarations.prepare', {
        kind: 'D300',
        period: '2026-09',
        options: { ...options, refundRequested: false },
        supersedesId: september.id,
      });
      await b.authorize(corrected);
      // September now owes its own 21 lei, whose part in the creditors' table October asks.
      const [left, ...rest] = await b.problemsOf(b.prepare('2026-10'));
      expect([left!.code, rest]).toEqual(['VAT_CARRIED_FACILITY', []]);
      await b.answer(left!.details!.question, { unpaid: '21', reason });
      expect(rows(await b.prepare('2026-10')).R38_2 ?? 0).toBe(0);
    });

    /** A return a person records as filed outside the engine. */
    const filedOutside = async (
      b: Awaited<ReturnType<typeof declaring>>,
      period: string,
      balances: { payable: number; negative: number },
      { booksComplete = true, submittedOn = '2026-12-01' } = {},
    ) =>
      b.answer(
        {
          kind: 'obligation.filed',
          subject: { kind: 'obligation', id: `D300/${period}` },
          params: { kind: 'D300', period },
        },
        {
          registrationNumber: 'INTERNT-9',
          submittedOn,
          evidenceId: (await b.s.evidence('recipisa.pdf')).id,
          refundRequested: false,
          booksComplete,
          ...balances,
        },
      );

    test('the same return already filed is not replaced: the approver is told while a balance is carried', async () => {
      const b = await declaring();
      await b.month('2026-08', 630, 'purchase');
      await b.authorize(await b.prepare('2026-08'));
      await b.month('2026-09', 21);
      await b.authorize(await b.prepare('2026-09'));
      await filedOutside(b, '2026-09', { payable: 0, negative: 609 });
      await b.record([['insolvency', '2026-09-05']]);
      const told = async (period: string) =>
        (summary(await b.prepare(period)).notices ?? []).find(
          (item) => item.code === 'VAT_CARRIED_INSOLVENCY',
        );
      await b.month('2026-10', 609);
      const notice = await told('2026-10');
      expect(notice!.message).toContain(
        'Rambursarea soldului se cere prin corectarea decontului perioadei dinaintea deschiderii procedurii (OPANAF nr. 174/2026, rd. 41).',
      );
      expect(notice!.message).toContain('Codul de procedură fiscală, art. 105 alin. (4)');
      expect(notice!.message).not.toContain('erorii materiale');
      await b.authorize(await b.prepare('2026-10'));
      // The balance is used up: nothing of it is left on rd. 41.
      await b.month('2026-11', 21);
      expect(await told('2026-11')).toBeUndefined();
    });

    test('an answer in a return ANAF holds otherwise, filed outside, does not settle the question', async () => {
      const b = await declaring();
      await b.month('2026-01', 840);
      await b.authorize(await b.prepare('2026-01'));
      await b.record([['rescheduling', '2026-03-01']]);
      await b.month('2026-02', 210);
      const [problem] = await b.problemsOf(b.prepare('2026-02'));
      await b.answer(problem!.details!.question, { unpaid: '0', reason });
      await b.authorize(await b.prepare('2026-02'));
      await filedOutside(b, '2026-02', { payable: 1050, negative: 0 });
      await b.month('2026-03', 21);
      expect(await b.problemsOf(b.prepare('2026-03'))).toMatchObject([
        { details: { question: { params: { facility: 'rescheduling', unpaid: '1050' } } } },
      ]);
    });

    test('all carried on a return of before the approval does not settle the first one after it', async () => {
      const b = await declaring();
      await b.month('2026-01', 840);
      await b.authorize(await b.prepare('2026-01'));
      await b.record([['rescheduling', '2026-06-01']]);
      await b.month('2026-02', 210);
      const [problem] = await b.problemsOf(b.prepare('2026-02'));
      await b.answer(problem!.details!.question, { unpaid: '840', reason });
      await b.authorize(await b.prepare('2026-02'));
      await b.month('2026-03', 21);
      expect(await b.problemsOf(b.prepare('2026-03'))).toMatchObject([
        { details: { question: { params: { facility: 'rescheduling', unpaid: '1050' } } } },
      ]);
    });

    test('the same answer given again leaves the return as it was', async () => {
      const b = await carrying([['rescheduling', '2026-09-20']], { unpaid: 900 });
      const [problem] = await b.problems();
      await b.answer(problem!, { unpaid: '150', reason });
      const prepared = await b.prepare();
      await b.answer(problem!, { unpaid: '150', reason });
      expect((await b.request(prepared)).preview.findings).toEqual([]);
    });

    test('in a restructuring the negative balance waits for the day of the confirmation (CPF art. 167 alin. (13))', async () => {
      for (const [value, carriedOver] of [
        [{}, 700],
        [{ confirmedOn: '2026-10-01' }, 0],
        [{ confirmedOn: '2026-10-31' }, 0],
        [{ confirmedOn: '2026-09-30' }, 700],
        [{ confirmedOn: '2026-11-01' }, 700],
      ] as const) {
        const b = await carrying([['restructuring', '2026-08-03']], { negative: 700 });
        const [problem, ...rest] = await b.problems();
        expect(rest).toEqual([]);
        expect(problem).toMatchObject({
          code: 'VAT_CARRIED_FACILITY',
          details: {
            question: {
              params: { facility: 'restructuring', since: '2026-08-03', negative: '700' },
            },
          },
        });
        expect(problem!.message).toContain('art. 167 alin. (13)');
        expect(problem!.message).not.toContain('OPANAF');
        for (const confirmedOn of ['2026-08-02', '2999-01-01'])
          expect(await b.s.refused(b.answer(problem!, { confirmedOn, reason }))).toBeDefined();
        await b.answer(problem!, { ...value, reason });
        const prepared = await b.prepare();
        expect(rows(prepared).R38_2 ?? 0).toBe(carriedOver);
        expect(summary(prepared).facility).toMatchObject({
          negative: String(carriedOver),
          ...value,
        });
      }
    });

    test('a restructuring asks in every period until a return names the day of the confirmation', async () => {
      const b = await declaring();
      await b.month('2026-08', 630, 'purchase');
      await b.authorize(await b.prepare('2026-08'));
      await b.record([['restructuring', '2026-08-10']]);
      await b.month('2026-09', 21);
      const [first] = await b.problemsOf(b.prepare('2026-09'));
      await b.answer(first!.details!.question, { reason });
      const september = await b.prepare('2026-09');
      expect(rows(september).R38_2).toBe(630);
      await b.authorize(september);
      await b.month('2026-10', 21);
      const [second] = await b.problemsOf(b.prepare('2026-10'));
      expect(second).toMatchObject({ details: { question: { params: { negative: '609' } } } });
      // Confirmed in September after all: that return is the one to correct.
      await b.answer(second!.details!.question, { confirmedOn: '2026-09-15', reason });
      const [late] = await b.problemsOf(b.prepare('2026-10'));
      expect(late).toMatchObject({ code: 'VAT_CARRIED_RESTRUCTURING' });
      expect(late!.message).toContain('630 lei');
      // Confirmed in August, whose return carried nothing in: settled for the returns after it.
      await b.answer(second!.details!.question, { confirmedOn: '2026-08-20', reason });
      const october = await b.prepare('2026-10');
      expect(rows(october).R38_2).toBe(609);
      await b.authorize(october);
      await b.month('2026-11', 21);
      expect(rows(await b.prepare('2026-11')).R38_2).toBe(588);
    });

    test('before 8 August 2026 a restructuring asks nothing of the negative balance', async () => {
      const b = await declaring();
      await b.month('2026-06', 630, 'purchase');
      await b.authorize(await b.prepare('2026-06'));
      await b.record([['restructuring', '2026-05-10']]);
      await b.month('2026-07', 21);
      const july = await b.prepare('2026-07');
      expect(rows(july).R38_2).toBe(630);
      await b.authorize(july);
      await b.month('2026-08', 21);
      expect(await b.problemsOf(b.prepare('2026-08'))).toMatchObject([
        { details: { question: { params: { facility: 'restructuring', negative: '609' } } } },
      ]);
    });

    // The debt a facility covers and later payments of it: the VAT payable of January is 840 lei,
    // rescheduled and left out of February's return, whose own VAT payable is 210 lei.
    const rescheduled = async () => {
      const b = await declaring();
      await b.month('2026-01', 840);
      const january = await b.prepare('2026-01');
      await b.authorize(january);
      await b.record([['rescheduling', '2026-02-10']]);
      await b.month('2026-02', 210);
      const [problem] = await b.problemsOf(b.prepare('2026-02'));
      await b.answer(problem!.details!.question, { unpaid: '0', reason });
      const february = await b.prepare('2026-02');
      await b.authorize(february);
      return { ...b, january, february };
    };
    const closes = (artifact: Artifact) =>
      (
        JSON.parse(artifact.steps[0]!.detail!) as {
          balances: { R41_2: number; R42_2: number };
        }
      ).balances;

    test('the debt left out is owed in the books and not on the return that leaves it out', async () => {
      const { january, february } = await rescheduled();
      expect([rows(january).R35_2 ?? 0, closes(january)]).toEqual([0, { R41_2: 840, R42_2: 0 }]);
      expect([rows(february).R35_2, closes(february)]).toEqual([0, { R41_2: 210, R42_2: 0 }]);
      expect(summary(february).facility).toMatchObject({ unpaid: '0', leftOut: '840' });
      expect(summary(february).notices?.map((item) => item.code)).toEqual(['VAT_CARRIED_STATED']);
    });

    test('a later payment extinguishes the debt left out first, and rd. 38 by what is above it', async () => {
      for (const [paid, unpaid] of [
        [100, 210],
        [840, 210],
        [900, 150],
      ] as const) {
        const b = await rescheduled();
        // `tax.pay` books no payment while the facility lasts.
        await b.record([['none', '2026-03-15']]);
        await b.pay(paid, '2026-03-20');
        await b.month('2026-03', 21);
        const march = await b.prepare('2026-03');
        expect([paid, rows(march).R35_2]).toEqual([paid, unpaid]);
        expect(closes(march).R41_2).toBe(unpaid + 21);
        await b.authorize(march);
        // April has March's balance, with nothing of January's.
        await b.month('2026-04', 42);
        expect(rows(await b.prepare('2026-04')).R35_2).toBe(unpaid + 21);
      }
    });

    test('a second sum left out is only the new one, and both stay owed in the books', async () => {
      const b = await rescheduled();
      await b.record([['rescheduling', '2026-03-05']]);
      await b.month('2026-03', 21);
      const [problem] = await b.problemsOf(b.prepare('2026-03'));
      expect(problem).toMatchObject({ details: { question: { params: { unpaid: '210' } } } });
      await b.answer(problem!.details!.question, { unpaid: '10', reason });
      const march = await b.prepare('2026-03');
      expect(summary(march).facility).toMatchObject({ unpaid: '10', leftOut: '200' });
      await b.authorize(march);
      await b.month('2026-04', 42);
      const april = await b.prepare('2026-04');
      expect([rows(april).R35_2, closes(april).R41_2]).toEqual([31, 73]);
    });

    test('the negative balance left out stays to recover in the books, in no later return', async () => {
      for (const [facts, value] of [
        [[['insolvency', '2026-09-05']], { negative: '0' }],
        [[['restructuring', '2026-08-20']], { confirmedOn: '2026-09-10' }],
      ] as [Facts, object][]) {
        const b = await declaring();
        await b.month('2026-08', 630, 'purchase');
        await b.authorize(await b.prepare('2026-08'));
        await b.record(facts);
        await b.month('2026-09', 21);
        const [problem] = await b.problemsOf(b.prepare('2026-09'));
        await b.answer(problem!.details!.question, { ...value, reason });
        const september = await b.prepare('2026-09');
        expect([rows(september).R38_2, closes(september)]).toEqual([0, { R41_2: 21, R42_2: 0 }]);
        expect(summary(september).facility).toMatchObject({ negativeLeftOut: '630' });
        await b.authorize(september);
        await b.record([['none', '2026-10-15']]);
        await b.pay(21, '2026-10-20');
        await b.month('2026-10', 42, 'purchase');
        const october = await b.prepare('2026-10');
        expect([rows(october).R38_2 ?? 0, closes(october)]).toEqual([0, { R41_2: 0, R42_2: 42 }]);
      }
    });

    test('once the previous return is corrected to ask for the refund, that request covers the sum left out', async () => {
      const b = await declaring();
      await b.month('2026-08', 6300, 'purchase');
      const august = await b.prepare('2026-08');
      await b.authorize(august);
      await b.record([['insolvency', '2026-09-05']]);
      await b.month('2026-09', 21);
      const [problem] = await b.problemsOf(b.prepare('2026-09'));
      await b.answer(problem!.details!.question, { negative: '0', reason });
      const september = await b.prepare('2026-09');
      await b.authorize(september);
      const reopen = await b.s.invoke<ActionView>(b.s.owner, 'declarations.reopen.request', {
        artifactId: august.id,
        reason: 'Se cere rambursarea soldului negativ',
      });
      await b.s.invoke(b.s.reviewer, 'actions.approve', {
        id: reopen.id,
        previewHash: reopen.previewHash,
      });
      await b.s.invoke(b.s.reviewer, 'actions.execute', { id: reopen.id });
      await b.authorize(
        await b.s.invoke<Artifact>(b.s.owner, 'declarations.prepare', {
          kind: 'D300',
          period: '2026-08',
          options: { ...options, refundRequested: true },
          supersedesId: august.id,
        }),
      );
      await b.record([['none', '2026-10-01']]);
      await b.month('2026-10', 42);
      const october = await b.prepare('2026-10');
      expect([rows(october).R35_2, rows(october).R38_2 ?? 0, closes(october).R41_2]).toEqual([
        21, 0, 63,
      ]);
    });

    test('the settlement of a period whose return carries no negative balance offsets none', async () => {
      for (const [facts, value, reasonText] of [
        [[['insolvency', '2026-09-05']], { negative: '0' }, 'insolvența s-a deschis la 05.09.2026'],
        [[['restructuring', '2026-08-20']], { confirmedOn: '2026-09-10' }, 'art. 167 alin. (13)'],
      ] as [Facts, object, string][]) {
        const b = await declaring();
        await b.month('2026-08', 630, 'purchase');
        await b.authorize(await b.prepare('2026-08'));
        await b.record(facts);
        await b.month('2026-09', 21);
        const [problem] = await b.problemsOf(b.prepare('2026-09'));
        await b.answer(problem!.details!.question, { ...value, reason });
        // A second round of September, for an invoice booked after the first.
        await b.sale('S-9', '2026-09-20');
        const refused = (await b.offsetIssues('2026-09', 2)).filter(
          (issue) => issue.severity === 'block',
        );
        expect(refused.map((issue) => issue.code)).toEqual(['VAT_CARRIED_OFFSET']);
        expect(refused[0]!.message).toContain(reasonText);
        expect(refused[0]!.message).toContain('630.00 lei) nu se compensează în septembrie 2026');
        expect(refused[0]!.message).not.toContain('offsetCarried');
        await b.settle('2026-09', false, 3);
        await b.authorize(await b.prepare('2026-09'));
        // Nor does a later settlement take what the return left out.
        // Its facility ended, October's return asks nothing more.
        await b.record([['none', '2026-10-01']]);
        await b.month('2026-10', 42, 'sale', true);
        const october = await b.prepare('2026-10');
        await b.sale('S-11', '2026-11-20');
        const skipped = await b.offsetIssues('2026-11');
        expect([rows(october).R35_2, closes(october).R41_2]).toEqual([42, 84]);
        const notCarried = skipped.find(({ code }) => code === 'VAT_NOT_CARRIED')?.message;
        expect(notCarried).toContain('630.00');
        expect(notCarried).toContain('septembrie 2026');
      }
    });

    test('a confirmation of before 8 August 2026 leaves the offset of its period as it is', async () => {
      const b = await declaring();
      await b.month('2026-06', 630, 'purchase');
      await b.authorize(await b.prepare('2026-06'));
      await b.record([['restructuring', '2026-05-10']]);
      await b.answer(
        {
          kind: 'vat.carried',
          subject: { kind: 'vatPeriod', id: '2026-08' },
          params: { facility: 'restructuring', since: '2026-05-10', negative: '609' },
        },
        { confirmedOn: '2026-07-15', reason },
      );
      await b.month('2026-07', 21, 'sale', true);
      expect(closes(await b.prepare('2026-07'))).toEqual({ R41_2: 0, R42_2: 609 });
    });

    test('a return filed outside after a payment of the debt left out agrees with the books', async () => {
      const b = await rescheduled();
      await b.record([['none', '2026-03-15']]);
      await b.pay(100, '2026-03-20');
      await b.month('2026-03', 21);
      await filedOutside(b, '2026-03', { payable: 231, negative: 0 });
      await b.month('2026-04', 42);
      expect(rows(await b.prepare('2026-04')).R35_2).toBe(231);
    });

    test('a negative balance carried is offset as before, in a restructuring not confirmed', async () => {
      const b = await declaring();
      await b.month('2026-08', 630, 'purchase');
      await b.authorize(await b.prepare('2026-08'));
      await b.record([['restructuring', '2026-08-20']]);
      await b.month('2026-09', 21, 'sale', true);
      const [problem] = await b.problemsOf(b.prepare('2026-09'));
      await b.answer(problem!.details!.question, { reason });
      expect(closes(await b.prepare('2026-09'))).toEqual({ R41_2: 0, R42_2: 609 });
    });

    test('a day given later than „not yet” is asked for in its own period', async () => {
      const b = await declaring();
      await b.month('2026-08', 630, 'purchase');
      await b.authorize(await b.prepare('2026-08'));
      await b.record([['restructuring', '2026-08-10']]);
      await b.month('2026-09', 21);
      const [first] = await b.problemsOf(b.prepare('2026-09'));
      await b.answer(first!.details!.question, { reason });
      await b.authorize(await b.prepare('2026-09'));
      await b.month('2026-10', 21);
      const [second] = await b.problemsOf(b.prepare('2026-10'));
      await b.answer(second!.details!.question, { confirmedOn: '2026-09-15', reason });
      const [asked, ...others] = await b.problemsOf(b.prepare('2026-09'));
      expect(others).toEqual([]);
      expect(asked).toMatchObject({
        code: 'VAT_CARRIED_CONFIRMATION',
        details: { question: first!.details!.question as object },
      });
      expect(asked!.message).toContain('15.09.2026');
      await b.answer(first!.details!.question, { confirmedOn: '2026-09-15', reason });
      expect(rows(await b.prepare('2026-09')).R38_2 ?? 0).toBe(0);
    });

    test('a return that left the balance out, filed outside with another one, is pointed at', async () => {
      for (const [facts, value, code] of [
        [[['insolvency', '2026-09-05']], { negative: '0' }, 'VAT_CARRIED_INSOLVENCY'],
        [
          [['restructuring', '2026-08-20']],
          { confirmedOn: '2026-09-10' },
          'VAT_CARRIED_RESTRUCTURING',
        ],
      ] as [Facts, object, string][])
        for (const [balances, told] of [
          [{ payable: 0, negative: 609 }, true],
          [{ payable: 21, negative: 0 }, false],
          // Another balance, by a leu of rounding: nothing was carried.
          [{ payable: 22, negative: 0 }, false],
        ] as const) {
          const b = await declaring();
          await b.month('2026-08', 630, 'purchase');
          await b.authorize(await b.prepare('2026-08'));
          await b.record(facts);
          await b.month('2026-09', 21);
          const [problem] = await b.problemsOf(b.prepare('2026-09'));
          await b.answer(problem!.details!.question, { ...value, reason });
          await b.authorize(await b.prepare('2026-09'));
          await filedOutside(b, '2026-09', balances);
          await b.month('2026-10', 21, 'purchase');
          // What is unpaid of a return filed as it was prepared waits for the creditors' table.
          const waiting = balances.payable ? await b.problemsOf(b.prepare('2026-10')) : [];
          for (const { details } of waiting)
            await b.answer(details!.question, { unpaid: String(balances.payable), reason });
          const notices = summary(await b.prepare('2026-10')).notices ?? [];
          const notice = notices.find((item) => item.code === code);
          expect([code, balances.negative, notice !== undefined]).toEqual([
            code,
            balances.negative,
            told,
          ]);
          if (told) expect(notice!.message).toContain('630 de lei');
        }
    });

    /** Pays VAT by hand on the debts of the months named: `tax.pay` waits while a facility lasts. */
    const paidByHand = async (
      b: Awaited<ReturnType<typeof declaring>>,
      date: string,
      parts: [month: string, amount: number][],
    ) => {
      const items = await b.s.list<{ id: string; account: string; dueDate: string }>(
        b.s.owner,
        'openItems.list',
      );
      const dueIn = (month: string) =>
        `2026-${String(Number(month.slice(5)) + 1).padStart(2, '0')}`;
      const total = parts.reduce((sum, [, amount]) => sum + amount, 0).toFixed(2);
      return b.s.book('ledger.general', {
        date,
        purpose: 'general',
        reference: `OP-${date}`,
        description: 'Plata TVA',
        evidenceId: (await b.s.evidence('extras.pdf')).id,
        lines: [
          ...parts.map(([month, amount]) => ({
            account: '4423',
            side: 'D',
            amount: amount.toFixed(2),
            openItem: items.find(
              (item) => item.account === '4423' && item.dueDate.startsWith(dueIn(month)),
            )!.id,
          })),
          { account: '473', side: 'C', amount: total },
        ],
      });
    };
    /** January's 840 lei, of which February's return carries some and leaves out the rest. */
    const carriedInPart = async (unpaid: string) => {
      const b = await declaring();
      await b.month('2026-01', 840);
      await b.authorize(await b.prepare('2026-01'));
      await b.record([['rescheduling', '2026-02-10']]);
      await b.month('2026-02', 210);
      const [problem] = await b.problemsOf(b.prepare('2026-02'));
      await b.answer(problem!.details!.question, { unpaid, reason });
      await b.authorize(await b.prepare('2026-02'));
      return b;
    };

    test('a payment of a debt carried in part waits for the part it extinguished', async () => {
      for (const [ofLeftOut, unpaid] of [
        ['0.00', 0],
        ['340.00', 340],
        ['100.50', 101],
      ] as const) {
        const b = await carriedInPart('340');
        await paidByHand(b, '2026-03-20', [
          ['2026-01', 340],
          ['2026-02', 210],
        ]);
        await b.month('2026-03', 21);
        const [asked, ...others] = await b.problemsOf(b.prepare('2026-03'));
        expect(others).toEqual([]);
        expect(asked).toMatchObject({
          code: 'VAT_LEFT_OUT_PAID',
          details: {
            question: {
              kind: 'vat.leftOutPaid',
              subject: { kind: 'vatPeriod', id: '2026-02' },
              params: { date: '2026-03-20', paid: '340.00', leftOut: '500.00', carried: '340.00' },
            },
          },
        });
        expect(asked!.message).toContain('februarie 2026');
        expect(
          await b.s.refused(b.answer(asked!.details!.question, { ofLeftOut: '340.01' })),
        ).toBeDefined();
        await b.answer(asked!.details!.question, { ofLeftOut });
        const march = await b.prepare('2026-03');
        expect([ofLeftOut, rows(march).R35_2 ?? 0]).toEqual([ofLeftOut, unpaid]);
        // The books say the same, whichever part was paid.
        await b.authorize(march);
        await b.month('2026-04', 42);
        expect(rows(await b.prepare('2026-04')).R35_2).toBe(unpaid + 21);
      }
    });

    test('a second payment of the debt carried in part is asked with what the first one left', async () => {
      const b = await carriedInPart('340');
      const { entry } = await paidByHand(b, '2026-03-10', [['2026-01', 100]]);
      await paidByHand(b, '2026-03-20', [['2026-01', 200]]);
      await b.month('2026-03', 21);
      const [first] = await b.problemsOf(b.prepare('2026-03'));
      await b.answer(first!.details!.question, { ofLeftOut: '40.00' });
      const [second] = await b.problemsOf(b.prepare('2026-03'));
      expect(second).toMatchObject({
        details: { question: { params: { paid: '200.00', leftOut: '460.00', carried: '280.00' } } },
      });
      await b.answer(second!.details!.question, { ofLeftOut: '0.00' });
      const march = await b.prepare('2026-03');
      // 340 less 60 and 200, with February's own 210.
      expect(rows(march).R35_2).toBe(290);
      // Another answer makes the return stale.
      await b.answer(second!.details!.question, { ofLeftOut: '200.00' });
      expect((await b.request(march)).preview.findings).toMatchObject([{ code: 'STALE' }]);
      await b.answer(second!.details!.question, { ofLeftOut: '0.00' });
      // The storno of the first payment gives back what it took of each part.
      await b.s.book('ledger.reverse', {
        entryId: entry!.id,
        date: '2026-03-25',
        method: 'red',
        reason: 'Plata a fost înregistrată din greșeală',
        evidenceId: (await b.s.evidence('nota.pdf')).id,
      });
      expect(rows(await b.prepare('2026-03')).R35_2).toBe(350);
    });

    test('nothing is asked of a payment that covers all, nor when the whole debt was left out', async () => {
      const b = await carriedInPart('340');
      await paidByHand(b, '2026-03-20', [['2026-01', 840]]);
      await b.month('2026-03', 21);
      expect(rows(await b.prepare('2026-03')).R35_2).toBe(210);
      const whole = await rescheduled();
      await paidByHand(whole, '2026-03-20', [['2026-01', 300]]);
      await whole.month('2026-03', 21);
      expect(rows(await whole.prepare('2026-03')).R35_2).toBe(210);
    });

    test('a return filed outside with VAT booked afterwards left the sum out: the books say it', async () => {
      const b = await rescheduled();
      await filedOutside(b, '2026-02', { payable: 710, negative: 0 }, { booksComplete: false });
      const { id: evidenceId } = await b.s.invoke<{ id: string }>(b.s.owner, 'evidence.record', {
        filename: 'V-late.xml',
        mediaType: 'application/xml',
        base64: Buffer.from(
          invoiceXml({
            company: cui,
            number: 'V-late',
            direction: 'sale',
            date: '2026-02-20',
            net: '2380.95',
            tax: '500.00',
            gross: '2880.95',
          }),
        ).toString('base64'),
      });
      const { id: documentId } = await b.s.invoke<{ id: string }>(b.s.owner, 'invoices.import', {
        evidenceId,
      });
      const late = { documentId, account: '704' };
      const { issues } = await b.s.invoke<{ issues: { code: string; details?: unknown }[] }>(
        b.s.owner,
        'proposals.preview',
        { treatment: 'invoices.recognize', input: late },
      );
      const held = issues.find(({ code }) => code === 'VAT_FILED_CONTENT')!;
      await b.answer((held.details as { question: unknown }).question, { held: true });
      await b.s.book('invoices.recognize', late);
      await b.settle('2026-02', false, 2);
      await filedOutside(b, '2026-02', { payable: 710, negative: 0 });
      await b.month('2026-03', 21);
      expect(rows(await b.prepare('2026-03')).R35_2).toBe(710);
    });

    test('a return filed outside that the books cannot explain waits for a person to say what it carried', async () => {
      for (const [payable, carried, unpaid] of [
        [710, false, 710],
        [560, true, 260],
      ] as const) {
        const b = await rescheduled();
        await filedOutside(b, '2026-02', { payable, negative: 0 }, { submittedOn: '2026-03-10' });
        await paidByHand(b, '2026-03-20', [['2026-01', 300]]);
        await b.month('2026-03', 21);
        const [asked, ...others] = await b.problemsOf(b.prepare('2026-03'));
        expect(others.map(({ code }) => code)).toEqual([]);
        expect(asked).toMatchObject({
          code: 'VAT_FILED_CARRIED',
          details: {
            question: {
              kind: 'vat.filedCarried',
              subject: { kind: 'vatPeriod', id: '2026-02' },
              params: { unpaid: '840', filed: { payable: String(payable), negative: '0' } },
            },
          },
        });
        expect(asked!.message).toContain('a preluat cei 840 de lei');
        // The worklist asks the same question.
        const [item] = await b.s.work(b.s.owner, { kinds: ['vat.filedOutside'], limit: 10 });
        expect(item!.message).toContain('nu se știe dacă a preluat cei 840 de lei');
        expect(item!.next[0]!.inputHint).toEqual(
          asked!.details!.question as Record<string, unknown>,
        );
        await b.answer(asked!.details!.question, { carried });
        // The return filed still differs from the books: the message says what it counted, and the
        // person confirms the difference.
        const [differs, ...more] = await b.problemsOf(b.prepare('2026-03'));
        expect([differs!.code, more]).toEqual(['OUTSIDE_VAT_DIFFERS', []]);
        expect(differs!.message).toContain(
          `decontul depus ${carried ? 'a' : 'nu a'} preluat cei 840 de lei`,
        );
        const { differences } = differs!.details as unknown as {
          differences: { period: string; difference: string }[];
        };
        // What the filed return carried is asked of the rescheduling again.
        const prepared = () =>
          b.s.invoke<Artifact>(b.s.owner, 'declarations.prepare', {
            kind: 'D300',
            period: '2026-03',
            options: {
              ...options,
              refundRequested: false,
              confirmedOutside: differences.map(({ period, difference }) => ({
                period,
                difference,
                reason: 'Diferența este verificată cu contabilul.',
              })),
            },
          });
        if (carried) {
          const [covered] = await b.problemsOf(prepared());
          expect(covered).toMatchObject({ details: { question: { params: { unpaid: '260' } } } });
          await b.answer(covered!.details!.question, { unpaid: '260', reason });
        }
        const march = await prepared();
        expect([payable, rows(march).R35_2]).toEqual([payable, unpaid]);
      }
    });

    test('a settlement that offset the balance before the insolvency was known is named by its return', async () => {
      const b = await declaring();
      await b.month('2026-08', 630, 'purchase');
      await b.authorize(await b.prepare('2026-08'));
      await b.month('2026-09', 21, 'sale', true);
      await b.record([['insolvency', '2026-09-05']]);
      const [problem] = await b.problemsOf(b.prepare('2026-09'));
      await b.answer(problem!.details!.question, { negative: '0', reason });
      const [stop, ...others] = await b.problemsOf(b.prepare('2026-09'));
      expect(others).toEqual([]);
      expect(stop).toMatchObject({
        code: 'VAT_OFFSET_NOT_CARRIED',
        details: { treatment: 'ledger.reverse' },
      });
      expect(stop!.message).toMatch(/^Nota nr\. \d+ din 30\.09\.2026 .*septembrie 2026/);
      const { input } = stop!.details as unknown as { input: { entryId: string } };
      await b.s.book('ledger.reverse', {
        ...input,
        date: '2026-09-30',
        method: 'red',
        reason: 'Soldul nu se preia în perioada deschiderii insolvenței',
        evidenceId: (await b.s.evidence('nota.pdf')).id,
      });
      await b.settle('2026-09', false, 2);
      const september = await b.prepare('2026-09');
      expect(closes(september)).toEqual({ R41_2: 21, R42_2: 0 });
      await b.authorize(september);
      await b.record([['none', '2026-10-01']]);
      await b.month('2026-10', 42);
      await b.authorize(await b.prepare('2026-10'));
      await b.month('2026-11', 21);
      expect(closes(await b.prepare('2026-11')).R41_2).toBe(84);
    });

    test('an answer about a balance corrected since bars no offset', async () => {
      const b = await declaring();
      await b.month('2026-08', 651, 'purchase');
      await b.authorize(await b.prepare('2026-08'));
      await b.record([['restructuring', '2026-08-20']]);
      const about = (negative: string) => ({
        kind: 'vat.carried',
        subject: { kind: 'vatPeriod', id: '2026-09' },
        params: { facility: 'restructuring', since: '2026-08-20', negative },
      });
      await b.answer(about('630'), { confirmedOn: '2026-09-10', reason });
      await b.sale('S-9', '2026-09-20');
      let round = 0;
      const barred = async () =>
        (await b.offsetIssues('2026-09', ++round)).some(
          ({ code }) => code === 'VAT_CARRIED_OFFSET',
        );
      expect(await barred()).toBe(false);
      await b.answer(about('651'), { reason });
      expect(await barred()).toBe(false);
      await b.answer(about('651'), { confirmedOn: '2026-09-10', reason });
      expect(await barred()).toBe(true);
      await b.answer(about('651'), { reason });
      await b.settle('2026-09', true, ++round);
      expect(closes(await b.prepare('2026-09'))).toEqual({ R41_2: 0, R42_2: 630 });
    });

    test('a day of the confirmation corrected in its answer no longer stops the returns after it', async () => {
      const b = await declaring();
      await b.month('2026-08', 630, 'purchase');
      await b.authorize(await b.prepare('2026-08'));
      await b.record([['restructuring', '2026-08-10']]);
      await b.month('2026-09', 21);
      const [first] = await b.problemsOf(b.prepare('2026-09'));
      await b.answer(first!.details!.question, { confirmedOn: '2026-10-05', reason });
      await b.authorize(await b.prepare('2026-09'));
      await b.month('2026-10', 21);
      const [second] = await b.problemsOf(b.prepare('2026-10'));
      await b.answer(second!.details!.question, { reason });
      expect(await b.problemsOf(b.prepare('2026-10'))).toMatchObject([
        { code: 'VAT_CARRIED_CONFIRMATION' },
      ]);
      await b.answer(first!.details!.question, { reason });
      const october = await b.prepare('2026-10');
      expect(rows(october).R38_2).toBe(609);
      await b.authorize(october);
      await b.month('2026-11', 21);
      expect(await b.problemsOf(b.prepare('2026-11'))).toMatchObject([
        { code: 'VAT_CARRIED_FACILITY', details: { question: { params: { negative: '588' } } } },
      ]);
    });

    test('a return that left the balance out for a day its answer no longer gives is reopened first', async () => {
      const b = await declaring();
      await b.month('2026-08', 630, 'purchase');
      await b.authorize(await b.prepare('2026-08'));
      await b.record([['restructuring', '2026-08-10']]);
      await b.month('2026-09', 21);
      const [first] = await b.problemsOf(b.prepare('2026-09'));
      await b.answer(first!.details!.question, { confirmedOn: '2026-09-15', reason });
      await b.authorize(await b.prepare('2026-09'));
      await b.answer(first!.details!.question, { reason });
      await b.month('2026-10', 21, 'purchase');
      const problems = await b.problemsOf(b.prepare('2026-10'));
      const changed = problems.find(({ code }) => code === 'VAT_CARRIED_CHANGED');
      expect(changed!.message).toContain('630 de lei');
      expect(changed!.message).toContain('redeschideți perioada fiscală');
    });

    test('a return filed outside as it was prepared leaves out the same sum', async () => {
      const b = await rescheduled();
      await filedOutside(b, '2026-02', { payable: 210, negative: 0 });
      await b.month('2026-03', 21);
      const march = await b.prepare('2026-03');
      expect([rows(march).R35_2, closes(march).R41_2]).toEqual([210, 231]);
    });
  });

  test('a refund choice changed after the return was prepared makes it stale', async () => {
    const { s, book, prepare } = await company({
      id: 'validator de test',
      validate: async () => ({ ok: true, messages: [] }),
      pdf: async () => ({ ok: false, messages: [] }),
    });
    await book(
      { number: 'F-6', date: '2026-10-10', net: '30000.00', tax: '6300.00', gross: '36300.00' },
      '628',
    );
    const question = await s.invoke<{ id: string }>(s.owner, 'questions.ask', {
      kind: 'vat.refund',
      subject: { kind: 'vatPeriod', id: '2026-10' },
      params: { balance: '6300' },
    });
    const choose = (choice: string) =>
      s.invoke(s.owner, 'questions.answer', { questionId: question.id, value: { choice } });
    await choose('refund');
    const prepared = await prepare();
    const findings = async () =>
      (
        await s.invoke<{ preview: { findings: { code: string }[] } }>(
          s.owner,
          'declarations.authorize.request',
          { artifactId: prepared.id },
        )
      ).preview.findings.map((item) => item.code);
    expect(await findings()).toEqual([]);
    await choose('carry_forward');
    expect(await findings()).toEqual(['STALE']);
  });

  test('refuses the wrong VAT period, a period before the books and a period without a format', async () => {
    const { s, book, prepare } = await company();
    await book({ number: 'V-2', direction: 'sale' }, '704');
    expect((await s.refused(prepare('2026-Q4')))?.code).toBe('VAT_PERIOD');
    expect((await s.refused(prepare('2025-06')))?.code).toBe('DECLARATION_BEFORE_BOOKS');
    const historical = await company(undefined, 2025);
    expect((await historical.s.refused(historical.prepare('2025-06')))?.code).toBe('FORMAT_GAP');
  });

  official(
    "passes ANAF's validator, is authorized on its exact XML and exports the PDF to sign",
    async () => {
      const { s, book, prepare } = await company(new DukIntegrator(dist));
      await book({ number: 'V-3', direction: 'sale' }, '704');
      await book({ number: 'F-3', net: '50.00', tax: '10.50', gross: '60.50' }, '628');
      await book({ ...late, date: '2026-10-06', number: 'F-4' }, '628');
      const prepared = await prepare();
      expect(rows(prepared)).toMatchObject({ R30_1: 1000, R30_2: 210 });
      expect([prepared.state, prepared.steps.at(-1)?.detail ?? null]).toEqual([
        'validated_official',
        null,
      ]);
      const request = await s.invoke<ActionView>(s.owner, 'declarations.authorize.request', {
        artifactId: prepared.id,
      });
      await s.invoke(s.reviewer, 'actions.approve', {
        id: request.id,
        previewHash: request.previewHash,
      });
      await s.invoke(s.reviewer, 'actions.execute', { id: request.id });
      const exported = await s.invoke<Artifact & { steps: { state: string }[] }>(
        s.owner,
        'declarations.pdf',
        {
          artifactId: prepared.id,
        },
      );
      expect(exported.state).toBe('exported_for_signing');
      // The company signs ANAF's PDF; a signer appends its signature as an incremental update.
      const pdf = (await s.engine.evidence.read(s.owner, exported.steps.at(-1)!.evidenceId!)).bytes;
      const signed = new Uint8Array([
        ...pdf,
        ...new TextEncoder().encode(
          '\n9000 0 obj\n<< /Type /Sig /ByteRange [0 0 0 0] /Contents <00> >>\nendobj\n%%EOF\n',
        ),
      ]);
      const { id: signedId } = await s.invoke<{ id: string }>(s.owner, 'evidence.record', {
        filename: 'D300-semnat.pdf',
        mediaType: 'application/pdf',
        base64: Buffer.from(signed).toString('base64'),
      });
      await s.invoke(s.owner, 'declarations.importSigned', {
        artifactId: prepared.id,
        evidenceId: signedId,
      });
    },
    120_000,
  );
});

// Two paper invoices of 30 October, 1,000.00 + 210.00 and 500.00 + 105.00, uploaded on 3 November:
// the first confirmed as received in October, the second stated as received on 2 November.
describe('paper invoices uploaded after the month’s end', () => {
  test('are deducted in the month confirmed or stated, by the days they really arrive', async () => {
    let now = Date.parse('2026-11-03T10:00:00Z');
    const { s, prepare } = await company(undefined, 2026, undefined, () => now);
    const paper = async (number: string, net: string, tax: string, gross: string) => {
      const printed = [
        `Factura ${number} din 30.10.2026`,
        'Furnizor SRL, CIF: RO87654329',
        `Client CUI: RO${cui}`,
        `Total ${net}`,
        `TVA ${tax}`,
        `De plata ${gross}`,
      ];
      const { id: evidenceId } = await s.invoke<{ id: string }>(s.owner, 'evidence.record', {
        filename: `${number}.pdf`,
        mediaType: 'application/pdf',
        base64: Buffer.from(
          pdfDocument([
            { content: printed.map((text, index) => show(72, 780 - 30 * index, text)).join('\n') },
          ]),
        ).toString('base64'),
      });
      const { id: documentId } = await s.invoke<{ id: string }>(s.owner, 'documents.record', {
        evidenceId,
        kind: 'invoice.received',
        body: {
          number,
          issueDate: '2026-10-30',
          currency: 'RON',
          supplier: { name: 'Furnizor SRL', taxId: 'RO87654329', country: 'RO' },
          customer: { name: 'Exemplu Servicii SRL', taxId: `RO${cui}`, country: 'RO' },
          lines: [{ description: 'Servicii', net, vatCategory: 'S', vatRate: '21' }],
          taxes: [{ base: net, tax, category: 'S', rate: '21' }],
          totals: { net, tax, gross },
        },
        citations: {
          number: { page: 1, line: 1, text: number },
          issueDate: { page: 1, line: 1, text: '30.10.2026' },
          'supplier.taxId': { page: 1, line: 2, text: 'RO87654329' },
          'customer.taxId': { page: 1, line: 3, text: `RO${cui}` },
          'totals.net': { page: 1, line: 4, text: net },
          'totals.tax': { page: 1, line: 5, text: tax },
          'totals.gross': { page: 1, line: 6, text: gross },
        },
      });
      return s.propose('invoices.recognize', { documentId, account: '628' });
    };
    const codes = (proposal: { issues: { code: string }[] }) =>
      proposal.issues.map((issue) => issue.code).sort();
    const confirmed = await paper('H-1', '1000.00', '210.00', '1210.00');
    expect(codes(confirmed)).toEqual(['HELD_DATE_ASSUMED', 'SOURCE_EXTRACTED']);
    expect((await s.refused(s.approve(confirmed, s.reviewer, ['SOURCE_EXTRACTED'])))?.code).toBe(
      'ACKNOWLEDGEMENT_REQUIRED',
    );
    await s.post(await s.approve(confirmed, s.reviewer, codes(confirmed)));

    const asking = await paper('H-2', '500.00', '105.00', '605.00');
    const input = { documentId: asking.subject.slice('document:'.length), account: '628' };
    const future = await s.revise('invoices.recognize', asking, { ...input, heldOn: '2026-11-04' });
    expect(codes(future)).toContain('HELD_DATE');
    const stated = await s.revise('invoices.recognize', future, { ...input, heldOn: '2026-11-02' });
    expect(codes(stated)).toEqual(['LATE_DEDUCTION', 'SOURCE_EXTRACTED']);
    await s.post(await s.approve(stated, s.reviewer, codes(stated)));

    const deducted = async (period: string) => {
      const { rows } = JSON.parse((await prepare(period)).steps[0]!.detail!) as {
        rows: Record<string, number>;
      };
      return [rows.R22_2 ?? 0, rows.R30_2 ?? 0];
    };
    now = Date.parse('2026-11-20T10:00:00Z');
    expect(await deducted('2026-10')).toEqual([210, 0]);
    now = Date.parse('2026-12-10T10:00:00Z');
    expect(await deducted('2026-11')).toEqual([0, 105]);
  });
});
