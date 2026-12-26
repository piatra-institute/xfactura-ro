import { afterAll, describe, expect, test } from 'bun:test';
import path from 'node:path';
import { s1005Field } from 'xfactura-core/ro/annual/s1005';
import { DukIntegrator } from '../../source/engine/adapters/declaration-validator';
import { answerAnnual } from './fixtures/annual';
import { invoiceXml } from './fixtures/invoice';
import { journal, scenario, type Scenario } from './scenario';

const open: Scenario[] = [];
afterAll(async () => {
  await Promise.all(open.map((s) => s.dispose()));
});

const dist = path.join(import.meta.dir, '../../../..', '.validators/anaf/dist');
const official = DukIntegrator.available(dist) && Bun.which('java') ? test : test.skip;
const cui = '18547290';
const options = {
  entity: {
    tradeRegister: 'J17/123/2010',
    ownership: 35,
    caen: '6210',
    caenActual: '6210',
    caenVersion: 2025,
    largeTaxpayer: false,
    branch: false,
    economicInterestGroup: false,
    netAssetsBelowHalfCapital: false,
    phone: '0236000000',
  },
  administrator: 'Popescu Ana',
  preparer: { name: 'Ionescu Maria', quality: 22, membership: '12345', cif: '14399840' },
  approved: true,
  // The supplier and the VAT payable are due within a year.
  rows: { '401': { F10: '13' }, '404': { F10: '13' }, '4423': { F10: '13' } },
};
type Artifact = {
  id: string;
  state: string;
  steps: { state: string; detail: string | null; evidenceId: string | null }[];
};

/** 2025, the company's first year: 10,000 lei of capital paid in, a 10,000-lei sale and a
 * 2,000-lei purchase in November with their VAT settled, the result closed and 400 lei set aside
 * as legal reserve. `months` books every month too, and closes them all by hand or the year alone. */
async function firstYear(
  validator?: DukIntegrator,
  opening = false,
  laptop = false,
  months?: 'open' | 'byHand',
) {
  const s = await scenario({
    year: 2025,
    cui,
    ...(validator ? { declarationValidator: validator } : {}),
  });
  open.push(s);
  await s.invoke(s.owner, 'profile.record', {
    axis: 'vat.status',
    value: 'normal_vat',
    effectiveFrom: '2025-01-01',
    evidenceId: (await s.evidence('certificat.pdf')).id,
  });
  await s.invoke(s.owner, 'sales.seller.record', {
    details: {
      name: 'Exemplu Servicii SRL',
      vatId: `RO${cui}`,
      address: { lines: ['Str. Lungă 10'], city: 'Galați', subdivision: 'RO-GL', country: 'RO' },
    },
  });
  await s.book(
    'ledger.general',
    journal(
      (await s.evidence('capital.pdf')).id,
      [
        { account: '5121', side: 'D', amount: '10000.00' },
        { account: '1012', side: 'C', amount: '10000.00' },
      ],
      opening ? { date: '2025-01-01', purpose: 'opening' } : { date: '2025-01-15' },
    ),
  );
  const invoice = async (number: string, extra: Record<string, string>, account: string) => {
    const { id } = await s.invoke<{ id: string }>(s.owner, 'evidence.record', {
      filename: `${number}.xml`,
      mediaType: 'application/xml',
      base64: Buffer.from(
        invoiceXml({ company: cui, number, date: '2025-11-10', ...extra }),
      ).toString('base64'),
    });
    const document = await s.invoke<{ id: string }>(s.owner, 'invoices.import', { evidenceId: id });
    await s.book('invoices.recognize', { documentId: document.id, account });
  };
  await invoice(
    'V-1',
    { direction: 'sale', net: '10000.00', tax: '2100.00', gross: '12100.00' },
    '704',
  );
  await invoice('F-1', { net: '2000.00', tax: '420.00', gross: '2420.00' }, '628');
  const anaf = await s.invoke<{ id: string }>(s.owner, 'parties.create', {
    kind: 'ro_public_institution',
    country: 'RO',
    name: 'ANAF',
  });
  const settle = async (month: string) =>
    s.post(
      await s.approve(
        await s.propose('vat.settle', {
          period: month,
          date: `${month}-${month === '2025-03' ? '31' : '30'}`,
          authorityId: anaf.id,
          evidenceId: (await s.evidence(`decont-tva-${month}.pdf`)).id,
        }),
      ),
    );
  if (laptop) {
    // A 6,000-lei laptop bought in March (19% VAT until July 2025) on 404, depreciated over 36
    // months from April.
    await invoice(
      'F-LAPTOP',
      { date: '2025-03-10', rate: '19', net: '6000.00', tax: '1140.00', gross: '7140.00' },
      '214',
    );
    const [document] = await s.list<{ id: string; number: string }>(s.owner, 'documents.list', {});
    await s.invoke(s.owner, 'assets.register', {
      number: 'MF-001',
      name: 'Laptop',
      catalogCode: '2.2.9',
      account: '214',
      depreciationAccount: '2814',
      value: '6000.00',
      lifeMonths: 36,
      fiscalLifeMonths: 36,
      commissionedOn: '2025-03-15',
      documentId: document!.id,
      evidenceId: (await s.evidence('pv-punere-in-functiune.pdf')).id,
    });
    await settle('2025-03');
    for (let month = 4; month <= 12; month++)
      await s.post(
        await s.approve(
          await s.propose('assets.depreciate', { month: `2025-${String(month).padStart(2, '0')}` }),
        ),
      );
  }
  await settle('2025-11');
  const note = async () => (await s.evidence('nota-inchidere.pdf')).id;
  if (months) await everyMonth(s, months === 'byHand');
  if (months !== 'byHand')
    await s.post(
      await s.approve(
        await s.propose('year.closeResult', { yearEnd: '2025-12-31', evidenceId: await note() }),
      ),
    );
  await s.post(
    await s.approve(
      await s.propose('year.legalReserve', {
        yearEnd: '2025-12-31',
        amount: months ? '839.00' : '400.00',
        evidenceId: await note(),
      }),
    ),
  );
  // The F30 chapters the books do not hold and the disclosures, answered as the owner would.
  const prepare = async (extra: Record<string, unknown> = {}, year = '2025') => {
    if (year === '2025') await answerAnnual(s, 'S1005', 2025, 10_000);
    return s.invoke<Artifact>(s.owner, 'declarations.prepare', {
      kind: 'S1005',
      period: year,
      options: { ...options, ...extra },
    });
  };
  return { s, prepare };
}

/** Revenue, leased staff and a sponsorship every month, and, by hand, each month's accounts of
 * classes 6 and 7 closed to 121 on its last day. */
async function everyMonth(s: Scenario, byHand: boolean) {
  const book = async (date: string, booked: ['D' | 'C', string, string][]) =>
    s.book(
      'ledger.general',
      journal(
        (await s.evidence(`nota-${date}.pdf`)).id,
        booked.map(([side, account, amount]) => ({ side, account, amount })),
        { date },
      ),
    );
  for (let month = 1; month <= 12; month++) {
    const m = `2025-${String(month).padStart(2, '0')}`;
    await book(`${m}-10`, [
      ['D', '5121', `${1000 + month}.00`],
      ['C', '704', `${1000 + month}.00`],
      ['D', '621', '100.00'],
      ['D', '6587', '50.00'],
      ['C', '5121', '150.00'],
    ]);
    if (!byHand) continue;
    const last = new Date(Date.UTC(2025, month, 0)).toISOString().slice(0, 10);
    const bani = (value: string) => BigInt(value.replace('.', ''));
    const text = (value: bigint) => `${value / 100n}.${String(value % 100n).padStart(2, '0')}`;
    const own = (await s.trialBalance('2025-01-01', last)).rows
      .filter((row) => /^[67]/.test(row.account))
      .map((row) => ({
        account: row.account,
        net: bani(row.closing.credit) - bani(row.closing.debit),
      }))
      .filter((row) => row.net !== 0n);
    const result = own.reduce((sum, row) => sum + row.net, 0n);
    await book(last, [
      ...own.map((row): ['D' | 'C', string, string] => [
        row.net > 0n ? 'D' : 'C',
        row.account,
        text(row.net > 0n ? row.net : -row.net),
      ]),
      [result > 0n ? 'C' : 'D', '121', text(result > 0n ? result : -result)],
    ]);
  }
}

/** The XML's value of a form's row and column. */
const cell = (xml: string, form: 'F10' | 'F20' | 'F40', row: string, column: number) =>
  new RegExp(`\\b${s1005Field(form, row, column)}="(-?\\d+)"`).exec(xml)?.[1];

describe('S1005 from the books', () => {
  test('the balance sheet from the closing balances, the profit and loss account from the year’s turnover', async () => {
    const { s, prepare } = await firstYear();
    const artifact = await prepare();
    expect(artifact.state).toBe('prepared');
    expect(JSON.parse(artifact.steps[0]!.detail!)).toMatchObject({
      year: 2025,
      previous: 'none',
    });
    const xml = Buffer.from(
      await s.objects.get(s.company.id, (artifact as unknown as { xmlHash: string }).xmlHash),
    ).toString('utf8');
    // Net turnover 10,000 lei and the profit of 8,000 lei; no previous year.
    expect(cell(xml, 'F20', '01', 2)).toBe('10000');
    expect(cell(xml, 'F20', '08', 2)).toBe('8000');
    expect(cell(xml, 'F20', '01', 1)).toBe('0');
    // Cash at bank, and the debts due within a year: the supplier and the VAT payable.
    expect(cell(xml, 'F10', '08', 2)).toBe('10000');
    expect(cell(xml, 'F10', '13', 2)).toBe('4100');
  });

  test('what the books leave open is a problem, never a default', async () => {
    const { s, prepare } = await firstYear();
    const problems = async (operation: Promise<unknown>) =>
      (
        (await s.refused(operation))?.details as { problems: { code: string }[] } | undefined
      )?.problems.map((problem) => problem.code);
    // Without the debts' maturity the form cannot place 401 and 4423.
    expect(await problems(prepare({ rows: {} }))).toEqual(['S1005_SPLIT', 'S1005_SPLIT']);
    // Rows the books give cannot be typed in.
    expect(await problems(prepare({ informative: { F20: { '01': [0, 10000] } } }))).toEqual([
      'S1005_BOOKS_ROW',
    ]);
    // The first year has no previous column to give.
    expect(await problems(prepare({ previous: { F20: { '01': 5000 } } }))).toEqual([
      'S1005_PREVIOUS',
    ]);
    // 2026 has no published format yet.
    expect((await s.refused(prepare({}, '2026')))?.code).toBe('FORMAT_GAP');
  });

  test('opened from a previous year kept elsewhere: its balance sheet from the opening entries, its result as filed', async () => {
    const { s, prepare } = await firstYear(undefined, true);
    expect(
      ((await s.refused(prepare()))?.details as { problems: { code: string }[] }).problems.map(
        (problem) => problem.code,
      ),
    ).toEqual(['S1005_PREVIOUS']);
    // 2024's 5,000 lei of services sold and bought, in F20 and in F30 chapter XIX, which ANAF's
    // rules tie to it.
    const artifact = await prepare({
      previous: { F20: { '01': 5000, '06': 5000 }, F30: { '168': 5000, '198': 5000 } },
    });
    expect(JSON.parse(artifact.steps[0]!.detail!)).toMatchObject({ previous: 'opening' });
    const xml = Buffer.from(
      await s.objects.get(s.company.id, (artifact as unknown as { xmlHash: string }).xmlHash),
    ).toString('utf8');
    expect(cell(xml, 'F10', '08', 1)).toBe('10000');
    expect(cell(xml, 'F20', '01', 1)).toBe('5000');
  });

  test('the statement of fixed assets from the books: the laptop bought and a year of its depreciation', async () => {
    const { s, prepare } = await firstYear(undefined, false, true);
    const artifact = await prepare();
    const xml = Buffer.from(
      await s.objects.get(s.company.id, (artifact as unknown as { xmlHash: string }).xmlHash),
    ).toString('utf8');
    // Rd. 11, other installations and furniture: 6,000 lei bought, nothing reduced.
    expect([1, 2, 3, 4, 5].map((column) => cell(xml, 'F40', '11', column))).toEqual([
      '0',
      '6000',
      '0',
      '0',
      '6000',
    ]);
    // Rd. 30, its depreciation: nine months of 6,000 / 36.
    expect([1, 2, 3, 4].map((column) => cell(xml, 'F40', '30', column))).toEqual([
      '0',
      '1500',
      '0',
      '1500',
    ]);
    expect(cell(xml, 'F10', '02', 2)).toBe('4500');
  });

  const both = async (validator?: DukIntegrator) => {
    const files: string[] = [];
    for (const months of ['open', 'byHand'] as const) {
      const { s, prepare } = await firstYear(validator, false, true, months);
      const artifact = await prepare();
      expect(artifact.steps.at(-1)).toMatchObject(
        validator ? { state: 'validated_official', detail: null } : { state: 'prepared' },
      );
      files.push(
        Buffer.from(
          await s.objects.get(s.company.id, (artifact as unknown as { xmlHash: string }).xmlHash),
        ).toString('utf8'),
      );
      // 121 holds what F20 shows, to the leu.
      const result = (await s.trialBalance()).rows.find((row) => row.account === '121')!.closing;
      expect(Math.round(Number(result.credit)).toString()).toBe(
        cell(files.at(-1)!, 'F20', '08', 2)!,
      );
    }
    return files as [string, string];
  };

  test('twelve months closed to 121 by hand give the same F10, F20, F30 and F40', async () => {
    const [open, byHand] = await both();
    expect(byHand).toBe(open);
    // 10,000 and 12,078 of revenue; 2,000, 1,800 and 1,500 of expenses.
    expect([cell(open, 'F20', '01', 2), cell(open, 'F20', '08', 2)]).toEqual(['22078', '16778']);
    // F30, the leased staff and the sponsorships of the year.
    const year = (row: string) => new RegExp(`F30_0*${row}\\w*="(\\d+)"`, 'g');
    expect([...open.matchAll(year('132'))].map((found) => found[1])).toContain('1200');
  }, 240_000);

  test('a note whose closing does not add up holds the statements until a person says which lines close', async () => {
    const { s, prepare } = await firstYear(undefined, false, true, 'byHand');
    // An expense returned, and 621 closed with its credit balance.
    const posted = await s.book(
      'ledger.general',
      journal(
        (await s.evidence('nota-mixta.pdf')).id,
        [
          { account: '5121', side: 'D', amount: '100.00' },
          { account: '621', side: 'C', amount: '100.00' },
          { account: '621', side: 'D', amount: '100.00' },
          { account: '121', side: 'C', amount: '100.00' },
        ],
        { date: '2025-12-31' },
      ),
    );
    const refused = (await s.refused(prepare()))?.details as {
      problems: { code: string; message: string }[];
    };
    expect(refused.problems.map((problem) => problem.code)).toEqual(['CLOSING_MIXED']);
    expect(refused.problems[0]!.message).toContain('rezultat de -100.00 lei');
    expect(refused.problems[0]!.message).toContain('pentru ele 100.00 lei');
    const asked = await s.invoke<{ id: string }>(s.owner, 'questions.ask', {
      kind: 'closing.lines',
      subject: { kind: 'entry', id: posted.entry!.id },
      params: {},
    });
    await s.invoke(s.owner, 'questions.answer', { questionId: asked.id, value: { lines: [3] } });
    const artifact = await prepare();
    const xml = Buffer.from(
      await s.objects.get(s.company.id, (artifact as unknown as { xmlHash: string }).xmlHash),
    ).toString('utf8');
    expect([cell(xml, 'F20', '01', 2), cell(xml, 'F20', '08', 2)]).toEqual(['22078', '16878']);
  }, 240_000);

  official(
    'ANAF’s validator accepts both',
    async () => {
      const [open, byHand] = await both(new DukIntegrator(dist));
      expect(byHand).toBe(open);
    },
    240_000,
  );

  official(
    'ANAF’s validator accepts the statements',
    async () => {
      const { prepare } = await firstYear(new DukIntegrator(dist), false, true);
      const artifact = await prepare();
      expect(artifact.steps.map((step) => [step.state, step.detail])).toEqual([
        ['prepared', expect.any(String)],
        ['validated_official', null],
      ]);
    },
    120_000,
  );
});
