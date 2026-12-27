import { afterAll, describe, expect, test } from 'bun:test';
import type { ProposalView } from '../../source/engine/kernel/views';
import type { Treatment } from 'xfactura-core/kernel';
import { z } from 'zod';
import { journal, scenario, type Scenario } from './scenario';

/*
 * A storno whose entry others were computed from, or whose register goes on without it: refused
 * with the entries to reverse first, or confirmed by a person with what must be booked again.
 */

const open: Scenario[] = [];
afterAll(async () => {
  await Promise.all(open.map((s) => s.dispose()));
});

type Finding = { code: string; message: string; steps?: unknown };

async function company(
  facts: Record<string, string> = {},
  today = '2026-05-05',
  treatments?: Treatment[],
) {
  const s = await scenario({
    clock: () => Date.parse(`${today}T09:00:00Z`),
    ...(treatments ? { treatments } : {}),
  });
  open.push(s);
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
  const proof = async () => (await s.evidence()).id;
  const note = async (
    date: string,
    debit: string,
    credit: string,
    amount: string,
    extra: Record<string, unknown> = {},
  ) =>
    s.book(
      'ledger.general',
      journal(
        await proof(),
        [
          { account: debit, side: 'D', amount, ...extra },
          { account: credit, side: 'C', amount },
        ],
        { date },
      ),
    );
  const storno = async (entry: ProposalView, date: string) =>
    s.invoke<ProposalView & { blocking: boolean }>(s.owner, 'proposals.preview', {
      treatment: 'ledger.reverse',
      input: {
        entryId: entry.entry!.id,
        date,
        method: 'red',
        reason: 'Înregistrare de refăcut',
        evidenceId: await proof(),
      },
    });
  const reverse = async (entry: ProposalView, date: string) => {
    const proposal = await s.propose('ledger.reverse', {
      entryId: entry.entry!.id,
      date,
      method: 'red',
      reason: 'Înregistrare de refăcut',
      evidenceId: await proof(),
    });
    const { issues } = proposal;
    expect(issues.filter((issue) => issue.severity === 'block')).toEqual([]);
    return s.post(
      await s.approve(
        proposal,
        s.reviewer,
        issues.map((issue) => issue.code),
      ),
    );
  };
  const asset = () =>
    s.invoke<{ id: string }>(s.owner, 'assets.register', {
      number: 'MF-1',
      name: 'Laptop',
      catalogCode: '2.2.9',
      account: '214',
      depreciationAccount: '2814',
      value: '6000.00',
      lifeMonths: 36,
      fiscalLifeMonths: 36,
      commissionedOn: '2026-01-10',
      evidenceId: s0,
    });
  const s0 = await proof();
  const findings = async (month: string, code: string) =>
    ((await s.close(month)).preview as unknown as { findings: Finding[] }).findings.filter(
      (finding) => finding.code === code,
    );
  return { s, proof, note, storno, reverse, asset, findings };
}

const said = (proposal: { issues: { severity: string; code: string; message: string }[] }) =>
  proposal.issues.map(({ severity, code, message }) => `${severity} ${code} ${message}`);
const ref = (proposal: ProposalView) => `nota nr. ${proposal.entry!.number}`;

describe('work computed month by month', () => {
  test('a month’s depreciation waits for the later ones, the last first', async () => {
    const { s, storno, reverse, asset } = await company();
    await asset();
    const [february, march, april] = [
      await s.book('assets.depreciate', { month: '2026-02' }),
      await s.book('assets.depreciate', { month: '2026-03' }),
      await s.book('assets.depreciate', { month: '2026-04' }),
    ];
    expect(said(await storno(february, '2026-02-28'))).toEqual([
      `block REVERSAL_ORDER Amortizarea se calculează de la o lună la alta. Stornați întâi lunile următoare, în această ordine: aprilie 2026 (${ref(april)} din 30.04.2026), martie 2026 (${ref(march)} din 31.03.2026). Apoi stornați februarie 2026.`,
    ]);
    expect(said(await storno(april, '2026-04-30'))).toEqual([]);
    await reverse(april, '2026-04-30');
    expect(said(await storno(february, '2026-02-28'))).toEqual([
      `block REVERSAL_ORDER Amortizarea se calculează de la o lună la alta. Stornați întâi luna următoare: martie 2026 (${ref(march)} din 31.03.2026). Apoi stornați februarie 2026.`,
    ]);
    await reverse(march, '2026-03-31');
    await reverse(february, '2026-02-28');
    for (const month of ['2026-02', '2026-03', '2026-04'])
      await s.book('assets.depreciate', { month });
  });

  test('a storno prepared before a later month was booked is not posted', async () => {
    const { s, proof, asset } = await company();
    await asset();
    const february = await s.book('assets.depreciate', { month: '2026-02' });
    const proposal = await s.approve(
      await s.propose('ledger.reverse', {
        entryId: february.entry!.id,
        date: '2026-02-28',
        method: 'red',
        reason: 'Înregistrare de refăcut',
        evidenceId: await proof(),
      }),
    );
    await s.book('assets.depreciate', { month: '2026-03' });
    expect(await s.refused(s.post(proposal))).toMatchObject({
      code: 'STALE',
      message:
        'Propunerea nu mai corespunde evaluării actuale. Retrageți-o și pregătiți-o din nou.',
    });
  });

  test('a month reversed before this was refused is named by the close, with the later ones', async () => {
    // March's depreciation as books of before hold it, over a February taken back since.
    const kept: Treatment<{ month: string; assetId: string }> = {
      id: 'test.depreciation',
      version: 1,
      agent: false,
      summary: 'A month of depreciation as it was booked.',
      description: 'Amortizarea unei luni, așa cum era înregistrată.',
      input: z.object({ month: z.string(), assetId: z.string() }).strict(),
      subject: ({ month }) => `depreciation:${month}`,
      plan: () => ({}),
      evaluate: ({ month, assetId }) => ({
        effect: {
          schema: 'effect@1',
          date: `${month}-31` as never,
          journalClass: 'general',
          journalCode: 'AMORTIZARE',
          description: `Amortizare ${month}`,
          lines: [
            { account: '6811', side: 'D', bani: 16667n },
            { account: '2814', side: 'C', bani: 16667n, analytics: { item: assetId } },
          ],
          openItems: [],
          taxEntries: [],
          schedules: [],
          explanation: { summary: 'Amortizare', details: {} },
        },
        issues: [],
      }),
    };
    const { s, reverse, asset, findings } = await company({}, '2026-05-05', [kept as Treatment]);
    const { id: assetId } = await asset();
    await reverse(await s.book('assets.depreciate', { month: '2026-02' }), '2026-02-28');
    const march = await s.book('test.depreciation', { month: '2026-03', assetId });
    const message =
      'Amortizarea pentru februarie 2026 a fost stornată, iar cea pentru martie 2026 a rămas înregistrată: stornați-o și pe aceasta, apoi înregistrați din nou lunile, în ordine; dacă o lună este închisă, redeschideți-o întâi.';
    expect(
      new Set((await findings('2026-03', 'DEPRECIATION_MISSING')).map((f) => f.message)),
    ).toEqual(new Set([message]));
    await reverse(march, '2026-03-31');
    for (const month of ['2026-02', '2026-03']) await s.book('assets.depreciate', { month });
    expect(await findings('2026-03', 'DEPRECIATION_MISSING')).toEqual([]);
  });

  test('the depreciation an asset left the books with waits for its disposal', async () => {
    const { s, note, proof, storno, reverse, asset } = await company({
      'policy.assets.disposal_month': 'excluded',
    });
    await note('2026-01-10', '214', '5311', '6000.00');
    const { id: assetId } = await asset();
    const february = await s.book('assets.depreciate', { month: '2026-02' });
    await s.invoke(s.owner, 'assets.dispose', {
      assetId,
      date: '2026-03-20',
      evidenceId: await proof(),
    });
    const disposal = await s.book('assets.derecognize', { assetId });
    expect(said(await storno(february, '2026-02-28'))).toEqual([
      `block REVERSAL_ORDER Stornați întâi scoaterea din evidență, care cuprinde această amortizare: MF-1 (${ref(disposal)} din 20.03.2026).`,
    ]);
    expect(said(await storno(disposal, '2026-03-20'))).toEqual([
      'ack REVERSAL_ASSET_DISPOSED În registru, mijlocul fix MF-1 rămâne scos din funcțiune. După stornare, înregistrați din nou scoaterea lui din evidență.',
    ]);
    await reverse(disposal, '2026-03-20');
    await reverse(february, '2026-02-28');
    await s.book('assets.depreciate', { month: '2026-02' });
    await s.book('assets.derecognize', { assetId });
  });

  test('the impairment an asset’s disposal released waits for it', async () => {
    const { s, note, proof, storno, reverse, asset } = await company({
      'policy.assets.disposal_month': 'excluded',
    });
    await note('2026-01-10', '214', '5311', '6000.00');
    const { id: assetId } = await asset();
    for (const month of ['2026-02', '2026-03', '2026-04'])
      await s.book('assets.depreciate', { month });
    const evidenceId = await proof();
    // 5,500.00 net, worth 4,000.00.
    const impair = () =>
      s.book('impairment.assets', {
        date: '2026-04-30',
        evidenceId,
        assets: [{ assetId, value: '4000.00', evidenceId }],
      });
    const impairment = await impair();
    const booked = impairment.effect!.lines.map((line) => `${line.side} ${line.amount}`);
    expect(booked).toEqual(['C 1500.00', 'D 1500.00']);
    await s.invoke(s.owner, 'assets.dispose', { assetId, date: '2026-05-20', evidenceId });
    const disposal = await s.book('assets.derecognize', { assetId });
    expect(said(await storno(impairment, '2026-04-30'))).toEqual([
      `block REVERSAL_ORDER Stornați întâi scoaterea din evidență, care cuprinde această ajustare pentru depreciere: MF-1 (${ref(disposal)} din 20.05.2026).`,
    ]);
    await reverse(disposal, '2026-05-20');
    await reverse(impairment, '2026-04-30');
    expect((await impair()).effect!.lines).toEqual(impairment.effect!.lines);
    await s.book('assets.derecognize', { assetId });
  });

  test('a month of deferrals waits for the later ones', async () => {
    const { s, note, proof, storno } = await company();
    await note('2026-01-10', '628', '5311', '1200.00');
    await s.book('deferrals.defer', {
      date: '2026-01-10',
      account: '628',
      amount: '1200.00',
      from: '2026-01',
      months: 12,
      partyId: (await s.party()).id,
      evidenceId: await proof(),
    });
    const january = await s.book('deferrals.release', { month: '2026-01' });
    expect(said(await storno(january, '2026-01-31'))).toEqual([]);
    const february = await s.book('deferrals.release', { month: '2026-02' });
    expect(said(await storno(january, '2026-01-31'))).toEqual([
      `block REVERSAL_ORDER Reluarea sumelor în avans se calculează de la o lună la alta. Stornați întâi luna următoare: februarie 2026 (${ref(february)} din 28.02.2026). Apoi stornați ianuarie 2026.`,
    ]);
  });
});

describe('the registers beside the ledger', () => {
  test('the purchase of an asset whose card stays in the register is confirmed', async () => {
    const { note, storno, asset } = await company();
    const bought = await note('2026-01-10', '214', '5311', '6000.00');
    expect(said(await storno(bought, '2026-01-10'))).toEqual([]);
    await asset();
    expect(said(await storno(bought, '2026-01-10'))).toEqual([
      'ack REVERSAL_ASSET_CARDS După stornare, contul 214 rămâne cu 0,00 lei, iar mijloacele fixe din registru pe acest cont (MF-1) au valoarea de 6.000,00 lei. Stornarea nu schimbă registrul, iar amortizarea lor continuă: înregistrați din nou intrarea bunului.',
    ]);
    // Bought twice in the books: the one taken back leaves the card its value.
    const twice = await note('2026-01-11', '214', '5311', '6000.00');
    expect(said(await storno(twice, '2026-01-11'))).toEqual([]);
  });
});

describe('the closing of a year', () => {
  async function closedYear() {
    const books = await company({}, '2027-02-05');
    const { s, note, proof } = books;
    await note('2026-01-05', '5311', '1012', '10000.00');
    await note('2026-03-05', '5311', '704', '10000.00');
    const yearEnd = '2026-12-31';
    const closing = await s.book('year.closeResult', { yearEnd, evidenceId: await proof() });
    const reserve = await s.book('year.legalReserve', {
      yearEnd,
      amount: '500.00',
      evidenceId: await proof(),
    });
    await s.invoke(s.owner, 'years.create', {
      kind: 'financial',
      label: '2027',
      from: '2027-01-01',
      to: '2027-12-31',
    });
    const transfer = await s.book('year.transferResult', { yearEnd, evidenceId: await proof() });
    return { ...books, yearEnd, closing, reserve, transfer };
  }

  test('is taken back from its last entry to its first, each on its own day', async () => {
    const { s, proof, storno, reverse, yearEnd, closing, reserve, transfer } = await closedYear();
    const dividends = await s.book('dividends.distribute', {
      date: '2027-02-01',
      evidenceId: await proof(),
      shareholders: [{ partyId: (await s.party()).id, amount: '9000.00' }],
    });
    expect(said(await storno(closing, yearEnd))).toEqual([
      `block REVERSAL_ORDER Stornați întâi, în această ordine: preluarea rezultatului în contul 117 (${ref(transfer)} din 01.01.2027), constituirea rezervei legale (${ref(reserve)} din 31.12.2026). Apoi stornați această înregistrare.`,
    ]);
    expect(said(await storno(reserve, yearEnd))).toEqual([
      `block REVERSAL_ORDER Stornați întâi: preluarea rezultatului în contul 117 (${ref(transfer)} din 01.01.2027). Apoi stornați această înregistrare.`,
    ]);
    expect(said(await storno(transfer, '2027-01-01'))).toEqual([
      `block REVERSAL_ORDER Din rezultatul preluat prin această înregistrare s-au repartizat dividende. Stornați întâi repartizarea: ${ref(dividends)} din 01.02.2027.`,
    ]);
    await reverse(dividends, '2027-02-01');
    expect(said(await storno(transfer, '2027-02-01'))).toEqual([
      'block REVERSAL_YEAR_DATE Înregistrarea ține de încheierea exercițiului și se stornează la data ei: 01.01.2027.',
    ]);
    await reverse(transfer, '2027-01-01');
    await reverse(reserve, yearEnd);
    const late = await storno(closing, '2027-02-01');
    expect(said(late)).toEqual([
      'block REVERSAL_YEAR_DATE Înregistrarea ține de încheierea exercițiului și se stornează la data ei: 31.12.2026.',
    ]);
    expect(late.issues[0]!.path).toBe('date');
    await reverse(closing, yearEnd);
    const [again] = [
      await s.book('year.closeResult', { yearEnd, evidenceId: await proof() }),
      await s.book('year.transferResult', { yearEnd, evidenceId: await proof() }),
    ];
    expect(again.effect!.lines).toEqual(closing.effect!.lines);
  });

  test('dividends the earlier profit covers do not hold the transfer', async () => {
    const { s, note, proof, storno, transfer } = await closedYear();
    await note('2027-01-05', '5311', '1171', '9000.00');
    await s.book('dividends.distribute', {
      date: '2027-02-01',
      evidenceId: await proof(),
      shareholders: [{ partyId: (await s.party()).id, amount: '9000.00' }],
    });
    expect(said(await storno(transfer, '2027-01-01'))).toEqual([]);
  });
});

describe('the expenses and revenue of an earlier year', () => {
  test('taken back in a later year are confirmed, with where the correction belongs', async () => {
    const { s, note, storno } = await company({}, '2027-02-05');
    const fee = await note('2026-05-05', '628', '5311', '100.00');
    const cash = await note('2026-05-06', '5121', '5311', '50.00');
    await s.invoke(s.owner, 'years.create', {
      kind: 'financial',
      label: '2027',
      from: '2027-01-01',
      to: '2027-12-31',
    });
    expect(said(await storno(fee, '2026-12-31'))).toEqual([]);
    expect(said(await storno(cash, '2027-02-01'))).toEqual([]);
    expect(said(await storno(fee, '2027-02-01'))).toEqual([
      'ack REVERSAL_PRIOR_YEAR Înregistrarea are cheltuieli sau venituri ale exercițiului 2026, iar stornarea la 01.02.2027 ar schimba rezultatul altui exercițiu. Exercițiul 2026 este încă deschis: stornați la o dată din acel exercițiu. Dacă situațiile lui financiare au fost deja aprobate, eroarea se corectează pe seama rezultatului reportat (contul 1174). Confirmați stornarea la această dată numai dacă eroarea este nesemnificativă, iar politicile contabile aprobate permit corectarea ei pe seama contului de profit și pierdere.',
    ]);
  });
});

describe('payroll', () => {
  test('taken back unpaid is confirmed, to be booked again; paid, its payment comes first', async () => {
    const { s, note, storno, reverse, findings } = await company({ employer: 'yes' });
    const anaf = await s.invoke<{ id: string }>(s.owner, 'parties.create', {
      kind: 'ro_public_institution',
      country: 'RO',
      name: 'ANAF',
    });
    const employee = await s.invoke<{ id: string }>(s.owner, 'payroll.employees.record', {
      lastName: 'Ionescu',
      firstName: 'Dan',
      cnp: '1900101123457',
      healthFund: 'RO-GL',
    });
    await s.invoke(s.owner, 'payroll.contracts.record', {
      employeeId: employee.id,
      number: 'CIM-1',
      startDate: '2025-03-01',
      effectiveFrom: '2025-03-01',
      dailyHours: 8,
      mainJob: true,
      occupation: '251201',
      baseSalary: '6000',
    });
    const month = '2026-01';
    const run = await s.invoke<{ id: string }>(s.owner, 'payroll.runs.prepare', {
      month,
      entries: [],
    });
    const recognize = () =>
      s.book('payroll.recognize', { runId: run.id, month, round: 1, authorityId: anaf.id });
    const booked = await recognize();
    expect(said(await storno(booked, '2026-01-31'))).toEqual([
      'ack REVERSAL_PAYROLL După stornare, statul de plată pentru ianuarie 2026 trebuie înregistrat din nou. Până atunci, declarația 112 pentru această lună nu se poate pregăti.',
    ]);
    await reverse(booked, '2026-01-31');
    expect(await findings(month, 'PAYROLL_MISSING')).toHaveLength(1);
    const again = await recognize();
    const net = again.effect!.openItems.find((item) => item.kind === 'employee.payable')!;
    await note('2026-02-10', '421', '5311', '100.00', { openItem: net.id });
    expect(
      (await storno(again, '2026-01-31')).issues
        .filter((issue) => issue.severity === 'block')
        .map((issue) => issue.code),
    ).toEqual(['OPEN_ITEM_REVERSED']);
  });
});
