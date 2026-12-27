import { afterAll, describe, expect, spyOn, test } from 'bun:test';
import { resultTransfer } from 'xfactura-core/ro/treatments/year-end';
import { z } from 'zod';
import type { ActionView } from '../../source/engine/kernel/actions';
import type { Finding } from '../../source/engine/kernel/periods';
import type { ProposalView } from '../../source/engine/kernel/views';
import { invoiceXml } from './fixtures/invoice';
import { journal, scenario, type Scenario } from './scenario';

const open: Scenario[] = [];
afterAll(async () => {
  await Promise.all(open.map((s) => s.dispose()));
});

/** A year with 10,000 lei of share capital, a 10,000-lei sale and a 2,000-lei purchase. */
async function year() {
  const s = await scenario();
  open.push(s);
  await s.invoke(s.owner, 'profile.record', {
    axis: 'vat.status',
    value: 'normal_vat',
    effectiveFrom: '2026-01-01',
    evidenceId: (await s.evidence('certificat.pdf')).id,
  });
  await s.book(
    'ledger.general',
    journal(
      (await s.evidence('balanta-deschidere.pdf')).id,
      [
        { account: '5121', side: 'D', amount: '10000.00' },
        { account: '1012', side: 'C', amount: '10000.00' },
      ],
      { date: '2026-01-01', purpose: 'opening' },
    ),
  );
  const invoice = async (number: string, extra: Record<string, string>, account: string) => {
    const { id } = await s.invoke<{ id: string }>(s.owner, 'evidence.record', {
      filename: `${number}.xml`,
      mediaType: 'application/xml',
      base64: Buffer.from(invoiceXml({ number, date: '2026-11-10', ...extra })).toString('base64'),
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
  const note = async () => (await s.evidence('nota-inchidere.pdf')).id;
  return { s, note };
}

const lines = (proposal: ProposalView) =>
  proposal.effect?.lines.map((line) => `${line.side} ${line.account} ${line.amount}`);
const closing = async (s: Scenario, account: string) =>
  (await s.trialBalance()).rows.find((row) => row.account === account)?.closing;

describe('year-end', () => {
  test('the result is closed into 121, the legal reserve set aside, and the result carried to 1171 once approved', async () => {
    const { s, note } = await year();
    const result = await s.propose('year.closeResult', {
      yearEnd: '2026-12-31',
      evidenceId: await note(),
    });
    expect(lines(result)).toEqual([
      'C 628 2000.00',
      'D 704 10000.00',
      'C 121 10000.00',
      'D 121 2000.00',
    ]);
    await s.post(await s.approve(result));
    expect(await closing(s, '704')).toEqual({ debit: '0.00', credit: '0.00' });
    expect(await closing(s, '121')).toEqual({ debit: '0.00', credit: '8000.00' });
    // A year's result is closed once.
    expect(
      (
        await s.refused(
          s.propose('year.closeResult', { yearEnd: '2026-12-31', evidenceId: await note() }),
        )
      )?.code,
    ).toBe('SUBJECT_EXISTS');

    // 5% of 8,000 is 400, within a fifth of the 10,000-lei capital.
    const short = await s.propose('year.legalReserve', {
      yearEnd: '2026-12-31',
      amount: '100.00',
      evidenceId: await note(),
    });
    expect(short.issues.map((issue) => issue.code)).toEqual(['LEGAL_RESERVE']);
    const reserve = await s.revise('year.legalReserve', short, {
      yearEnd: '2026-12-31',
      amount: '400.00',
      evidenceId: await note(),
    });
    expect(reserve.issues).toEqual([]);
    expect(lines(reserve)).toEqual(['D 129 400.00', 'C 1061 400.00']);
    await s.post(await s.approve(reserve));

    await s.invoke(s.owner, 'years.create', {
      kind: 'financial',
      label: '2027',
      from: '2027-01-01',
      to: '2027-12-31',
    });
    const transfer = await s.propose('year.transferResult', {
      yearEnd: '2026-12-31',
      evidenceId: await note(),
    });
    // On the next year's first day, not when the shareholders decide (OMFP 1802 pct. 422 alin. (2)).
    expect(transfer.effect!.date).toBe('2027-01-01');
    expect(lines(transfer)).toEqual([
      'D 121 400.00',
      'C 129 400.00',
      'D 121 7600.00',
      'C 1171 7600.00',
    ]);
    await s.post(await s.approve(transfer));
    // The retained profit can now be distributed, at the shareholders' decision.
    const decision = (await s.evidence('hotarare-aga-2027.pdf')).id;
    const person = await s.invoke<{ id: string }>(s.owner, 'parties.create', {
      kind: 'ro_individual',
      country: 'RO',
      name: 'Popescu Ana',
    });
    const dividends = await s.propose('dividends.distribute', {
      date: '2027-04-20',
      evidenceId: decision,
      shareholders: [{ partyId: person.id, amount: '7600.00' }],
    });
    expect(dividends.issues).toEqual([]);
  });

  test('closing a month of the next year warns while the ended year’s result is still on 121', async () => {
    const { s, note } = await year();
    await s.book('year.closeResult', { yearEnd: '2026-12-31', evidenceId: await note() });
    await s.book('year.legalReserve', {
      yearEnd: '2026-12-31',
      amount: '400.00',
      evidenceId: await note(),
    });
    await s.invoke(s.owner, 'years.create', {
      kind: 'financial',
      label: '2027',
      from: '2027-01-01',
      to: '2027-12-31',
    });
    const found = async (month: string) => {
      const request = await s.invoke<ActionView>(s.owner, 'periods.close.request', { month });
      const { findings } = request.preview as { findings: Finding[] };
      return findings.find((item) => item.code === 'RESULT_NOT_TRANSFERRED');
    };
    // December holds its own year's result, as it should.
    expect(await found('2026-12')).toBeUndefined();
    const warned = await found('2027-01');
    expect(warned?.severity).toBe('warn');
    expect(warned?.message).toContain('contul 121 (8.000,00 lei) și contul 129 (400,00 lei)');
    expect(warned?.message).toContain('preluați-l în contul 1171');
    expect((await found('2027-03'))?.items).toEqual(['2026-12-31']);
    // The next year's own closing, on its last day, is not the ended year's.
    await s.book(
      'ledger.general',
      journal(
        (await s.evidence('salariu.pdf')).id,
        [
          { account: '628', side: 'D', amount: '100.00' },
          { account: '5121', side: 'C', amount: '100.00' },
        ],
        { date: '2027-06-30' },
      ),
    );
    await s.book('year.closeResult', { yearEnd: '2027-12-31', evidenceId: await note() });
    expect((await found('2027-12'))?.message).toContain('contul 121 (8.000,00 lei)');
    await s.book('year.transferResult', { yearEnd: '2026-12-31', evidenceId: await note() });
    expect(await found('2027-01')).toBeUndefined();
    expect(await found('2027-12')).toBeUndefined();
  });

  test('a transfer stored with an input its schema no longer reads is stale', async () => {
    const { s, note } = await year();
    await s.book('year.closeResult', { yearEnd: '2026-12-31', evidenceId: await note() });
    await s.invoke(s.owner, 'years.create', {
      kind: 'financial',
      label: '2027',
      from: '2027-01-01',
      to: '2027-12-31',
    });
    // The first version's input, with the date of the shareholders' decision.
    const treatment = resultTransfer as { input: unknown; version: number };
    const { input, version } = treatment;
    treatment.input = z
      .object({ yearEnd: z.string(), date: z.string(), evidenceId: z.uuid() })
      .strict();
    treatment.version = 1;
    let approved: ProposalView;
    const evidenceId = await note();
    try {
      approved = await s.approve(
        await s.invoke<ProposalView>(s.owner, 'proposals.propose', {
          treatment: 'year.transferResult',
          input: { yearEnd: '2026-12-31', date: '2027-04-15', evidenceId },
        }),
      );
    } finally {
      treatment.input = input;
      treatment.version = version;
    }
    const logged = spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect((await s.refused(s.post(approved)))?.code).toBe('STALE');
      // The log names the field, never what it holds.
      expect(logged.mock.calls).toEqual([
        [expect.any(String), { treatment: 'year.transferResult', fields: ['date'] }],
      ]);
    } finally {
      logged.mockRestore();
    }
    // Revised with today's input, it posts.
    const revised = await s.revise('year.transferResult', approved, {
      yearEnd: '2026-12-31',
      evidenceId,
    });
    const carried = await s.post(await s.approve(revised));
    expect([carried.effect?.date, lines(carried)]).toEqual([
      '2027-01-01',
      ['D 121 8000.00', 'C 1171 8000.00'],
    ]);
  });

  test('the legal reserve reads the year’s own result, not the previous year’s moved out of 121', async () => {
    const { s, note } = await year();
    await s.book('year.closeResult', { yearEnd: '2026-12-31', evidenceId: await note() });
    await s.invoke(s.owner, 'years.create', {
      kind: 'financial',
      label: '2027',
      from: '2027-01-01',
      to: '2027-12-31',
    });
    // 2026's 8,000 leaves 121 on 1 January (Dr 121 / Cr 1171); 2027 earns 3,000.
    await s.book('year.transferResult', { yearEnd: '2026-12-31', evidenceId: await note() });
    await s.book(
      'ledger.general',
      journal(
        (await s.evidence('incasare-2027.pdf')).id,
        [
          { account: '5121', side: 'D', amount: '3000.00' },
          { account: '704', side: 'C', amount: '3000.00' },
        ],
        { date: '2027-06-30' },
      ),
    );
    await s.book('year.closeResult', { yearEnd: '2027-12-31', evidenceId: await note() });
    // 121's turnover over 2027 is a 5,000 loss; the year's result is the 3,000 its closing
    // brought: 5% is 150.
    const short = await s.propose('year.legalReserve', {
      yearEnd: '2027-12-31',
      amount: '100.00',
      evidenceId: await note(),
    });
    expect(short.issues.map((issue) => issue.code)).toEqual(['LEGAL_RESERVE']);
    expect(short.issues[0]!.message).toContain('150,00 lei');
    const reserve = await s.revise('year.legalReserve', short, {
      yearEnd: '2027-12-31',
      amount: '150.00',
      evidenceId: await note(),
    });
    expect(reserve.issues).toEqual([]);
    expect(lines(reserve)).toEqual(['D 129 150.00', 'C 1061 150.00']);
  });

  test('the previous year’s result recorded after the year’s closing leaves alone, and the reserve reads the year’s own', async () => {
    const { s, note } = await year();
    await s.book('year.closeResult', { yearEnd: '2026-12-31', evidenceId: await note() });
    await s.invoke(s.owner, 'years.create', {
      kind: 'financial',
      label: '2027',
      from: '2027-01-01',
      to: '2027-12-31',
    });
    await s.book(
      'ledger.general',
      journal(
        (await s.evidence('incasare-2027.pdf')).id,
        [
          { account: '5121', side: 'D', amount: '3000.00' },
          { account: '704', side: 'C', amount: '3000.00' },
        ],
        { date: '2027-06-30' },
      ),
    );
    // 2026's result still on 121 when 2027's closing brings 3,000 into it.
    await s.book('year.closeResult', { yearEnd: '2027-12-31', evidenceId: await note() });
    const transfer = await s.book('year.transferResult', {
      yearEnd: '2026-12-31',
      evidenceId: await note(),
    });
    expect(transfer.effect!.date).toBe('2027-01-01');
    expect(lines(transfer)).toEqual(['D 121 8000.00', 'C 1171 8000.00']);
    // 121's turnover over 2027 is a 5,000 loss; the year's result is the closing's 3,000.
    const short = await s.propose('year.legalReserve', {
      yearEnd: '2027-12-31',
      amount: '100.00',
      evidenceId: await note(),
    });
    expect(short.issues.map((issue) => issue.code)).toEqual(['LEGAL_RESERVE']);
    expect(short.issues[0]!.message).toContain('150,00 lei');
    const reserve = await s.revise('year.legalReserve', short, {
      yearEnd: '2027-12-31',
      amount: '150.00',
      evidenceId: await note(),
    });
    expect(reserve.issues).toEqual([]);
    expect(lines(reserve)).toEqual(['D 129 150.00', 'C 1061 150.00']);
  });

  test('accounts closed by hand during the year: the reserve reads the whole year’s result, and the next year’s are not the ended one’s', async () => {
    const { s, note } = await year();
    const book = async (date: string, booked: ['D' | 'C', string, string][]) =>
      s.book(
        'ledger.general',
        journal(
          await note(),
          booked.map(([side, account, amount]) => ({ side, account, amount })),
          { date },
        ),
      );
    // November closed by hand (8,000), December's 1,000 by the application.
    await book('2026-11-30', [
      ['D', '704', '10000.00'],
      ['C', '628', '2000.00'],
      ['C', '121', '8000.00'],
    ]);
    await book('2026-12-10', [
      ['D', '5121', '1000.00'],
      ['C', '704', '1000.00'],
    ]);
    const reserve = async (amount: string) =>
      s.propose('year.legalReserve', {
        yearEnd: '2026-12-31',
        amount,
        evidenceId: await note(),
      });
    const codes = (proposal: ProposalView) => proposal.issues.map((issue) => issue.code);
    // December is still open.
    const early = await reserve('450.00');
    expect(codes(early)).toEqual(['NO_PROFIT']);
    await s.book('year.closeResult', { yearEnd: '2026-12-31', evidenceId: await note() });
    // 5% of 9,000 is 450, not December's 50.
    const short = await s.revise('year.legalReserve', early, {
      yearEnd: '2026-12-31',
      amount: '449.99',
      evidenceId: await note(),
    });
    expect(codes(short)).toEqual(['LEGAL_RESERVE']);
    expect(short.issues[0]!.message).toContain('450,00 lei');

    for (const label of ['2027', '2028'])
      await s.invoke(s.owner, 'years.create', {
        kind: 'financial',
        label,
        from: `${label}-01-01`,
        to: `${label}-12-31`,
      });
    const left = async (month: string) => {
      const request = await s.invoke<ActionView>(s.owner, 'periods.close.request', { month });
      return (request.preview as { findings: Finding[] }).findings.find(
        (item) => item.code === 'RESULT_NOT_TRANSFERRED',
      )?.message;
    };
    // February 2027 closed by hand: what is still the ended year's is 9,000, then nothing once a
    // person carries it to 1171 in March.
    await book('2027-02-10', [
      ['D', '5121', '3000.00'],
      ['C', '704', '3000.00'],
    ]);
    await book('2027-02-28', [
      ['D', '704', '3000.00'],
      ['C', '121', '3000.00'],
    ]);
    expect(await left('2027-02')).toContain('contul 121 (9.000,00 lei)');
    await book('2027-03-15', [
      ['D', '121', '9000.00'],
      ['C', '1171', '9000.00'],
    ]);
    expect(await left('2027-03')).toBeUndefined();

    // 2027 ends closed partly by hand, partly by the application: its own 3,500 goes alone.
    await book('2027-12-10', [
      ['D', '5121', '500.00'],
      ['C', '704', '500.00'],
    ]);
    await s.book('year.closeResult', { yearEnd: '2027-12-31', evidenceId: await note() });
    const transfer = await s.propose('year.transferResult', {
      yearEnd: '2027-12-31',
      evidenceId: await note(),
    });
    expect(codes(transfer)).toEqual([]);
    expect(lines(transfer)).toEqual(['D 121 3500.00', 'C 1171 3500.00']);
  });

  test('refuses a date that does not end the financial year, and a reserve without a closed profit', async () => {
    const { s, note } = await year();
    expect(
      (
        await s.propose('year.closeResult', { yearEnd: '2026-11-30', evidenceId: await note() })
      ).issues.map((issue) => issue.code),
    ).toEqual(['YEAR_END']);
    expect(
      (
        await s.propose('year.legalReserve', {
          yearEnd: '2026-12-31',
          amount: '400.00',
          evidenceId: await note(),
        })
      ).issues.map((issue) => issue.code),
    ).toEqual(['NO_PROFIT']);
  });
});

describe('statutory registers', () => {
  test('Registrul-jurnal names each justifying document; Cartea mare and Registrul-inventar add up', async () => {
    const { s } = await year();
    const journal = await s.invoke<{
      entries: {
        description: string;
        document: { type: string; number: string | null; date: string };
      }[];
    }>(s.owner, 'ledger.journal', { from: '2026-11-01', to: '2026-11-30' });
    expect(journal.entries.map((entry) => entry.document)).toEqual([
      { type: 'Factură emisă', number: 'V-1', date: '2026-11-10' },
      { type: 'Factură primită', number: 'F-1', date: '2026-11-10' },
    ]);

    type Sheet = {
      account: string;
      opening: { debit: string; credit: string };
      debit: { correspondent: string; amount: string }[];
      credit: { correspondent: string; amount: string }[];
      closing: { debit: string; credit: string };
    };
    const ledger = await s.list<Sheet>(s.owner, 'ledger.generalLedger', { month: '2026-11' });
    const sheet = (account: string) => ledger.find((item) => item.account === account)!;
    expect(sheet('704')).toMatchObject({
      credit: [{ correspondent: '4111', amount: '10000.00' }],
      closing: { debit: '0.00', credit: '10000.00' },
    });
    expect(sheet('4111').debit).toEqual([{ correspondent: '% (4427, 704)', amount: '12100.00' }]);
    expect(sheet('5121')).toMatchObject({
      opening: { debit: '10000.00', credit: '0.00' },
      debit: [],
    });

    const inventory = await s.list<{
      account: string;
      balance: { debit: string; credit: string };
      items: { description: string }[];
    }>(s.owner, 'ledger.inventoryRegister', { date: '2026-12-31' });
    expect(inventory.map((row) => row.account)).toEqual([
      '1012',
      '401',
      '4111',
      '4426',
      '4427',
      '5121',
    ]);
    expect(inventory.find((row) => row.account === '4111')).toMatchObject({
      balance: { debit: '12100.00', credit: '0.00' },
      items: [{ description: 'Companie 87654321' }],
    });
  });
});
