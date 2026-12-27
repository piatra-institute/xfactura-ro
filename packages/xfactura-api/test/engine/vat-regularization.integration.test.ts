import { afterAll, describe, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import type { DeclarationValidator } from '../../source/engine/adapters/declaration-validator';
import type { ActionView } from '../../source/engine/kernel/actions';
import {
  february,
  formerRateBooks,
  regularizationBooks,
  summaryOf,
  type RegularizationBooks,
} from './fixtures/vat-regularization';
import { invoiceXml, type XmlInput } from './fixtures/invoice';
import { cui, january, vatBooks } from './fixtures/vat-carry';

const open: { s: { dispose(): Promise<void> } }[] = [];
afterAll(async () => {
  await Promise.all(open.map(({ s }) => s.dispose()));
});
const accepts: DeclarationValidator = {
  id: 'validator de test',
  validate: async () => ({ ok: true, messages: [] }),
  pdf: async () => ({ ok: false, messages: [] }),
} as unknown as DeclarationValidator;
const start = async (cash = false) => {
  const books = await regularizationBooks(cash, accepts);
  open.push(books);
  await books.fact('tax.facilities', 'none', '2026-01-01');
  return books;
};
type Issue = { code: string; severity: string; message: string };
const preview = (books: RegularizationBooks, treatment: string, input: unknown) =>
  books.s.invoke<{
    issues: Issue[];
    effect: {
      date: string;
      taxEntries: {
        direction: string;
        taxPeriod: string;
        exigibility: string | null;
        amount: string;
        attributes: Record<string, string>;
      }[];
    } | null;
  }>(books.s.owner, 'proposals.preview', { treatment, input });
const stops = (issues: Issue[]) => issues.filter((issue) => issue.severity === 'block');
const findings = (view: ActionView) =>
  (view.preview as { findings: { code: string; severity?: string }[] }).findings;
const reversal = (books: RegularizationBooks, entryId: string, date: string) => ({
  entryId,
  date,
  method: 'red',
  reason: 'Factură înregistrată greșit',
  evidenceId: books.evidenceId,
});

describe('VAT of a period whose D300 ANAF holds', () => {
  test('a January statement booked after January’s return: all booked, January closed, February right to the leu', async () => {
    const books = await start(true);
    const { s } = books;
    expect(summaryOf(await books.accepted()).balances).toEqual({ R41_2: 0, R42_2: 0 });
    const { collected, paid } = await books.statement();
    const [deferred, chargeable] = collected.effect!.taxEntries;
    expect([deferred!.taxPeriod, deferred!.exigibility]).toEqual([january, null]);
    expect([collected.effect!.date, chargeable!.taxPeriod, chargeable!.exigibility]).toEqual([
      '2026-01-26',
      february,
      '2026-01-26',
    ]);
    expect(chargeable!.attributes.regularizes).toBe(january);
    expect(paid.effect!.taxEntries[0]!.attributes.regularizes).toBe(january);
    const said = collected.issues.find((issue) => issue.code === 'VAT_REGULARIZED')!;
    expect(said.message).toContain('rândul 16');
    expect(said.message).toContain('dobânzi și penalități de întârziere');
    const deducted = paid.issues.find((issue) => issue.code === 'VAT_REGULARIZED')!;
    expect(deducted.message).toContain('rândul 33');
    expect(deducted.message).not.toContain('dobânzi');

    expect(findings(await s.close(january)).filter((item) => item.severity === 'block')).toEqual(
      [],
    );
    expect((await s.closeApproved(january)).status).toBe('executed');

    await books.invoice('sale', 'V3', '2026-02-05', {
      net: '2000.00',
      tax: '420.00',
      gross: '2420.00',
    });
    await s.invoke(s.owner, 'treasury.createAccount', {
      kind: 'cash',
      name: 'Casierie',
      currency: 'RON',
      ledgerAccount: '5311',
      openedOn: '2026-01-01',
    });
    await books.cashEntry('receipt', 'V3', '2420.00', '2026-02-10');

    const [asked] = await books.problems(february);
    expect(asked!.code).toBe('VAT_REGULARIZATIONS');
    expect(asked!.message).toContain('dobânzi și penalități de întârziere');
    expect(asked!.details!.items).toMatchObject([
      { entryId: collected.entry!.id, period: january, row: '16', base: '1000.00', vat: '210.00' },
      { entryId: paid.entry!.id, period: january, row: '33', base: '1000.00', vat: '210.00' },
    ]);
    // Confirming one of them does not confirm the other.
    const [left] = await books.problems(february, {
      confirmedRegularizations: [collected.entry!.id],
    });
    expect(left!.details!.entries).toEqual([paid.entry!.id]);
    const artifact = await books.confirmed(february);
    const summary = summaryOf(artifact);
    expect(summary.rows).toMatchObject({
      R9_1: 2000,
      R9_2: 420,
      R16_1: 1000,
      R16_2: 210,
      R30_1: 1000,
      R30_2: 210,
    });
    expect(summary.rows.R22_1).toBeUndefined();
    expect(summary.balances).toEqual({ R41_2: 420, R42_2: 0 });
    expect(summary.regularizations).toHaveLength(2);
    // The settlement owes what the return says.
    const settled = await books.settleVat(february, '2026-02-28', artifact.evidenceId);
    expect(
      settled
        .effect!.lines.filter((line) => line.account === '4423')
        .map((line) => [line.side, line.amount]),
    ).toEqual([['C', '420.00']]);
    // January's collected VAT stays in January's D394, February's holds its own only.
    const journal = await s.invoke<{ rows: { originalPeriod: string | null; vat: string }[] }>(
      s.owner,
      'vat.journal',
      { direction: 'output', from: february, to: february },
    );
    expect(
      journal.rows.filter((row) => row.originalPeriod).map((row) => [row.originalPeriod, row.vat]),
    ).toEqual([[january, '210.00']]);
  });

  test('a forgotten sale and a late purchase of an ordinary payer', async () => {
    const books = await start();
    await books.accepted();
    const sale = await books.invoice('sale', 'V2', '2026-01-25');
    const purchase = await books.invoice('purchase', 'C2', '2026-01-20', {
      net: '500.00',
      tax: '105.00',
      gross: '605.00',
    });
    expect(sale.effect!.date).toBe('2026-01-25');
    const { rows, balances } = summaryOf(await books.confirmed(february));
    expect(rows).toMatchObject({ R16_1: 1000, R16_2: 210, R30_1: 500, R30_2: 105 });
    expect([rows.R9_1, rows.R22_1]).toEqual([undefined, undefined]);
    expect(balances).toEqual({ R41_2: 105, R42_2: 0 });
    expect(purchase.effect!.taxEntries[0]!.taxPeriod).toBe(february);
  });

  test('nothing is regularized while the period’s return is not filed', async () => {
    const books = await start();
    const { effect, issues } = await books.invoice('sale', 'V2', '2026-01-25');
    expect(effect!.taxEntries[0]).toMatchObject({ taxPeriod: january });
    expect(effect!.taxEntries[0]!.attributes.regularizes).toBeUndefined();
    expect(issues.map((issue) => issue.code)).not.toContain('VAT_REGULARIZED');
    expect(summaryOf(await books.prepare('D300', january)).rows).toMatchObject({
      R9_1: 2000,
      R9_2: 420,
      R22_1: 1000,
      R22_2: 210,
    });
  });

  test('VAT not chargeable yet, and a purchase without deduction, are not stopped', async () => {
    const books = await start(true);
    await books.accepted();
    const sale = await books.document('sale', 'V2', '2026-01-25');
    const deferred = await preview(books, 'invoices.recognize', {
      documentId: sale.id,
      account: '704',
    });
    expect(stops(deferred.issues)).toEqual([]);
    expect(deferred.effect!.taxEntries[0]).toMatchObject({ taxPeriod: january, exigibility: null });
    expect((await books.invoice('sale', 'V4', '2026-01-26')).entry).not.toBeNull();
    const none = await books.invoice('purchase', 'C2', '2026-01-20', {}, { deduction: 'none' });
    expect(none.issues.find((issue) => issue.code === 'VAT_REGULARIZED')!.message).toContain(
      'nu dă drept de deducere',
    );
    expect(await books.problems(february)).toEqual([]);
    expect(summaryOf(await books.prepare('D300', february)).rows.R30_1).toBeUndefined();
  });

  test('a storno of a declared entry corrects it; booked again right, only the difference is left', async () => {
    const books = await start();
    await books.accepted();
    const wrong = reversal(books, books.v1.entry!.id, '2026-02-10');
    const storno = await books.post('ledger.reverse', wrong);
    expect(storno.effect!.taxEntries[0]!.attributes).toMatchObject({
      regularizes: january,
      regularizesOn: '2026-01-10',
      correctsTaxPeriod: january,
    });
    expect(storno.issues.find((issue) => issue.code === 'VAT_REGULARIZED')!.severity).toBe('ack');
    const again = await books.post('invoices.recognize', {
      documentId: books.v1.documentId,
      account: '7015',
    });
    expect(again.effect!.taxEntries[0]).toMatchObject({ taxPeriod: february });
    const { rows, balances } = summaryOf(await books.confirmed(february));
    expect([rows.R16_1, rows.R16_2, rows.R9_1]).toEqual([0, 0, undefined]);
    expect(balances).toEqual({ R41_2: 0, R42_2: 0 });
  });

  test('a credit note of February: its own row for an event, the regularization row for an error', async () => {
    const books = await start();
    await books.accepted();
    const note = await books.document('sale', 'NC1', '2026-02-12', {
      credit: true,
      originalNumber: 'V1',
      originalDate: '2026-01-10',
      net: '100.00',
      tax: '21.00',
      gross: '121.00',
    });
    const input = {
      documentId: note.id,
      originalDocumentId: books.v1.documentId,
      account: '704',
    };
    const asked = await preview(books, 'invoices.credit', input);
    expect(asked.issues.find((issue) => issue.code === 'CREDIT_CAUSE')!.severity).toBe('ack');
    expect(asked.effect!.taxEntries[0]!.attributes.regularizes).toBeUndefined();
    const event = await preview(books, 'invoices.credit', { ...input, cause: 'event' });
    expect(event.issues.map((issue) => issue.code)).not.toContain('CREDIT_CAUSE');
    const error = await books.post('invoices.credit', { ...input, cause: 'error' });
    expect(error.effect!.taxEntries[0]!.attributes).toMatchObject({
      regularizes: january,
      listedIn: february,
    });
    const { rows } = summaryOf(await books.confirmed(february));
    expect([rows.R16_1, rows.R16_2, rows.R9_1]).toEqual([-100, -21, undefined]);
  });

  test('a credit note on a distance sale of a filed period asks the same, and an error goes to rd. 18', async () => {
    const books = await start();
    await books.fact('vat.distance', 'origin', '2026-01-01');
    const before = await books.s.invoke<{ id: string }>(books.s.owner, 'questions.ask', {
      kind: 'year.figures',
      subject: { kind: 'year', id: '2025' },
      params: { year: 2025, figures: ['distanceTurnover'] },
    });
    await books.s.invoke(books.s.reviewer, 'questions.answer', {
      questionId: before.id,
      value: { values: { distanceTurnover: '0.00' }, evidenceIds: [books.evidenceId] },
    });
    const document = async (input: XmlInput) => {
      const xml = invoiceXml({
        company: cui,
        direction: 'sale',
        counterparty: '0000000000000',
        country: 'DE',
        net: '100.00',
        tax: '21.00',
        gross: '121.00',
        ...input,
      });
      const { id } = await books.s.invoke<{ id: string }>(books.s.owner, 'evidence.record', {
        filename: `${input.number}.xml`,
        mediaType: 'application/xml',
        base64: Buffer.from(xml).toString('base64'),
      });
      return books.s.invoke<{ id: string }>(books.s.owner, 'invoices.import', { evidenceId: id });
    };
    const sold = await document({ number: 'D1', date: '2026-01-20' });
    const input = { account: '707', supply: 'distance_goods' };
    await books.post('invoices.euConsumer', { ...input, documentId: sold.id });
    await books.accepted();
    await books.settleVat(january, '2026-01-31', books.evidenceId);
    const note = await document({
      number: 'NCD1',
      date: '2026-02-10',
      credit: true,
      originalNumber: 'D1',
      originalDate: '2026-01-20',
    });
    const credit = { ...input, documentId: note.id, originalDocumentId: sold.id };
    const asked = await preview(books, 'invoices.euConsumer', credit);
    const issue = asked.issues.find(({ code }) => code === 'CREDIT_CAUSE')!;
    expect(issue).toMatchObject({ severity: 'ack', path: 'cause' });
    expect(issue.message).toContain('decontul depus pentru ianuarie 2026');
    expect(asked.effect!.taxEntries[0]!.attributes.regularizes).toBeUndefined();
    const event = await preview(books, 'invoices.euConsumer', { ...credit, cause: 'event' });
    expect(event.issues.map(({ code }) => code)).not.toContain('CREDIT_CAUSE');
    expect(event.effect!.taxEntries[0]!.attributes.regularizes).toBeUndefined();
    const error = await books.post('invoices.euConsumer', { ...credit, cause: 'error' });
    expect(error.effect!.taxEntries[0]!.attributes).toMatchObject({
      regularizes: january,
      listedIn: february,
    });
    const { rows } = summaryOf(await books.confirmed(february));
    expect([rows.R16_2, rows.R65_1, rows.R65_2, rows.R64_1]).toEqual([
      undefined,
      -100,
      -21,
      undefined,
    ]);
  });

  test('what to do while ANAF’s answer is missing, and before the return is filed', async () => {
    const books = await start();
    const artifact = await books.prepare('D300', january);
    await books.authorize(artifact.id);
    const { id } = await books.document('sale', 'V2', '2026-01-25');
    const late = async () =>
      stops(
        (await preview(books, 'invoices.recognize', { documentId: id, account: '704' })).issues,
      );
    const [locked] = await late();
    expect(locked!.code).toBe('TAX_PERIOD_LOCKED');
    expect(locked!.message).toContain('înregistrați depunerea și răspunsul ANAF');
    expect(locked!.message).toContain('redeschideți perioada');
    await books.step(artifact.id, ...books.filing);
    const [waiting] = await late();
    expect(waiting!.code).toBe('VAT_RETURN_WAITING');
    await books.step(artifact.id, 'rejected');
    expect((await late())[0]!.code).toBe('TAX_PERIOD_LOCKED');
  });

  test('filed periods in a row: the first return not filed carries it', async () => {
    const books = await start();
    await books.accepted();
    await books.accepted(february);
    const sale = await books.invoice('sale', 'V2', '2026-01-25');
    expect(sale.effect!.taxEntries[0]).toMatchObject({
      taxPeriod: '2026-03',
      attributes: { regularizes: january },
    });
    // Its own storno, in the same open period, goes back out on the same row.
    const storno = await books.post(
      'ledger.reverse',
      reversal(books, sale.entry!.id, '2026-02-20'),
    );
    expect(storno.effect!.taxEntries[0]).toMatchObject({
      taxPeriod: '2026-03',
      attributes: { regularizes: january },
    });
  });
});

describe('the other returns of the two periods', () => {
  const d394 = {
    caen: '6201',
    phone: '0236123456',
    representative: {
      name: 'Popescu Ana',
      role: 'Administrator',
      address: 'Galați, Str. Lungă 10',
    },
    preparer: { kind: 'company', cui: '14399840', name: 'Contabil SRL', capacity: 'Împuternicit' },
    consultation: true,
    affiliates: false,
    outsideSeries: {
      allocated: [{ series: 'V', first: '1' }],
      issued: [{ series: 'V', first: '1', last: '9' }],
      invoices: 2,
    },
  };
  const xml = async (books: RegularizationBooks, evidenceId: string) =>
    Buffer.from(
      (await books.s.invoke<{ base64: string }>(books.s.owner, 'evidence.get', { id: evidenceId }))
        .base64,
      'base64',
    ).toString();
  const listed = async (books: RegularizationBooks, period: string) => {
    const text = await xml(books, (await books.prepare('D394', period, d394)).evidenceId);
    return [...text.matchAll(/<op1 [^>]*tip="L"[^>]*baza="(-?\d+)"/g)].map((found) => found[1]);
  };

  test('D394 keeps a late sale and the storno of an error in January, a credit note in its own month', async () => {
    const books = await start();
    await books.accepted();
    await books.invoice('sale', 'V2', '2026-01-25', {
      net: '3000.00',
      tax: '630.00',
      gross: '3630.00',
    });
    expect(await listed(books, january)).toEqual(['4000']);
    await books.post('ledger.reverse', reversal(books, books.v1.entry!.id, '2026-02-10'));
    expect(await listed(books, january)).toEqual(['3000']);
    await books.invoice('sale', 'V3', '2026-02-05');
    expect(await listed(books, february)).toEqual(['1000']);
  });

  test('services in the EU: rd. 4 and 8, the VAT deducted in rd. 31, and January’s D390', async () => {
    const books = await start();
    await books.accepted();
    const foreign = async (
      direction: 'sale' | 'purchase',
      number: string,
      country: string,
      counterparty: string,
      net: string,
    ) => {
      const { id } = await books.document(direction, number, '2026-01-22', {
        category: 'AE',
        rate: '0',
        tax: '0.00',
        net,
        gross: net,
        country,
        counterparty,
      });
      return books.post('invoices.crossBorder', {
        documentId: id,
        account: direction === 'sale' ? '704' : '628',
        supply: 'services_general_rule',
      });
    };
    const bought = await foreign('purchase', 'IE-1', 'IE', 'IE6388047V', '500.00');
    const sold = await foreign('sale', 'V-DE', 'DE', 'DE123456788', '800.00');
    const said = bought.issues.find((issue) => issue.code === 'VAT_REGULARIZED')!.message;
    expect(said).toContain('rândurile 8, 23');
    expect(said).toContain('D390');
    expect(said).not.toContain('dobânzi');
    const { rows, balances } = summaryOf(await books.confirmed(february));
    expect(rows).toMatchObject({ R4_1: 800, R8_1: 500, R8_2: 105, R28_2: 105 });
    expect([rows.R3_1, rows.R7_1, rows.R7_1_1]).toEqual([undefined, undefined, undefined]);
    expect(balances).toEqual({ R41_2: 0, R42_2: 0 });

    const d390 = async (month: string) =>
      [
        ...(await xml(books, (await books.prepare('D390', month)).evidenceId)).matchAll(
          /<operatie [^>]*baza="(-?\d+)"/g,
        ),
      ]
        .map((found) => found[1])
        .toSorted();
    expect(await d390(january)).toEqual(['500', '800']);
    // Accepted, then filed again: ticked as rectifying, and filled in whole.
    const first = await books.prepare('D390', january);
    expect(await xml(books, first.evidenceId)).toContain('d_rec="0"');
    await books.authorize(first.id);
    await books.step(first.id, ...books.filing, 'accepted');
    // The storno of an error leaves the month it was declared in.
    await books.post('ledger.reverse', reversal(books, sold.entry!.id, '2026-02-10'));
    expect(await d390(january)).toEqual(['500']);
    const again = await books.s.invoke<{ evidenceId: string }>(
      books.s.owner,
      'declarations.prepare',
      {
        kind: 'D390',
        period: january,
        options: { declarant: { lastName: 'Popescu', firstName: 'Ana', role: 'Administrator' } },
        supersedesId: first.id,
      },
    );
    expect(await xml(books, again.evidenceId)).toContain('d_rec="1"');
  });

  test('the D406 of January says that no text gives the tax code of what a later return declares', async () => {
    const books = await start();
    await books.accepted();
    await books.invoice('sale', 'V2', '2026-01-25');
    const artifact = await books.prepare('D406', january, {
      contact: { firstName: 'Ana', lastName: 'Popescu', phone: '0236000000' },
    });
    expect(summaryOf(artifact).notices!.map((item) => item.code)).toEqual(['D406_REGULARIZED']);
  });
});

describe('a D300 filed outside xFactura', () => {
  const figures = { payable: 0, negative: 6300, refundRequested: false, booksComplete: true };

  const large = { net: '30000.00', tax: '6300.00', gross: '36300.00' };

  test('the next return starts from its rd. 46, with no return prepared here', async () => {
    const books = await start();
    await books.invoice('purchase', 'C2', '2026-01-20', large);
    await books.filedOutside(january, figures);
    expect(summaryOf(await books.prepare('D300', february)).rows.R38_2).toBe(6300);
    // A later answer replaces the figures, and what was prepared from the first is stale.
    const prepared = await books.prepare('D300', february);
    await books.filedOutside(january, { ...figures, refundRequested: true });
    expect(summaryOf(await books.prepare('D300', february)).rows.R38_2).toBeUndefined();
    const { s } = books;
    const request = await s.invoke<ActionView>(s.owner, 'declarations.authorize.request', {
      artifactId: prepared.id,
    });
    expect(findings(request).map((item) => item.code)).toContain('STALE');
    // No second return is filed for January.
    const beside = await books.prepare('D300', january);
    const again = await s.invoke<ActionView>(s.owner, 'declarations.authorize.request', {
      artifactId: beside.id,
    });
    expect(findings(again).map((item) => item.code)).toEqual(['VAT_RETURN_FILED']);
  });

  test('its rd. 45 is carried as far as the books still owe it, and the rest is said', async () => {
    const books = await start();
    await books.invoice('sale', 'V2', '2026-01-25');
    await books.filedOutside(january, { ...figures, payable: 210, negative: 0 });
    // Not settled, nothing says what was paid of it: the return waits, naming what ends it.
    expect(await books.problems(february)).toMatchObject([
      {
        code: 'PREVIOUS_UNSETTLED',
        details: { periods: [january], treatment: 'vat.settle', input: { period: january } },
      },
    ]);
    await books.settleVat(january, '2026-01-31', books.evidenceId);
    const summary = summaryOf(await books.prepare('D300', february));
    expect([summary.rows.R35_2, summary.notices]).toEqual([210, undefined]);
  });

  const waiting = async (books: RegularizationBooks) =>
    (await books.s.work(books.s.owner)).filter((item) => item.kind === 'vat.filedOutside');
  /** The VAT entries of the books, by period. */
  const booked = async (books: RegularizationBooks) => {
    const rows = await books.s.db.read((tx) =>
      tx.all<{ period: string; bani: string }>(sql`
        select tax_period as period, cast(sum(case direction when 'output' then tax_bani
          else -deductible_bani end) as text) as bani
        from acc_tax_entries where exigibility is not null group by tax_period`),
    );
    return Object.fromEntries(rows.map((row) => [row.period, Number(row.bani) / 100]));
  };
  /** January filed outside with V2 (rd. 45: 210) while the books hold V1 and C1. */
  const incomplete = { ...figures, payable: 210, negative: 0, booksComplete: false };

  test('while the books do not hold all it declares, each operation says whether it held it', async () => {
    const books = await start();
    const asked = await books.filedOutside(january, incomplete);
    const { id } = await books.document('sale', 'V2', '2026-01-25');
    const input = { documentId: id, account: '704' };
    const unsaid = await preview(books, 'invoices.recognize', input);
    expect(stops(unsaid.issues)).toMatchObject([
      {
        code: 'VAT_FILED_CONTENT',
        details: {
          question: {
            kind: 'vat.filedContent',
            subject: { kind: 'operation', id: `document:${id}` },
            params: { period: january },
          },
        },
      },
    ]);
    // The difference refuses the next return, and the worklist says what ends it.
    const [problem] = await books.problems(february);
    expect(problem).toMatchObject({
      code: 'OUTSIDE_VAT_DIFFERS',
      details: {
        differences: [{ period: january, filed: '210.00', books: '0.00', difference: '210.00' }],
      },
    });
    expect(await waiting(books)).toMatchObject([
      { subject: { id: january }, details: { filed: '210.00', books: '0.00' } },
    ]);
    // Held: it stays in January, and no return prepared here declares it again.
    await books.content(id, january, true);
    const held = await books.post('invoices.recognize', input);
    expect(held.effect!.taxEntries[0]).toMatchObject({
      taxPeriod: january,
      attributes: { filedReturn: 'held' },
    });
    expect(held.issues.map((issue) => issue.code)).toContain('VAT_IN_FILED_RETURN');
    // Left out: the first return not filed declares it, on the regularization rows.
    const other = await books.document('sale', 'V3', '2026-01-26', {
      net: '100.00',
      tax: '21.00',
      gross: '121.00',
    });
    await books.content(other.id, january, false);
    const left = await books.post('invoices.recognize', { documentId: other.id, account: '704' });
    expect(left.effect!.taxEntries[0]).toMatchObject({
      taxPeriod: february,
      attributes: { regularizes: january },
    });
    expect(left.effect!.taxEntries[0]!.attributes.filedReturn).toBeUndefined();
    await books.settleVat(january, '2026-01-31', books.evidenceId);
    const { rows } = summaryOf(await books.confirmed(february));
    expect([rows.R16_2, rows.R9_2]).toEqual([21, undefined]);
    // Nothing differs any more: the item waits for the person to say the books are complete.
    const [item] = await waiting(books);
    expect(item!.next.map((step) => step.operation)).toEqual(['questions.ask', 'questions.answer']);
    await books.s.invoke(books.s.reviewer, 'questions.answer', {
      questionId: asked,
      value: {
        registrationNumber: 'INTERNT-400000001-2026',
        submittedOn: '2026-02-24',
        evidenceId: books.evidenceId,
        ...incomplete,
        booksComplete: true,
      },
    });
    expect(await waiting(books)).toEqual([]);
  });

  test('a purchase that deducts nothing is asked nothing', async () => {
    const books = await start();
    await books.filedOutside(january, incomplete);
    const bought = await books.invoice('purchase', 'C2', '2026-01-20', {}, { deduction: 'none' });
    expect(bought.effect!.taxEntries[0]!.taxPeriod).toBe(january);
  });

  test('a return authorized here and filed outside with more: its record decides, not the lock', async () => {
    const books = await start();
    const artifact = await books.prepare('D300', january);
    await books.authorize(artifact.id);
    const { id } = await books.document('sale', 'V2', '2026-01-25');
    const input = { documentId: id, account: '704' };
    expect(stops((await preview(books, 'invoices.recognize', input)).issues)).toMatchObject([
      { code: 'TAX_PERIOD_LOCKED' },
    ]);
    await books.filedOutside(january, incomplete);
    await books.content(id, january, true);
    await books.post('invoices.recognize', input);
    expect(await booked(books)).toEqual({ [january]: 210 });
    await books.settleVat(january, '2026-01-31', books.evidenceId);
    const { rows } = summaryOf(await books.prepare('D300', february));
    expect([rows.R16_2, rows.R9_2]).toEqual([undefined, undefined]);
  });

  test('a return recorded outside beside one ANAF accepted here changes nothing', async () => {
    const books = await start();
    await books.accepted();
    await books.filedOutside(january, incomplete);
    const late = await books.invoice('sale', 'V2', '2026-01-25');
    expect(late.effect!.taxEntries[0]).toMatchObject({
      taxPeriod: february,
      attributes: { regularizes: january },
    });
  });

  test('a period filed outside takes nothing from another: the first return not filed does', async () => {
    const books = await start();
    await books.accepted();
    await books.filedOutside(february, { ...figures, negative: 0, booksComplete: false });
    const late = await books.invoice('sale', 'V2', '2026-01-25');
    expect(late.effect!.taxEntries[0]).toMatchObject({
      taxPeriod: '2026-03',
      attributes: { regularizes: january },
    });
    expect(summaryOf(await books.confirmed('2026-03')).rows.R16_2).toBe(210);
  });

  describe('a storno cancels an operation where it was declared, whatever the order', () => {
    const complete = { ...incomplete, booksComplete: true };
    const orders: [
      string,
      (books: RegularizationBooks, storno: (date: string) => Promise<unknown>) => Promise<void>,
    ][] = [
      [
        'the books complete first',
        async (books, storno) => {
          await books.filedOutside(january, complete);
          await storno('2026-02-10');
        },
      ],
      [
        'stornoed in January before',
        async (books, storno) => {
          await storno('2026-01-31');
          await books.filedOutside(january, complete);
        },
      ],
      [
        'stornoed in February, never complete',
        async (_books, storno) => void (await storno('2026-02-10')),
      ],
    ];
    for (const [name, step] of orders)
      test(name, async () => {
        const books = await start();
        await books.filedOutside(january, incomplete);
        const { id } = await books.document('sale', 'V2', '2026-01-25');
        await books.content(id, january, true);
        const input = { documentId: id, account: '704' };
        const first = await books.post('invoices.recognize', input);
        await step(books, (date) =>
          books.post('ledger.reverse', reversal(books, first.entry!.id, date)),
        );
        expect(await booked(books)).toEqual({ [january]: 210, [february]: -210 });
        await books.post('invoices.recognize', { ...input, account: '7015' });
        expect(await booked(books)).toEqual({ [january]: 210, [february]: 0 });
        await books.settleVat(january, '2026-01-31', books.evidenceId);
        const { rows, balances } = summaryOf(await books.confirmed(february));
        expect([rows.R16_1, rows.R16_2, rows.R9_1]).toEqual([0, 0, undefined]);
        // January's 210 is settled and not paid: rd. 38 alone.
        expect(balances).toEqual({ R41_2: 210, R42_2: 0 });
      });
  });

  test('an operation booked before the filing and left out is cancelled in its period, then declared', async () => {
    const books = await start();
    const extra = await books.invoice('sale', 'V2', '2026-01-25');
    // The return filed on the portal held V1 and C1 only.
    await books.filedOutside(january, { ...figures, negative: 0, booksComplete: false });
    const [problem] = await books.problems(february);
    expect(problem).toMatchObject({
      code: 'OUTSIDE_VAT_DIFFERS',
      details: { differences: [{ difference: '-210.00' }] },
    });
    const back = reversal(books, extra.entry!.id, '2026-02-10');
    expect(stops((await preview(books, 'ledger.reverse', back)).issues)).toMatchObject([
      { code: 'VAT_FILED_CONTENT' },
    ]);
    await books.content(extra.documentId, january, false);
    await books.post('ledger.reverse', back);
    expect(await booked(books)).toEqual({ [january]: 0 });
    await books.post('invoices.recognize', { documentId: extra.documentId, account: '704' });
    expect(await booked(books)).toEqual({ [january]: 0, [february]: 210 });
    expect(summaryOf(await books.confirmed(february)).rows.R16_2).toBe(210);
  });

  test('an answer given wrong is corrected: the storno follows the new one', async () => {
    const books = await start();
    await books.filedOutside(january, { ...figures, negative: 0, booksComplete: false });
    const { id } = await books.document('sale', 'V2', '2026-01-25');
    await books.content(id, january, true);
    const input = { documentId: id, account: '704' };
    const first = await books.post('invoices.recognize', input);
    await books.content(id, january, false);
    await books.post('ledger.reverse', reversal(books, first.entry!.id, '2026-02-10'));
    await books.post('invoices.recognize', input);
    expect(await booked(books)).toEqual({ [january]: 0, [february]: 210 });
  });

  test('books said to be complete and different: the answer is put right first, then the bookings', async () => {
    const books = await start();
    const { id } = await books.document('sale', 'V2', '2026-01-25');
    const input = { documentId: id, account: '704' };
    await books.filedOutside(january, { ...incomplete, booksComplete: true });
    // The message says the order, and the item offers its first step.
    const [problem] = await books.problems(february);
    expect(problem!.message).toContain('Întâi completați din nou înregistrarea depunerii');
    const [item] = await waiting(books);
    expect(item!.next.map((step) => step.operation)).toEqual([
      'questions.ask',
      'questions.answer',
      'declarations.prepare',
    ]);
    expect(stops((await preview(books, 'invoices.recognize', input)).issues)).toMatchObject([
      {
        code: 'VAT_RETURN_DIFFERS',
        details: {
          period: january,
          question: {
            kind: 'obligation.filed',
            subject: { kind: 'obligation', id: `D300/${january}` },
            params: { kind: 'D300', period: january },
          },
        },
      },
    ]);
    await books.filedOutside(january, incomplete);
    await books.content(id, january, true);
    await books.post('invoices.recognize', input);
    await books.settleVat(january, '2026-01-31', books.evidenceId);
    expect(summaryOf(await books.confirmed(february)).rows.R35_2).toBe(210);
  });

  test('the storno of an operation wrongly said to be in the return waits for the answer', async () => {
    const books = await start();
    const extra = await books.invoice('sale', 'V2', '2026-01-25');
    await books.filedOutside(january, { ...figures, negative: 0, booksComplete: false });
    await books.content(extra.documentId, january, true);
    const back = reversal(books, extra.entry!.id, '2026-02-10');
    expect(stops((await preview(books, 'ledger.reverse', back)).issues)).toMatchObject([
      { code: 'VAT_FILED_CONTENT_DOUBT', details: { period: january, difference: '-210.00' } },
    ]);
    await books.content(extra.documentId, january, false);
    await books.post('ledger.reverse', back);
    expect(await booked(books)).toEqual({ [january]: 0 });
    expect(await books.problems(february)).toEqual([]);
  });

  test('a return accepted here and recorded outside with other figures contradicts itself', async () => {
    const books = await start();
    await books.invoice('sale', 'V2', '2026-01-25');
    const { balances } = summaryOf(await books.accepted());
    expect(balances.R41_2).toBe(210);
    await books.settleVat(january, '2026-01-31', books.evidenceId);
    await books.filedOutside(january, { ...figures, payable: 500, negative: 0 });
    expect((await books.problems(february)).map(({ code }) => code)).toEqual([
      'PREVIOUS_CONTRADICTED',
    ]);
    const items = await waiting(books);
    expect(items.map((item) => [item.subject.id, item.next[0]!.operation])).toEqual([
      [january, 'questions.ask'],
    ]);
    expect(items[0]!.message).toContain('se contrazic');
    // The same figures say nothing new.
    await books.filedOutside(january, { ...figures, payable: 210, negative: 0 });
    expect(await waiting(books)).toEqual([]);
    expect(summaryOf(await books.prepare('D300', february)).rows.R35_2).toBe(210);
  });

  test('a person who checked confirms a difference with a reason, while it stays the same', async () => {
    const books = await start();
    // Contradictory figures, said to be complete: still never in silence.
    await books.filedOutside(january, { ...figures, payable: 500, negative: 0 });
    const reason = 'Diferența este corectată de ANAF prin decizie de îndreptare.';
    const given = { period: january, difference: '500.00', reason };
    for (const wrong of [
      { ...given, difference: '-500.00' },
      { ...given, period: '2025-12' },
    ])
      expect(
        (await books.problems(february, { confirmedOutside: [wrong] })).map(({ code }) => code),
      ).toEqual(['OUTSIDE_VAT_DIFFERS']);
    expect(
      await books.s.refused(
        books.prepare('D300', february, { confirmedOutside: [{ ...given, reason: 'da' }] }),
      ),
    ).not.toBeNull();
    const prepared = await books.prepare('D300', february, { confirmedOutside: [given] });
    const said = summaryOf(prepared);
    expect(said.notices![0]).toMatchObject({ code: 'OUTSIDE_VAT_CONFIRMED' });
    expect(said.notices![0]!.message).toContain(reason);
    // Confirmed on a return that stands, later ones do not ask again.
    expect(await waiting(books)).toHaveLength(1);
    await books.authorize(prepared.id);
    expect(await waiting(books)).toEqual([]);
    expect(summaryOf(await books.prepare('D300', '2026-03')).notices![0]!.code).toBe(
      'OUTSIDE_VAT_CONFIRMED',
    );
    // Another difference is another question.
    await books.filedOutside(january, { ...figures, payable: 600, negative: 0 });
    expect((await books.problems('2026-03')).map(({ code }) => code)).toEqual([
      'OUTSIDE_VAT_DIFFERS',
    ]);
  });

  test('a difference the rounding of the rows explains is said, not refused', async () => {
    const books = await start();
    await books.filedOutside(january, { ...figures, payable: 3, negative: 0 });
    const { notices } = summaryOf(await books.prepare('D300', february));
    expect(notices!.map((item) => item.code)).toContain('OUTSIDE_VAT_ROUNDING');
    expect(await waiting(books)).toEqual([]);
  });

  test('what an earlier return left unpaid on the day it was filed is part of its balance', async () => {
    const books = await start();
    await books.invoice('sale', 'V2', '2026-01-25');
    await books.accepted();
    await books.invoice('sale', 'V3', '2026-02-05');
    // Rd. 45 of February: its 210 and January's 210, not paid yet.
    await books.filedOutside(february, { ...figures, payable: 420, negative: 0 });
    const waits = async () =>
      (await books.problems('2026-03')).map(({ code, details }): unknown => [code, details]);
    const unsettled = (periods: string[]) => [
      [
        'PREVIOUS_UNSETTLED',
        { periods, treatment: 'vat.settle', input: { period: periods[0], round: 1 } },
      ],
    ];
    expect(await waits()).toEqual(unsettled([january, february]));
    await books.settleVat(january, '2026-01-31', books.evidenceId);
    expect(await waits()).toEqual(unsettled([february]));
    await books.settleVat(february, '2026-02-28', books.evidenceId);
    expect(await books.problems('2026-03')).toEqual([]);
    await books.filedOutside(february, { ...figures, payable: 210, negative: 0 });
    expect((await books.problems('2026-03'))[0]).toMatchObject({
      details: { differences: [{ period: february, books: '420.00', difference: '-210.00' }] },
    });
  });

  test('its two balances exclude each other, and a refund needs more than 5,000 lei', async () => {
    const books = await start();
    const { s } = books;
    for (const wrong of [
      { payable: 10 },
      { negative: 5000, refundRequested: true },
      { booksComplete: undefined },
    ])
      expect(await s.refused(books.filedOutside(january, { ...figures, ...wrong }))).not.toBeNull();
  });
});

describe('VAT at a rate of before 1 August 2025, chargeable in 2026', () => {
  test('a credit note goes on rd. 16, a purchase’s on rd. 33', async () => {
    const books = await formerRateBooks(false, accepts);
    open.push(books);
    const { rows } = summaryOf(await books.prepare('D300', january, 0));
    expect([rows.R16_1, rows.R16_2, rows.R69_1]).toEqual([-200, -38, undefined]);
    expect([rows.R30_1, rows.R30_2, rows.R74_1, rows.R28_2]).toEqual([
      -100,
      -19,
      undefined,
      undefined,
    ]);
  });

  test('a 2025 invoice collected or paid in 2026 under VAT on collection does too', async () => {
    const books = await formerRateBooks(true, accepts);
    open.push(books);
    const { rows } = summaryOf(await books.prepare('D300', january, 0));
    expect([rows.R16_1, rows.R16_2]).toEqual([2000, 380]);
    expect([rows.R30_1, rows.R30_2, rows.R28_2]).toEqual([1000, 190, undefined]);
  });
});

test('credit notes on purchases whose VAT was not deducted leave rd. 30 negative, and it is said', async () => {
  const books = await start();
  const cost = await books.invoice('purchase', 'C2', '2026-01-14', {}, { deduction: 'none' });
  await books.accepted();
  const note = await books.document('purchase', 'NC2', '2026-02-15', {
    credit: true,
    originalNumber: 'C2',
    originalDate: '2026-01-14',
    net: '700.00',
    tax: '147.00',
    gross: '847.00',
  });
  await books.post('invoices.credit', {
    documentId: note.id,
    originalDocumentId: cost.documentId,
    account: '628',
  });
  const { rows, notices } = summaryOf(await books.confirmed(february));
  expect([rows.R22_2, rows.R28_2]).toEqual([-147, undefined]);
  expect(notices!.map(({ code }) => code)).toEqual(['D300_DEDUCTED_NEGATIVE']);
});

test('the storno of a collection or a payment speaks of the payment, not of a credit note', async () => {
  const books = await start(true);
  const { collected, paid } = await books.statement();
  await books.accepted();
  for (const [entry, words] of [
    [
      collected.entry!.id,
      'Confirmați că încasarea a fost înregistrată greșit sau a fost returnată',
    ],
    [paid.entry!.id, 'Confirmați că plata a fost înregistrată greșit sau a fost returnată'],
  ] as const) {
    const { issues } = await preview(books, 'ledger.reverse', reversal(books, entry, '2026-02-10'));
    const found = issues.find((issue) => issue.code === 'VAT_REGULARIZED')!;
    expect(found.severity).toBe('ack');
    expect(found.message).toContain(words);
    expect(found.message).not.toContain('nota de credit');
  }
});

test('from quarterly to monthly returns, the last quarter’s rd. 46 reaches January’s rd. 41', async () => {
  const books = await vatBooks(2025, false, accepts);
  open.push(books);
  const { s } = books;
  await books.fact('vat.period', 'quarterly', '2025-01-01');
  await books.fact('vat.period', 'monthly', '2026-01-01');
  await books.opening([
    { account: '5121', side: 'D', amount: '50000.00' },
    { account: '1012', side: 'C', amount: '50000.00' },
  ]);
  await s.invoke(s.owner, 'years.create', {
    kind: 'financial',
    label: '2026',
    from: '2026-01-01',
    to: '2026-12-31',
  });
  const { id } = await books.doc({
    direction: 'purchase',
    number: 'C1',
    date: '2025-12-10',
    note: undefined,
    net: '30000.00',
    tax: '6300.00',
    gross: '36300.00',
  });
  await books.post('invoices.recognize', { documentId: id, account: '628' });
  const quarter = (await books.prepare('D300', '2025-Q4')) as { id: string } & Awaited<
    ReturnType<typeof books.prepare>
  >;
  const request = await s.invoke<ActionView>(s.owner, 'declarations.authorize.request', {
    artifactId: quarter.id,
  });
  await s.invoke(s.reviewer, 'actions.approve', {
    id: request.id,
    previewHash: request.previewHash,
  });
  await s.invoke(s.reviewer, 'actions.execute', { id: request.id });
  expect(summaryOf(quarter).balances.R42_2).toBe(6300);
  expect(summaryOf(await books.prepare('D300', january)).rows.R38_2).toBe(6300);
});

test('from monthly to quarterly returns, March’s rd. 46 reaches the second quarter’s rd. 41', async () => {
  const books = await start();
  await books.fact('vat.period', 'quarterly', '2026-04-01');
  await books.invoice('purchase', 'C2', '2026-02-10', {
    net: '30000.00',
    tax: '6300.00',
    gross: '36300.00',
  });
  await books.accepted();
  await books.accepted(february);
  expect(summaryOf(await books.accepted('2026-03')).balances.R42_2).toBe(6300);
  expect(summaryOf(await books.prepare('D300', '2026-Q2')).rows.R38_2).toBe(6300);
  // Forgotten in March, declared in the quarter's return.
  const sale = await books.invoice('sale', 'V2', '2026-03-25');
  expect(sale.effect!.taxEntries[0]).toMatchObject({
    taxPeriod: '2026-Q2',
    attributes: { regularizes: '2026-03' },
  });
});

test('a period no longer the company’s own is not settled by the app: rd. 38 is whole, and it is said', async () => {
  const books = await start();
  await books.accepted();
  await books.accepted(february);
  await books.invoice('sale', 'V2', '2026-03-10');
  await books.accepted('2026-03');
  // Recorded late: March's return is filed, and its VAT waits for a person to close it.
  await books.fact('vat.period', 'quarterly', '2026-01-01');
  const [asked, ...others] = await books.problems('2026-Q2');
  expect([asked!.code, others]).toEqual(['D300_VAT_OUTSIDE', []]);
  const { question } = asked!.details as unknown as { question: Record<string, unknown> };
  const { id } = await books.s.invoke<{ id: string }>(books.s.owner, 'questions.ask', question);
  const value = { value: 'separately' };
  await books.s.invoke(books.s.reviewer, 'questions.answer', { questionId: id, value });
  const { rows, notices } = summaryOf(await books.prepare('D300', '2026-Q2'));
  expect(rows.R35_2).toBe(210);
  expect(notices!.map(({ code }) => code)).toEqual(['PREVIOUS_BY_HAND']);
});
