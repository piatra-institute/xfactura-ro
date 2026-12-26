import { afterAll, describe, expect, test } from 'bun:test';
import path from 'node:path';
import { PDFDocument } from 'pdf-lib';
import { hashOf } from 'xfactura-core/hash';
import {
  DukIntegrator,
  type DeclarationValidator,
} from '../../source/engine/adapters/declaration-validator';
import type { ActionView } from '../../source/engine/kernel/actions';
import type { ProposalView } from '../../source/engine/kernel/views';
import { loadState } from '../../source/engine/kernel/state';
import { d100Declaration } from '../../source/engine/modules/d100';
import { sellerDetails } from '../../source/engine/modules/d300';
import { invoiceXml } from './fixtures/invoice';
import { journal, scenario, type Scenario } from './scenario';

const open: Scenario[] = [];
afterAll(async () => {
  await Promise.all(open.map((s) => s.dispose()));
});

// Synthetic: the BNR rate of the previous year's end, and the quarter's revenues. Expected
// amounts by hand from Codul fiscal art. 51 and 53.
const bnr = `<?xml version="1.0" encoding="utf-8"?>
<DataSet xmlns="http://www.bnr.ro/xsd"><Header><Publisher>National Bank of Romania</Publisher><PublishingDate>2025-12-31</PublishingDate><MessageType>DR</MessageType></Header>
<Body><Subject>Reference rates</Subject><OrigCurrency>RON</OrigCurrency>
<Cube date="2025-12-31"><Rate currency="EUR">5.0800</Rate></Cube>
</Body></DataSet>`;

const dist = path.join(import.meta.dir, '../../../..', '.validators/anaf/dist');
const official = DukIntegrator.available(dist) && Bun.which('java') ? test : test.skip;

/** A PDF that attaches the return, as ANAF's tool does. */
async function attached(xml: Uint8Array) {
  const document = await PDFDocument.create();
  document.addPage();
  await document.attach(xml, 'd100.xml');
  return document.save();
}
/** Accepts every return: what these tests read is the books, not ANAF's rules. */
const accepting: DeclarationValidator = {
  id: 'validator de test',
  validate: async () => ({ ok: true, messages: [] }),
  pdf: async (_kind, xml) => ({ ok: true, messages: [], pdf: await attached(xml) }),
};

async function micro(incomeTax: 'micro' | 'profit' = 'micro', validator?: DeclarationValidator) {
  const s = await scenario({
    cui: '18547290',
    ...(validator ? { declarationValidator: validator } : {}),
  });
  open.push(s);
  const record = async (axis: string, value: string, effectiveFrom = '2026-01-01') =>
    s.invoke(s.owner, 'profile.record', {
      axis,
      value,
      effectiveFrom,
      evidenceId: (await s.evidence(`${axis}.pdf`)).id,
    });
  await record('vat.status', 'normal_vat');
  await record('income_tax', incomeTax);
  await record('employer', 'yes');
  const { id: rates } = await s.invoke<{ id: string }>(s.owner, 'evidence.record', {
    filename: 'nbrfxrates.xml',
    mediaType: 'application/xml',
    base64: Buffer.from(bnr).toString('base64'),
  });
  await s.invoke(s.owner, 'fx.importBnr', { evidenceId: rates });
  const anaf = await s.invoke<{ id: string }>(s.owner, 'parties.create', {
    kind: 'ro_public_institution',
    country: 'RO',
    name: 'ANAF',
  });
  const sell = async (number: string, net: string, tax: string, gross: string) => {
    const { id } = await s.invoke<{ id: string }>(s.owner, 'evidence.record', {
      filename: `${number}.xml`,
      mediaType: 'application/xml',
      base64: Buffer.from(
        invoiceXml({
          company: '18547290',
          number,
          direction: 'sale',
          date: '2026-11-10',
          net,
          tax,
          gross,
        }),
      ).toString('base64'),
    });
    const document = await s.invoke<{ id: string }>(s.owner, 'invoices.import', { evidenceId: id });
    await s.book('invoices.recognize', { documentId: document.id, account: '704' });
  };
  const note = async (lines: { account: string; side: 'D' | 'C'; amount: string }[]) =>
    s.book(
      'ledger.general',
      journal((await s.evidence('nota.pdf')).id, lines, { date: '2026-11-20' }),
    );
  const input = (extra: Record<string, unknown> = {}) => ({
    quarter: '2026-Q4',
    date: '2026-12-31',
    authorityId: anaf.id,
    ...extra,
  });
  const tax = (extra: Record<string, unknown> = {}) => s.propose('tax.micro', input(extra));
  return { s, anaf, sell, note, tax, input, record };
}

const lines = (proposal: ProposalView) =>
  proposal.effect?.lines.map((line) => `${line.side} ${line.account} ${line.amount}`);
const codes = (proposal: ProposalView) => proposal.issues.map((issue) => issue.code);

describe('micro-enterprise tax', () => {
  test("1% of the quarter's revenues, less exclusions, plus the year's favorable FX difference in Q4", async () => {
    const { s, sell, note, tax, input } = await micro();
    await sell('V-1', '10000.00', '2100.00', '12100.00');
    await note([
      { account: '5121', side: 'D', amount: '150.00' },
      { account: '7651', side: 'C', amount: '150.00' },
    ]);
    await note([
      { account: '6651', side: 'D', amount: '50.00' },
      { account: '5121', side: 'C', amount: '50.00' },
    ]);
    await note([
      { account: '5121', side: 'D', amount: '200.00' },
      { account: '7588', side: 'C', amount: '200.00' },
    ]);
    // 7588 may hold excluded revenue: it needs a determination.
    const undetermined = await tax();
    expect(codes(undetermined)).toContain('MICRO_DETERMINATION');
    const { id: evidenceId } = await s.evidence('analiza-7588.pdf');
    const proposal = await s.revise(
      'tax.micro',
      undetermined,
      input({ determinations: [{ account: '7588', letter: null, excluded: '0', evidenceId }] }),
    );
    // 10,350 revenue − 150 FX gains (h) + 100 net FX gain of the year (Q4) = 10,300 → 103.
    expect(lines(proposal)).toEqual(['D 698 103.00', 'C 4418 103.00']);
    expect(codes(proposal)).toEqual(['MICRO_EMPLOYEE']);
    expect((await s.refused(s.approve(proposal)))?.code).toBeDefined();
    await s.post(await s.approve(proposal, s.reviewer, ['MICRO_EMPLOYEE']));
  });

  test('above 100,000 euro of turnover in the year, or without the micro regime, it is refused', async () => {
    const over = await micro();
    // 100,000 euro at 5.0800 = 508,000 lei.
    await over.sell('V-2', '508000.01', '106680.00', '614680.01');
    expect(codes(await over.tax())).toContain('MICRO_LIMIT');

    const profit = await micro('profit');
    await profit.sell('V-3', '1000.00', '210.00', '1210.00');
    expect(codes(await profit.tax())).toContain('NOT_MICRO');
  });
});

describe('a later round of the quarter', () => {
  /** The quarter's rounds: proposed, posted, the balance of 4418 and D100's amount. */
  async function rounds() {
    const { s, anaf, sell, input, record } = await micro('micro', accepting);
    await s.invoke(s.owner, 'sales.seller.record', {
      details: {
        name: 'Exemplu Servicii SRL',
        vatId: 'RO18547290',
        address: { lines: ['Str. Lungă 10'], city: 'Galați', subdivision: 'RO-GL', country: 'RO' },
      },
    });
    const propose = (round: number) => s.propose('tax.micro', input({ round }));
    const post = async (proposal: ProposalView) =>
      s.post(await s.approve(proposal, s.reviewer, ['MICRO_EMPLOYEE']));
    const book = async (
      lines: Parameters<typeof journal>[1],
      extra: Parameters<typeof journal>[2] = {},
    ) =>
      s.book(
        'ledger.general',
        journal((await s.evidence('nota.pdf')).id, lines, { date: '2026-12-31', ...extra }),
      );
    /** The tax booked by hand on an item of its own: less when `side` is D. */
    const correct = (side: 'D' | 'C', amount: string) =>
      book(
        [
          { account: '4418', side, amount, newItem: 'own' },
          { account: '698', side: side === 'D' ? 'C' : 'D', amount },
        ],
        { newItems: [{ ref: 'own', partyId: anaf.id, mayReverse: true }] },
      );
    const balance = async () =>
      (await s.trialBalance()).rows.find((row) => row.account === '4418')?.closing;
    const prepare = () =>
      s.invoke<{ id: string; evidenceId: string }>(s.owner, 'declarations.prepare', {
        kind: 'D100',
        period: '2026-12',
        options: {
          declarant: { lastName: 'Popescu', firstName: 'Ana', role: 'Administrator' },
          fourthQuarterDue: 'june',
        },
      });
    const declared = async () => {
      const { evidenceId } = await prepare();
      const { base64 } = await s.invoke<{ base64: string }>(s.owner, 'evidence.get', {
        id: evidenceId,
      });
      return /suma_dat="(\d+)"/.exec(Buffer.from(base64, 'base64').toString())?.[1];
    };
    /** The month's D100, validated, authorized, signed and filed. */
    const file = async () => {
      const { id: artifactId, evidenceId } = await prepare();
      const request = await s.invoke<ActionView>(s.owner, 'declarations.authorize.request', {
        artifactId,
      });
      await s.invoke(s.reviewer, 'actions.approve', {
        id: request.id,
        previewHash: request.previewHash,
      });
      await s.invoke(s.reviewer, 'actions.execute', { id: request.id });
      await s.invoke(s.owner, 'declarations.pdf', { artifactId });
      const { bytes } = await s.engine.evidence.read(s.owner, evidenceId);
      const signed = await s.invoke<{ id: string }>(s.owner, 'evidence.record', {
        filename: 'd100-semnat.pdf',
        mediaType: 'application/pdf',
        base64: Buffer.concat([
          await attached(bytes),
          Buffer.from('\n99 0 obj\n<< /Type /Sig /ByteRange [0 0 0 0] >>\nendobj\n%%EOF\n'),
        ]).toString('base64'),
      });
      await s.invoke(s.owner, 'declarations.importSigned', {
        artifactId,
        evidenceId: signed.id,
      });
      await s.invoke(s.owner, 'declarations.recordSubmission', {
        artifactId,
        registrationNumber: 'INTERNT-123456789-2026',
        submittedOn: '2027-01-20',
        receiptEvidenceId: (await s.evidence('recipisa.pdf')).id,
      });
    };
    const corrections = () => s.work(s.owner, { kinds: ['taxaccount.correction'] });
    return {
      s,
      sell,
      propose,
      post,
      book,
      balance,
      declared,
      prepare,
      file,
      correct,
      corrections,
      input,
      record,
      anaf,
    };
  }

  test('books only the difference, more or less, and D100 declares what 4418 holds', async () => {
    const { s, sell, propose, post, book, balance, declared } = await rounds();
    await sell('V-1', '100000.00', '21000.00', '121000.00');
    const first = await post(await propose(1));
    const item = first.effect!.openItems[0]!.id;
    expect(await declared()).toBe('1000');
    // Nothing changed: nothing to book.
    expect(codes(await propose(2))).toContain('TAX_UNCHANGED');
    // A late invoice of 10,000: 1,100 in all, 100 more.
    await sell('V-2', '10000.00', '2100.00', '12100.00');
    const second = await propose(3);
    expect(lines(second)).toEqual(['D 698 100.00', 'C 4418 100.00']);
    await post(second);
    expect(await balance()).toEqual({ debit: '0.00', credit: '1100.00' });
    expect(await declared()).toBe('1100');
    // The first round is paid; then 30,000 of revenue is cancelled: 800 in all, 300 less, of
    // which 100 is still owed and 200 is to recover.
    await book([
      { account: '4418', side: 'D', amount: '1000.00', openItem: item },
      { account: '5121', side: 'C', amount: '1000.00' },
    ]);
    await book([
      { account: '704', side: 'D', amount: '30000.00' },
      { account: '5121', side: 'C', amount: '30000.00' },
    ]);
    const third = await propose(4);
    expect(lines(third)).toEqual(['D 4418 100.00', 'D 4418 200.00', 'C 698 300.00']);
    expect(third.effect!.openItems.map((entry) => entry.normalSide)).toEqual(['D']);
    await post(third);
    expect(await balance()).toEqual({ debit: '200.00', credit: '0.00' });
    expect(await declared()).toBe('800');
    // The tax account holds the same 200, owed to the company for the quarter.
    const held = await s.invoke<{
      items: { type: string; period: string | null; bani?: string; amount?: string }[];
    }>(s.owner, 'taxaccount.position', { date: '2026-12-31' });
    expect(held.items).toEqual([
      expect.objectContaining({ account: '4418', type: 'micro', period: '2026-Q4' }),
    ]);
    expect(JSON.stringify(held.items)).toContain('-200.00');
    // 10,000 more: 900 in all; the 100 comes off what is to recover.
    await sell('V-3', '10000.00', '2100.00', '12100.00');
    const fourth = await propose(5);
    expect(lines(fourth)).toEqual(['D 698 100.00', 'C 4418 100.00']);
    expect(fourth.effect!.openItems).toEqual([]);
    await post(fourth);
    expect(await balance()).toEqual({ debit: '100.00', credit: '0.00' });
    // The cost holds the same 900.
    expect((await s.trialBalance()).rows.find((row) => row.account === '698')?.closing).toEqual({
      debit: '900.00',
      credit: '0.00',
    });
  }, 120_000);

  test('a quarter booked twice whole is put right by a new round, paid or not', async () => {
    const { s, sell, propose, post, book, balance, declared } = await rounds();
    await sell('V-1', '100000.00', '21000.00', '121000.00');
    const first = await post(await propose(1));
    // The tax once more on the quarter's item, as a second whole round left it.
    const item = first.effect!.openItems[0]!.id;
    await book([
      { account: '698', side: 'D', amount: '1000.00' },
      { account: '4418', side: 'C', amount: '1000.00', openItem: item },
    ]);
    const round = await propose(2);
    expect(lines(round)).toEqual(['D 4418 1000.00', 'C 698 1000.00']);
    const paid = await book([
      { account: '4418', side: 'D', amount: '2000.00', openItem: item },
      { account: '5121', side: 'C', amount: '2000.00' },
    ]);
    // Paid meanwhile: the approval of what was seen no longer stands, and the 1,000 is to recover.
    expect((await s.refused(post(round)))?.code).toBe('STALE');
    const revised = await s.revise('tax.micro', round, {
      quarter: '2026-Q4',
      date: '2026-12-31',
      authorityId: first.effect!.openItems[0]!.partyId,
      round: 2,
    });
    expect(revised.effect!.openItems.map((entry) => entry.normalSide)).toEqual(['D']);
    await post(revised);
    expect(paid.status).toBe('posted');
    expect(await balance()).toEqual({ debit: '1000.00', credit: '0.00' });
    expect(await declared()).toBe('1000');
  }, 120_000);

  test('a filed D100 is not to correct because its tax was paid, and is once the tax changes', async () => {
    const { s, sell, propose, post, book, file, corrections, correct } = await rounds();
    await sell('V-1', '100000.00', '21000.00', '121000.00');
    const first = await post(await propose(1));
    await file();
    expect(await corrections()).toEqual([]);
    // The inputs of a quarter computed once: its entry and the declarant, as D100s filed before a
    // quarter could have several rounds recorded them.
    const inputs = () =>
      s.db.read((tx) => d100Declaration().inputs(tx, s.owner.companyId, '2026-12'));
    const recorded = await s.db.read(async (tx) => {
      const { readSet } = await loadState(tx, s.owner.companyId, { entries: [first.entry!.id] });
      const seller = await sellerDetails(tx, s.owner.companyId);
      return hashOf([...readSet, { kind: 'party', id: seller!.partyId, version: seller!.hash }]);
    });
    expect(hashOf(await inputs())).toBe(recorded);
    await book([
      { account: '4418', side: 'D', amount: '1000.00', openItem: first.effect!.openItems[0]!.id },
      { account: '5121', side: 'C', amount: '1000.00' },
    ]);
    expect(hashOf(await inputs())).toBe(recorded);
    expect(await corrections()).toEqual([]);
    // Another quarter's tax, computed in December too, is not this D100's.
    await book(
      [
        { account: '5121', side: 'D', amount: '50000.00' },
        { account: '704', side: 'C', amount: '50000.00' },
      ],
      { date: '2026-08-20' },
    );
    const third = await s.propose('tax.micro', {
      quarter: '2026-Q3',
      date: '2026-12-31',
      authorityId: first.effect!.openItems[0]!.partyId,
    });
    await post(third);
    expect(await corrections()).toEqual([]);
    // A note on an item of its own changes no return until someone says which period it corrects:
    // it waits once, on itself.
    const own = await correct('C', '150.00');
    const notes = () => s.work(s.owner, { kinds: ['taxaccount.note'] });
    expect(await corrections()).toEqual([]);
    const waiting = await notes();
    expect(waiting).toMatchObject([
      {
        subject: { kind: 'entry', id: own.entry!.id },
        severity: 'warn',
        period: '2026-12',
        next: [
          {
            operation: 'questions.ask',
            inputHint: {
              kind: 'tax.correction',
              subject: { kind: 'entry', id: own.entry!.id },
              params: { tax: 'micro', amount: '150.00', periods: ['2026-Q3', '2026-Q4'] },
            },
          },
          { operation: 'questions.answer' },
        ],
      },
    ]);
    expect(waiting[0]!.message).toContain(`nota nr. ${own.entry!.number} din 2026-12-31`);
    const { id: questionId } = await s.invoke<{ id: string }>(s.owner, 'questions.ask', {
      kind: 'tax.correction',
      subject: { kind: 'entry', id: own.entry!.id },
      params: { tax: 'micro' },
    });
    const say = (value: unknown) => s.invoke(s.owner, 'questions.answer', { questionId, value });
    await say({ unknown: true });
    expect(await notes()).toHaveLength(1);
    await say({ period: '2026-Q4', evidenceId: (await s.evidence('nota-corectie.pdf')).id });
    expect((await corrections()).map((item) => item.period)).toEqual(['2026-12']);
    expect(await notes()).toEqual([]);
    await say({ none: true, reason: 'Garanție restituită' });
    expect(await corrections()).toEqual([]);
    expect(await notes()).toEqual([]);
    // A note of a person on the quarter's item changes the tax declared.
    await book([
      { account: '698', side: 'D', amount: '100.00' },
      { account: '4418', side: 'C', amount: '100.00', openItem: first.effect!.openItems[0]!.id },
    ]);
    expect((await corrections()).map((item) => item.period)).toEqual(['2026-12']);
  }, 180_000);

  test('a person’s correction on an item of its own is seen, and asked about when it does not settle the tax', async () => {
    const { s, sell, propose, post, book, balance, declared, prepare, correct, input } =
      await rounds();
    await sell('V-1', '100000.00', '21000.00', '121000.00');
    const first = await post(await propose(1));
    const item = first.effect!.openItems[0]!.id;
    await book([
      { account: '698', side: 'D', amount: '1000.00' },
      { account: '4418', side: 'C', amount: '1000.00', openItem: item },
    ]);
    // 600 of the 1,000 too much, by hand: which quarter it corrects is not in the books.
    const partial = await correct('D', '600.00');
    const asked = await propose(2);
    expect(asked.effect).toBeNull();
    const issue = asked.issues.find(({ code }) => code === 'TAX_CORRECTION')!;
    expect(issue.message).toContain(`nr. ${partial.entry!.number} din 2026-12-31`);
    expect(JSON.stringify(await s.refused(prepare()))).toContain('D100_CORRECTION');
    const { question } = issue.details as { question: Record<string, unknown> };
    const { id: answer } = await s.invoke<{ id: string }>(s.owner, 'questions.ask', question);
    await s.invoke(s.owner, 'questions.answer', {
      questionId: answer,
      value: { period: '2026-Q4', evidenceId: (await s.evidence('nota-corectie.pdf')).id },
    });
    expect(await declared()).toBe('1400');
    const rest = await s.invoke<ProposalView>(s.owner, 'tax.micro.revise', {
      proposalId: asked.id,
      version: asked.version,
      input: input({ round: 2 }),
      basis: { answers: [answer] },
    });
    expect(lines(rest)).toEqual(['D 4418 400.00', 'C 698 400.00']);
    await post(rest);
    expect(await declared()).toBe('1000');
    expect(await balance()).toEqual({ debit: '0.00', credit: '1000.00' });
  }, 180_000);

  test('a correction by hand that puts the tax right leaves nothing to book, and D100 declares it', async () => {
    const { sell, propose, post, book, balance, declared, correct } = await rounds();
    await sell('V-1', '100000.00', '21000.00', '121000.00');
    const first = await post(await propose(1));
    await book([
      { account: '698', side: 'D', amount: '1000.00' },
      {
        account: '4418',
        side: 'C',
        amount: '1000.00',
        openItem: first.effect!.openItems[0]!.id,
      },
    ]);
    await correct('D', '1000.00');
    expect(codes(await propose(2))).toContain('TAX_UNCHANGED');
    expect(await declared()).toBe('1000');
    expect(await balance()).toEqual({ debit: '0.00', credit: '1000.00' });
  }, 180_000);

  test('a note that follows a late invoice is asked about by D100, and never declared short in silence', async () => {
    const { s, sell, propose, post, balance, declared, prepare, correct, input } = await rounds();
    await sell('V-1', '50000.00', '10500.00', '60500.00');
    await post(await propose(1));
    expect(await declared()).toBe('500');
    // 15,000 more, and its 150 of tax booked by hand: 4418 holds the 650 owed.
    await sell('V-2', '15000.00', '3150.00', '18150.00');
    const note = await correct('C', '150.00');
    expect(await balance()).toEqual({ debit: '0.00', credit: '650.00' });
    const unchanged = await propose(2);
    expect(codes(unchanged)).toEqual(['MICRO_EMPLOYEE', 'TAX_UNCHANGED']);
    expect(unchanged.issues[1]!.message).toContain('D100 întreabă');
    // The last computation says 500: D100 asks instead of declaring it.
    const refusal = (await s.refused(prepare())) as unknown as {
      details: { problems: { code: string; details: { questions: Record<string, unknown>[] } }[] };
    };
    const problem = refusal.details.problems.find(({ code }) => code === 'D100_CORRECTION')!;
    expect(problem.details.questions).toMatchObject([
      {
        kind: 'tax.correction',
        subject: { kind: 'entry', id: note.entry!.id },
        params: { tax: 'micro', amount: '150.00', periods: ['2026-Q4'] },
      },
    ]);
    const { id: questionId } = await s.invoke<{ id: string }>(
      s.owner,
      'questions.ask',
      problem.details.questions[0]!,
    );
    const say = (value: unknown) => s.invoke(s.owner, 'questions.answer', { questionId, value });
    const evidenceId = (await s.evidence('nota-corectie.pdf')).id;
    // Only a quarter the books compute may be named; whoever does not know leaves it asked.
    expect(await s.refused(say({ period: '2026-Q3', evidenceId }))).not.toBeNull();
    await say({ unknown: true });
    expect(JSON.stringify(await s.refused(prepare()))).toContain('D100_CORRECTION');
    await say({ period: '2026-Q4', evidenceId });
    expect(await declared()).toBe('650');
    // Said to be of no quarter, it is declared by none, and D100 and the round name it.
    await say({ none: true, reason: 'Garanție' });
    const { steps } = (await prepare()) as unknown as {
      steps: { state: string; detail: string }[];
    };
    const summary = JSON.parse(steps.find(({ state }) => state === 'prepared')!.detail);
    expect(summary.taxNotesLeftOut).toBe(`nr. ${note.entry!.number} din 2026-12-31 (150.00 lei)`);
    const later = await s.invoke<ProposalView>(s.owner, 'tax.micro.revise', {
      proposalId: unchanged.id,
      version: unchanged.version,
      input: input({ round: 2 }),
      basis: { answers: [questionId] },
    });
    expect(codes(later)).toEqual(['MICRO_EMPLOYEE', 'TAX_NOTES_LEFT_OUT']);
    expect(lines(later)).toEqual(['D 698 150.00', 'C 4418 150.00']);
  }, 180_000);

  test('a note dated in the quarter is named by its round and its D100, and waits for its period', async () => {
    const { s, sell, propose, post, balance, declared, prepare, book, anaf } = await rounds();
    await sell('V-1', '50000.00', '10500.00', '60500.00');
    // The quarter's own 500, booked by hand a day before its end.
    const note = await book(
      [
        { account: '698', side: 'D', amount: '500.00' },
        { account: '4418', side: 'C', amount: '500.00', newItem: 'own' },
      ],
      { date: '2026-12-30', newItems: [{ ref: 'own', partyId: anaf.id }] },
    );
    const name = `nr. ${note.entry!.number} din 2026-12-30 (500.00 lei)`;
    const first = await propose(1);
    expect(codes(first)).toEqual(['MICRO_EMPLOYEE', 'TAX_NOTES_LEFT_OUT']);
    expect(first.issues[1]!.message).toContain(name);
    await post(first);
    // The books hold 1,000 and the D100 says 500: both the return and the worklist name the note.
    expect(await balance()).toEqual({ debit: '0.00', credit: '1000.00' });
    expect(await declared()).toBe('500');
    const { steps } = (await prepare()) as unknown as {
      steps: { state: string; detail: string }[];
    };
    const summary = JSON.parse(steps.find(({ state }) => state === 'prepared')!.detail);
    expect(summary.taxNotesLeftOut).toBe(name);
    const waiting = await s.work(s.owner, { kinds: ['taxaccount.note'] });
    expect(waiting.map((item) => item.subject.id)).toEqual([note.entry!.id]);
    const again = await propose(2);
    expect(codes(again)).toEqual(['MICRO_EMPLOYEE', 'TAX_NOTES_LEFT_OUT', 'TAX_UNCHANGED']);
  }, 180_000);

  test('a year whose result is zero is closed; one whose only sale was cancelled is not', async () => {
    const zero = await rounds();
    await zero.sell('V-1', '100000.00', '21000.00', '121000.00');
    await zero.post(await zero.propose(1));
    await zero.book([
      { account: '628', side: 'D', amount: '99000.00' },
      { account: '5121', side: 'C', amount: '99000.00' },
    ]);
    await zero.s.book('year.closeResult', {
      yearEnd: '2026-12-31',
      evidenceId: (await zero.s.evidence('inchidere.pdf')).id,
    });
    const after = await zero.propose(2);
    expect(codes(after)).toEqual(['YEAR_CLOSED']);
    expect(after.effect).toBeNull();

    // Last year's 20,000 leaves 121 in the year; the only sale is cancelled, reversed or by hand.
    // Reversed, a loss leaving 121 on its credit is no closing either.
    for (const [byHand, side] of [
      [false, 'D'],
      [true, 'D'],
      [false, 'C'],
    ] as const) {
      const { s, propose, book } = await rounds();
      await book([
        { account: '121', side, amount: '20000.00' },
        { account: '1171', side: side === 'D' ? 'C' : 'D', amount: '20000.00' },
      ]);
      const sale = await book([
        { account: '5121', side: 'D', amount: '5000.00' },
        { account: '704', side: 'C', amount: '5000.00' },
      ]);
      if (byHand)
        await book([
          { account: '704', side: 'D', amount: '5000.00' },
          { account: '5121', side: 'C', amount: '5000.00' },
        ]);
      else
        await s.book('ledger.reverse', {
          entryId: sale.entry!.id,
          date: '2026-12-31',
          reason: 'Factură anulată integral',
          evidenceId: (await s.evidence('nota.pdf')).id,
          method: 'black',
        });
      expect(codes(await propose(1))).toEqual(['MICRO_EMPLOYEE', 'ZERO_TAX']);
    }
  }, 240_000);

  test('once the year is closed the tax is not taken back; the closing reversed, it computes', async () => {
    const { s, sell, propose, post } = await rounds();
    await sell('V-1', '100000.00', '21000.00', '121000.00');
    await post(await propose(1));
    const closing = await s.book('year.closeResult', {
      yearEnd: '2026-12-31',
      evidenceId: (await s.evidence('inchidere.pdf')).id,
    });
    const after = await propose(2);
    expect(codes(after)).toContain('YEAR_CLOSED');
    expect(after.effect).toBeNull();
    await s.book('ledger.reverse', {
      entryId: closing.entry!.id,
      date: '2026-12-31',
      reason: 'Închidere reluată',
      evidenceId: (await s.evidence('nota.pdf')).id,
      method: 'black',
    });
    expect(codes(await propose(3))).toContain('TAX_UNCHANGED');
  }, 180_000);

  test('a quarter taxed as micro moves to the profit tax once its round is reversed', async () => {
    const { s, sell, propose, post, record, anaf } = await rounds();
    await sell('V-1', '100000.00', '21000.00', '121000.00');
    const round = await post(await propose(1));
    await record('income_tax', 'profit', '2026-10-01');
    await record('profit.system', 'quarterly', '2026-10-01');
    expect(codes(await propose(2))).toContain('NOT_MICRO');
    await s.book('ledger.reverse', {
      entryId: round.entry!.id,
      date: '2026-12-31',
      reason: 'Impozit pe profit din trimestrul IV',
      evidenceId: (await s.evidence('nota.pdf')).id,
      method: 'black',
    });
    const profit = await s.propose('tax.profit', {
      period: '2026',
      date: '2026-12-31',
      authorityId: anaf.id,
    });
    expect(codes(profit)).not.toContain('YEAR_CLOSED');
    const { rows } = await s.trialBalance();
    expect(rows.find((row) => row.account === '4418')?.closing).toEqual({
      debit: '0.00',
      credit: '0.00',
    });
  }, 180_000);

  test('a quarter paid as micro moves to the profit tax with a note that takes its tax back', async () => {
    const { s, sell, propose, post, book, correct, declared, record, balance } = await rounds();
    await sell('V-1', '100000.00', '21000.00', '121000.00');
    const round = await post(await propose(1));
    await book([
      {
        account: '4418',
        side: 'D',
        amount: '1000.00',
        openItem: round.effect!.openItems[0]!.id,
      },
      { account: '5121', side: 'C', amount: '1000.00' },
    ]);
    await record('income_tax', 'profit', '2026-10-01');
    // Its item is settled: the round itself is not reversed any more.
    const reversal = await s.propose('ledger.reverse', {
      entryId: round.entry!.id,
      date: '2026-12-31',
      reason: 'Impozit pe profit din trimestrul IV',
      evidenceId: (await s.evidence('nota.pdf')).id,
      method: 'black',
    });
    expect(codes(reversal)).toEqual(['OPEN_ITEM_REVERSED']);
    const note = await correct('D', '1000.00');
    expect(await balance()).toEqual({ debit: '1000.00', credit: '0.00' });
    const { id } = await s.invoke<{ id: string }>(s.owner, 'questions.ask', {
      kind: 'tax.correction',
      subject: { kind: 'entry', id: note.entry!.id },
      params: { tax: 'micro' },
    });
    await s.invoke(s.owner, 'questions.answer', {
      questionId: id,
      value: { period: '2026-Q4', evidenceId: (await s.evidence('nota-corectie.pdf')).id },
    });
    expect(await declared()).toBe('0');
  }, 180_000);

  test('a reversed round is computed whole again', async () => {
    const { s, sell, propose, post } = await rounds();
    await sell('V-1', '100000.00', '21000.00', '121000.00');
    const first = await post(await propose(1));
    await s.book('ledger.reverse', {
      entryId: first.entry!.id,
      date: '2026-12-31',
      reason: 'Calcul greșit',
      evidenceId: (await s.evidence('nota.pdf')).id,
      method: 'black',
    });
    expect(lines(await propose(1))).toEqual(['D 698 1000.00', 'C 4418 1000.00']);
  });
});

describe('D100 from the books', () => {
  official(
    "declares the quarter's micro tax in its last month and passes ANAF's validator",
    async () => {
      const { s, sell, tax } = await micro('micro', new DukIntegrator(dist));
      await s.invoke(s.owner, 'sales.seller.record', {
        details: {
          name: 'Exemplu Servicii SRL',
          vatId: 'RO18547290',
          address: {
            lines: ['Str. Lungă 10'],
            city: 'Galați',
            subdivision: 'RO-GL',
            country: 'RO',
          },
        },
      });
      await sell('V-9', '120000.00', '25200.00', '145200.00');
      const proposal = await tax();
      await s.post(await s.approve(proposal, s.reviewer, ['MICRO_EMPLOYEE']));
      const prepare = (options: Record<string, unknown>) =>
        s.invoke<{ state: string; steps: { detail: string | null }[] }>(
          s.owner,
          'declarations.prepare',
          {
            kind: 'D100',
            period: '2026-12',
            options: {
              declarant: { lastName: 'Popescu', firstName: 'Ana', role: 'Administrator' },
              ...options,
            },
          },
        );
      expect(JSON.stringify(await s.refused(prepare({})))).toContain('D100_DUE');
      const prepared = await prepare({ fourthQuarterDue: 'june' });
      expect(JSON.parse(prepared.steps[0]!.detail!).obligations).toEqual(['micro']);
      expect([prepared.state, prepared.steps.at(-1)?.detail ?? null]).toEqual([
        'validated_official',
        null,
      ]);
    },
    120_000,
  );
});

describe('a tax booked only by hand', () => {
  /** 160 lei withheld on a dividend and a person's own note on the micro tax. */
  async function books(tax: 'micro' | 'profit', withDividend = true) {
    const { s, anaf } = await micro(tax);
    const book = async (
      date: string,
      booked: [string, 'D' | 'C', string][],
      extra: Record<string, unknown> = {},
    ) =>
      s.book(
        'ledger.general',
        journal(
          (await s.evidence('nota.pdf')).id,
          booked.map(([account, side, amount]) => ({ account, side, amount })),
          { date, ...extra },
        ),
      );
    if (withDividend) {
      await book(
        '2026-01-01',
        [
          ['5121', 'D', '3000.00'],
          ['1012', 'C', '1000.00'],
          ['1171', 'C', '2000.00'],
        ],
        { purpose: 'opening' },
      );
      const person = await s.invoke<{ id: string }>(s.owner, 'parties.create', {
        kind: 'ro_individual',
        country: 'RO',
        name: 'Popescu Ana',
      });
      const distributed = await s.book('dividends.distribute', {
        date: '2026-03-10',
        evidenceId: (await s.evidence('hotarare.pdf')).id,
        shareholders: [{ partyId: person.id, amount: '1000.00' }],
      });
      await s.book('dividends.withhold', {
        distributionEntryId: distributed.entry!.id,
        openItem: distributed.effect!.openItems[0]!.id,
        date: '2026-03-20',
        gross: '1000.00',
        authorityId: anaf.id,
      });
    }
    const [expense, account] = tax === 'micro' ? ['698', '4418'] : ['691', '4411'];
    const noted = async (date: string) =>
      s.book(
        'ledger.general',
        journal(
          (await s.evidence('nota-impozit.pdf')).id,
          [
            { account: expense, side: 'D', amount: '500.00' },
            { account, side: 'C', amount: '500.00', newItem: 'tax' },
          ],
          { date, newItems: [{ ref: 'tax', partyId: anaf.id }] },
        ),
      );
    await s.invoke(s.owner, 'sales.seller.record', {
      details: {
        name: 'Exemplu Servicii SRL',
        vatId: 'RO18547290',
        address: { lines: ['Str. Lungă 10'], city: 'Galați', subdivision: 'RO-GL', country: 'RO' },
      },
    });
    const prepare = () =>
      s.invoke<{ evidenceId: string; steps: { detail: string }[] }>(
        s.owner,
        'declarations.prepare',
        {
          kind: 'D100',
          period: '2026-03',
          options: { declarant: { lastName: 'Popescu', firstName: 'Ana', role: 'Administrator' } },
        },
      );
    const xml = async () => {
      const { evidenceId } = await prepare();
      const { base64 } = await s.invoke<{ base64: string }>(s.owner, 'evidence.get', {
        id: evidenceId,
      });
      return Buffer.from(base64, 'base64').toString();
    };
    const say = async (entryId: string, value: unknown) => {
      const { id } = await s.invoke<{ id: string }>(s.owner, 'questions.ask', {
        kind: 'tax.correction',
        subject: { kind: 'entry', id: entryId },
        params: { tax },
      });
      await s.invoke(s.owner, 'questions.answer', { questionId: id, value });
    };
    return { s, noted, prepare, xml, say };
  }
  type Problems = {
    problems: { code: string; message: string; details?: { questions: unknown[] } }[];
  };

  test('the D100 names the note, then declares it or leaves it out as a person says', async () => {
    for (const tax of ['micro', 'profit'] as const) {
      const { s, noted, prepare, xml, say } = await books(tax);
      const note = await noted('2026-03-31');
      const refused = (await s.refused(prepare()))?.details as Problems;
      expect(refused.problems.map((problem) => problem.code)).toEqual(['D100_CORRECTION']);
      expect(refused.problems[0]!.message).toContain(`nr. ${note.entry!.number} din 2026-03-31`);
      expect(refused.problems[0]!.details!.questions).toMatchObject([
        { kind: 'tax.correction', subject: { id: note.entry!.id } },
      ]);
      // The worklist asks the same, though no quarter was ever computed.
      const waiting = await s.work(s.owner, { kinds: ['taxaccount.note'] });
      expect(waiting).toMatchObject([
        {
          subject: { kind: 'entry', id: note.entry!.id },
          next: [
            {
              operation: 'questions.ask',
              inputHint: { params: { periods: expect.arrayContaining(['2026-Q1']) } },
            },
            { operation: 'questions.answer' },
          ],
        },
      ]);
      await say(note.entry!.id, { unknown: true });
      expect((await s.refused(prepare()))?.details).toMatchObject({
        problems: [{ code: 'D100_CORRECTION' }],
      });
      await say(note.entry!.id, {
        period: '2026-Q1',
        evidenceId: (await s.evidence('calcul.pdf')).id,
      });
      expect(await s.work(s.owner, { kinds: ['taxaccount.note'] })).toEqual([]);
      const declared = await xml();
      expect(declared).toContain('suma_dat="160"');
      expect(declared).toContain('suma_dat="500"');
      await say(note.entry!.id, { none: true, reason: 'Garanție' });
      const without = await xml();
      expect(without).toContain('suma_dat="160"');
      expect(without).not.toContain('suma_dat="500"');
    }
  }, 120_000);

  test('a quarter with nothing but the note is declared once its period is said', async () => {
    const { s, noted, prepare, xml, say } = await books('micro', false);
    const note = await noted('2026-04-20');
    expect((await s.refused(prepare()))?.details).toMatchObject({
      problems: [{ code: 'D100_CORRECTION' }],
    });
    await say(note.entry!.id, {
      period: '2026-Q1',
      evidenceId: (await s.evidence('calcul.pdf')).id,
    });
    expect(await xml()).toContain('suma_dat="500"');
  }, 60_000);
});
