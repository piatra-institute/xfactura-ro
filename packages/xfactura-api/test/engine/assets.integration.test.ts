import { afterAll, describe, expect, test } from 'bun:test';
import * as assetAgent from 'xfactura-core/ro/assets/agent';
import { assetTakeover } from 'xfactura-core/ro/treatments/assets';
import type { ProposalView } from '../../source/engine/kernel/views';
import { invoiceXml } from './fixtures/invoice';
import { journal, scenario, type Scenario } from './scenario';

const open: Scenario[] = [];
afterAll(async () => {
  await Promise.all(open.map((s) => s.dispose()));
});

async function company(options?: Parameters<typeof scenario>[0]) {
  const s = await scenario(options);
  open.push(s);
  await s.invoke(s.owner, 'profile.record', {
    axis: 'vat.status',
    value: 'normal_vat',
    effectiveFrom: '2026-01-01',
    evidenceId: (await s.evidence('certificat.pdf')).id,
  });
  const register = async (input: Record<string, unknown>) =>
    s.invoke<{ id: string }>(s.owner, 'assets.register', {
      catalogCode: '2.2.9',
      account: '214',
      depreciationAccount: '2814',
      commissionedOn: '2026-03-15',
      evidenceId: (await s.evidence('pv-punere-in-functiune.pdf')).id,
      ...input,
    });
  const depreciate = (month: string) => s.propose('assets.depreciate', { month });
  return { s, register, depreciate };
}

const lines = (proposal: ProposalView) =>
  proposal.effect?.lines.map((line) => `${line.side} ${line.account} ${line.amount}`);
const codes = (proposal: ProposalView) => proposal.issues.map((issue) => issue.code);

const cutover = '2026-01-01';
const fiscalAck = 'ASSET_TAKEOVER_FISCAL';
const year = (number: number) => ({
  label: String(number),
  kind: 'financial',
  from: `${number}-01-01`,
  to: `${number}-12-31`,
});
const previousCard = (number: string) => ({
  number,
  name: 'Echipament',
  value: '3600.00',
  lifeMonths: 36,
  fiscalLifeMonths: 36,
  commissionedOn: '2024-10-15',
});
const carried = (assetId: string, depreciated = '1400.00', remainingMonths = 22) => ({
  assetId,
  depreciated,
  remainingMonths,
});
const takeoverInput = async (s: Scenario, assets: ReturnType<typeof carried>[]) => ({
  date: cutover,
  evidenceId: (await s.evidence('registru-mijloace-fixe.pdf')).id,
  assets,
});
const preview = (s: Scenario, input: Record<string, unknown>, treatment = 'assets.takeover') =>
  s.invoke<Pick<ProposalView, 'effect' | 'issues'> & { subject: string; blocking: boolean }>(
    s.owner,
    'proposals.preview',
    { treatment, input },
  );
const takeOver = async (s: Scenario, input: Awaited<ReturnType<typeof takeoverInput>>) =>
  s.post(await s.approve(await s.propose('assets.takeover', input), s.reviewer, [fiscalAck]));

async function openAssets(
  s: Scenario,
  value = '3600.00',
  depreciated = '1400.00',
  net = '2200.00',
) {
  return s.book(
    'ledger.general',
    journal(
      (await s.evidence('balanta-deschidere.pdf')).id,
      [
        { account: '214', side: 'D', amount: value },
        ...(depreciated === '0.00'
          ? []
          : [{ account: '2814', side: 'C' as const, amount: depreciated }]),
        ...(net === '0.00' ? [] : [{ account: '1012', side: 'C' as const, amount: net }]),
      ],
      { date: cutover, purpose: 'opening' },
    ),
  );
}

describe('fixed assets', () => {
  // 10,000 of price on 7583 and its VAT, owed by a sundry debtor; the asset leaves the books on
  // its own, and the price is no turnover (70x).
  test('an asset sold on an invoice: its price on 7583 and 461, beside its disposal', async () => {
    const { s, register } = await company();
    const { id: assetId } = await register({
      number: 'MF-007',
      name: 'Utilaj',
      value: '12000.00',
      lifeMonths: 36,
      fiscalLifeMonths: 36,
    });
    const { id: evidenceId } = await s.invoke<{ id: string }>(s.owner, 'evidence.record', {
      filename: 'V-MF7.xml',
      mediaType: 'application/xml',
      base64: Buffer.from(
        invoiceXml({
          number: 'V-MF7',
          direction: 'sale',
          date: '2026-03-25',
          net: '10000.00',
          tax: '2100.00',
          gross: '12100.00',
        }),
      ).toString('base64'),
    });
    const document = await s.invoke<{ id: string }>(s.owner, 'invoices.import', { evidenceId });
    const input = (part: object, account = '7583') => ({
      documentId: document.id,
      allocations: [{ account, vat: 'S-21', amount: '10000.00', ...part }],
    });
    const unnamed = await s.propose('invoices.recognize', input({}));
    expect(codes(unnamed)).toEqual(['ASSET']);
    const other = await s.revise('invoices.recognize', unnamed, input({ asset: assetId }, '704'));
    expect(codes(other)).toEqual(['ASSET']);
    const early = await s.revise('invoices.recognize', other, input({ asset: assetId }));
    expect(early.issues.map((issue) => [issue.severity, issue.code])).toEqual([
      ['ack', 'ASSET_NOT_DISPOSED'],
    ]);
    await s.invoke(s.owner, 'assets.dispose', {
      assetId,
      date: '2026-03-25',
      evidenceId: (await s.evidence('pv-predare.pdf')).id,
    });
    const sold = await s.revise('invoices.recognize', early, input({ asset: assetId }));
    expect(codes(sold)).toEqual([]);
    expect(lines(sold)).toEqual(['D 461 12100.00', 'C 7583 10000.00', 'C 4427 2100.00']);
    await s.post(await s.approve(sold));
    const [owed] = await s.list<{ balance: string; account: string }>(s.owner, 'openItems.list', {
      kind: 'receivable',
    });
    expect(owed).toMatchObject({ balance: '12100.00' });
  });

  test('bought on an invoice (404), then depreciated monthly from the month after commissioning', async () => {
    let sequence = 0;
    const { s, register, depreciate } = await company({
      ids: () => `00000000-0000-4000-8000-${String(++sequence).padStart(12, '0')}`,
    });
    const { id } = await s.invoke<{ id: string }>(s.owner, 'evidence.record', {
      filename: 'F-LAPTOP.xml',
      mediaType: 'application/xml',
      base64: Buffer.from(
        invoiceXml({
          number: 'F-LAPTOP',
          date: '2026-03-10',
          net: '6000.00',
          tax: '1260.00',
          gross: '7260.00',
        }),
      ).toString('base64'),
    });
    const document = await s.invoke<{ id: string }>(s.owner, 'invoices.import', { evidenceId: id });
    const bought = await s.book('invoices.recognize', { documentId: document.id, account: '214' });
    expect(lines(bought)).toEqual(['D 214 6000.00', 'D 4426 1260.00', 'C 404 7260.00']);
    await register({
      number: 'MF-001',
      name: 'Laptop',
      value: '6000.00',
      lifeMonths: 36,
      fiscalLifeMonths: 36,
      documentId: document.id,
    });

    expect(codes(await depreciate('2026-03'))).toEqual(['NOTHING_TO_DEPRECIATE']);
    // 6,000 over 36 months: the parts round so they add up (166.67, 166.66, …).
    const april = await s.propose('assets.depreciate', { month: '2026-04' });
    expect(april.effectHash).toBe(
      '9a75795d27f056f10123bfff20385eb761b9fceede1f7e76909e7e1ef1c53ef3',
    );
    expect(lines(april)).toEqual(['D 6811 166.67', 'C 2814 166.67']);
    await s.post(await s.approve(april));
    expect(codes(await depreciate('2026-06'))).toEqual(['DEPRECIATION_GAP']);
    const may = await depreciate('2026-05');
    expect(lines(may)).toEqual(['D 6811 166.66', 'C 2814 166.66']);
    await s.post(await s.approve(may));
    const [asset] = await s.list<{ depreciated: string; remaining: string }>(
      s.owner,
      'assets.list',
    );
    expect(asset).toMatchObject({ depreciated: '333.33', remaining: '5666.67' });
  });

  test('a short life is recovered exactly, then nothing is left to depreciate', async () => {
    const { s, register } = await company();
    await register({
      number: 'MF-002',
      name: 'Licență',
      value: '100.00',
      lifeMonths: 3,
      fiscalLifeMonths: 3,
      account: '208',
      depreciationAccount: '2808',
    });
    const amounts: string[] = [];
    for (const month of ['2026-04', '2026-05', '2026-06']) {
      const posted = await s.book('assets.depreciate', { month });
      amounts.push(posted.effect!.lines[0]!.amount);
    }
    expect(amounts).toEqual(['33.33', '33.34', '33.33']);
    const after = await s.propose('assets.depreciate', { month: '2026-07' });
    expect(codes(after)).toEqual(['NOTHING_TO_DEPRECIATE']);
  });

  test('disposed of: depreciated through the disposal month by policy, then taken off the books', async () => {
    const { s, register } = await company();
    const { id: assetId } = await register({
      number: 'MF-005',
      name: 'Laptop',
      value: '6000.00',
      lifeMonths: 36,
      fiscalLifeMonths: 36,
    });
    await s.invoke(s.owner, 'assets.dispose', {
      assetId,
      date: '2026-06-20',
      evidenceId: (await s.evidence('pv-casare.pdf')).id,
    });
    await s.book('assets.depreciate', { month: '2026-04' });
    await s.book('assets.depreciate', { month: '2026-05' });
    // Whether June is depreciated is the company's policy; without it nothing proceeds.
    const june = await s.propose('assets.depreciate', { month: '2026-06' });
    expect(codes(june)).toEqual(['POLICY_MISSING']);
    await s.invoke(s.owner, 'profile.record', {
      axis: 'policy.assets.disposal_month',
      value: 'included',
      effectiveFrom: '2026-01-01',
      evidenceId: (await s.evidence('politici-contabile.pdf')).id,
    });
    const early = await s.propose('assets.derecognize', { assetId });
    expect(codes(early)).toEqual(['DEPRECIATION_DUE']);
    await s.post(await s.approve(await s.revise('assets.depreciate', june, { month: '2026-06' })));
    const derecognized = await s.revise('assets.derecognize', early, { assetId });
    expect(lines(derecognized)).toEqual(['D 2814 500.00', 'D 6583 5500.00', 'C 214 6000.00']);
    await s.post(await s.approve(derecognized));
    expect(codes(await s.propose('assets.depreciate', { month: '2026-07' }))).toEqual([
      'NOTHING_TO_DEPRECIATE',
    ]);
  });

  test('refuses an asset outside fixed-asset accounts, or a reused inventory number', async () => {
    const { s, register } = await company();
    expect(
      (
        await s.refused(
          register({
            number: 'MF-003',
            name: 'X',
            value: '10',
            lifeMonths: 12,
            fiscalLifeMonths: 12,
            account: '6028',
          }),
        )
      )?.code,
    ).toBeDefined();
    await register({
      number: 'MF-004',
      name: 'Imprimantă',
      value: '3000',
      lifeMonths: 36,
      fiscalLifeMonths: 36,
    });
    expect(
      (
        await s.refused(
          register({
            number: 'MF-004',
            name: 'Alta',
            value: '10',
            lifeMonths: 12,
            fiscalLifeMonths: 12,
          }),
        )
      )?.code,
    ).toBe('ASSET_NUMBER');
  });
});

describe('fixed-asset takeover', () => {
  test('continuation matches the native schedule for all 22 months, including a disposal in month six', async () => {
    const native = await company({ year: 2024 });
    let sequence = 0;
    const opening = await company({
      clock: () => Date.UTC(2026, 11, 9),
      ids: () => `00000000-0000-4000-8000-${String(++sequence).padStart(12, '0')}`,
    });
    await native.s.invoke(native.s.owner, 'years.create', year(2025));
    await native.s.invoke(native.s.owner, 'years.create', year(2026));
    for (const { s } of [native, opening]) await s.invoke(s.owner, 'years.create', year(2027));
    await native.s.book(
      'ledger.general',
      journal(
        (await native.s.evidence('achizitie.pdf')).id,
        [
          { account: '214', side: 'D', amount: '2000.00' },
          { account: '1012', side: 'C', amount: '2000.00' },
        ],
        { date: '2024-10-10' },
      ),
    );
    const register = async (fixture: typeof native) => [
      await fixture.register({ ...previousCard('MF-001'), value: '1000.00' }),
      await fixture.register({ ...previousCard('MF-002'), value: '1000.00' }),
    ];
    const nativeCards = await register(native);
    for (const month of [
      '2024-11',
      '2024-12',
      ...Array.from({ length: 12 }, (_, i) => `2025-${String(i + 1).padStart(2, '0')}`),
    ])
      await native.s.book('assets.depreciate', { month });

    await openAssets(opening.s, '2000.00', '777.78', '1222.22');
    const carriedCards = await register(opening);
    const input = {
      date: cutover,
      evidenceId: (
        await opening.s.evidence('registru-mijloace-fixe.pdf', 'Registru sintetic de preluare')
      ).id,
      assets: carriedCards.map(({ id }) => carried(id, '388.89')),
    };
    const proposed = await opening.s.propose('assets.takeover', input);
    // The effect hash binds the persisted effect and read-set.
    expect(proposed.effectHash).toBe(
      '1355bf25f90f2f9af4f7705de7d54a3a4a2989a495255e54726b96407b741a46',
    );
    expect((await preview(opening.s, input)).subject).toBe('opening:2026-01-01:assets');
    expect(proposed.effect?.journalCode).toBe('DESCHIDERE');
    expect(proposed.issues).toMatchObject([{ code: fiscalAck, severity: 'ack' }]);
    expect((await opening.s.refused(opening.s.approve(proposed)))?.code).toBe(
      'ACKNOWLEDGEMENT_REQUIRED',
    );
    expect(lines(proposed)).toEqual([
      'D 2814 388.89',
      'C 2814 388.89',
      'D 2814 388.89',
      'C 2814 388.89',
    ]);
    expect(proposed.effect?.lines.map((line) => line.analytics?.item ?? null)).toEqual([
      null,
      carriedCards[0]!.id,
      null,
      carriedCards[1]!.id,
    ]);
    await opening.s.post(await opening.s.approve(proposed, opening.s.reviewer, [fiscalAck]));
    const balance = (await opening.s.trialBalance()).rows.find((row) => row.account === '2814');
    expect(balance?.opening).toEqual({ debit: '0.00', credit: '777.78' });
    expect(balance?.current).toEqual({ debit: '0.00', credit: '0.00' });
    expect(assetAgent.documentTypes[0]?.evidenceFor).toContain('assets.takeover');
    expect(opening.s.engine.operations.get('assets.takeover.propose')).toMatchObject({
      toolset: 'books',
      dataClasses: ['books'],
      reversible: true,
      externalEffect: false,
    });

    const values = async (s: Scenario) =>
      (
        await s.list<{
          number: string;
          depreciated: string;
          remaining: string;
          disposedOn: string | null;
        }>(s.owner, 'assets.list')
      ).map(({ number, depreciated, remaining, disposedOn }) => ({
        number,
        depreciated,
        remaining,
        disposedOn,
      }));
    expect(await values(opening.s)).toEqual(await values(native.s));
    for (const s of [native.s, opening.s])
      await s.invoke(s.owner, 'profile.record', {
        axis: 'policy.assets.disposal_month',
        value: 'included',
        effectiveFrom: cutover,
        evidenceId: (await s.evidence('politici-contabile.pdf')).id,
      });
    for (let m = 0; m < 22; m++) {
      const month = `${m < 12 ? 2026 : 2027}-${String((m % 12) + 1).padStart(2, '0')}`;
      const a = await native.s.book('assets.depreciate', { month });
      const b = await opening.s.book('assets.depreciate', { month });
      expect(lines(b)).toEqual(lines(a));
      if (month === '2026-06') {
        const dispose = async (s: Scenario, assetId: string) => {
          await s.invoke(s.owner, 'assets.dispose', {
            assetId,
            date: '2026-06-30',
            evidenceId: (await s.evidence('pv-casare.pdf')).id,
          });
          return s.book('assets.derecognize', { assetId });
        };
        const a = await dispose(native.s, nativeCards[1]!.id);
        const b = await dispose(opening.s, carriedCards[1]!.id);
        expect(lines(b)).toEqual(lines(a));
        expect(lines(b)).toEqual(['D 2814 555.56', 'D 6583 444.44', 'C 214 1000.00']);
      }
      expect(await values(opening.s)).toEqual(await values(native.s));
    }
    expect((await values(opening.s))[0]).toMatchObject({
      depreciated: '1000.00',
      remaining: '0.00',
    });
  });

  test('refuses missing evidence, missing opening, invalid cards, dates, amounts and remaining life', async () => {
    const { s, register } = await company();
    const { id } = await register(previousCard('MF-001'));
    const unknown = '00000000-0000-4000-8000-999999999999';
    const input = await takeoverInput(s, [carried(id)]);
    const refuse = async (changes: Partial<typeof input>, code: string) => {
      const p = await preview(s, { ...input, ...changes });
      expect(p.effect).toBeNull();
      expect(p.issues).toContainEqual(expect.objectContaining({ code, severity: 'block' }));
    };
    await refuse({}, 'ASSET_TAKEOVER_OPENING');
    await openAssets(s);
    await refuse({ evidenceId: unknown }, 'EVIDENCE');
    await refuse({ date: '2026-01-02' }, 'OPENING_DATE');
    await s.invoke(s.owner, 'years.create', year(2027));
    await refuse({ date: '2027-01-01' }, 'OPENING_EARLIER_YEAR');
    await refuse({ assets: [carried(unknown)] }, 'ASSET');
    const sameDay = await register({ ...previousCard('MF-002'), commissionedOn: cutover });
    await refuse({ assets: [carried(sameDay.id, '0.00', 36)] }, 'ASSET_TAKEOVER_COMMISSIONED');
    await refuse({ assets: [carried(id, '3600.01')] }, 'ASSET_TAKEOVER_COST');
    await refuse({ assets: [carried(id, '1400.01')] }, 'ASSET_TAKEOVER_EXCEEDS');
    const second = await register(previousCard('MF-003'));
    await refuse(
      { assets: [carried(id, '700.00'), carried(second.id, '700.01')] },
      'ASSET_TAKEOVER_EXCEEDS',
    );
    await refuse({ assets: [carried(id, '1400.00', 21)] }, 'ASSET_TAKEOVER_LIFE');
    await refuse({ assets: [carried(id), carried(id)] }, 'ASSET_ALREADY_TAKEN_OVER');
    const expired = await register({ ...previousCard('MF-004'), lifeMonths: 12 });
    await refuse({ assets: [carried(expired.id, '1400.00', 0)] }, 'ASSET_TAKEOVER_RESIDUAL');
    await s.invoke(s.owner, 'assets.dispose', {
      assetId: second.id,
      date: '2025-12-15',
      evidenceId: (await s.evidence('pv-casare.pdf')).id,
    });
    await refuse({ assets: [carried(second.id)] }, 'ASSET_DISPOSED');
  });

  test('limits 28x to its current untagged balance and compares 21x at cutover', async () => {
    const { s, register } = await company();
    const { id } = await register(previousCard('MF-001'));
    const opening = await openAssets(s);
    const reversal = await s.book('ledger.reverse', {
      entryId: opening.entry!.id,
      date: '2026-01-05',
      method: 'red',
      evidenceId: (await s.evidence('corectie.pdf')).id,
      reason: 'Corecție balanță',
    });
    expect(reversal.effect?.journalCode).toBe('DESCHIDERE');
    await openAssets(s);
    const oversized = await preview(s, await takeoverInput(s, [carried(id, '2800.00')]));
    expect(oversized.effect).toBeNull();
    expect(oversized.issues).toMatchObject([
      {
        code: 'ASSET_TAKEOVER_EXCEEDS',
        severity: 'block',
        message: expect.stringContaining('1400.00'),
      },
    ]);

    const second = await register({ ...previousCard('MF-002'), value: '4000.00' });
    for (const [value, effectiveFrom] of [
      ['micro', cutover],
      ['profit', '2027-01-01'],
    ])
      await s.invoke(s.owner, 'profile.record', {
        axis: 'income_tax',
        value,
        effectiveFrom,
        evidenceId: (await s.evidence('regim.pdf')).id,
      });
    const draft = await s.propose(
      'assets.takeover',
      await takeoverInput(s, [carried(id, '700.00'), carried(second.id, '700.00')]),
    );
    const costAck = 'ASSET_TAKEOVER_COST_BALANCE';
    expect(draft.issues.filter((issue) => issue.severity === 'ack')).toMatchObject([
      { code: costAck, details: { account: '214', cost: '7600.00', balance: '7200.00' } },
      {
        code: fiscalAck,
        message: expect.stringContaining('valorile fiscale nu au fost reconciliate'),
      },
    ]);
    expect((await s.refused(s.approve(draft, s.reviewer, [fiscalAck])))?.code).toBe(
      'ACKNOWLEDGEMENT_REQUIRED',
    );
    expect((await s.post(await s.approve(draft, s.reviewer, [fiscalAck, costAck]))).status).toBe(
      'posted',
    );
  });

  test('holds one opening subject, and rechecks the absence of ordinary postings at posting', async () => {
    const { s, register } = await company();
    const { id } = await register(previousCard('MF-001'));
    await openAssets(s);
    const input = await takeoverInput(s, [carried(id)]);
    const draft = await s.propose('assets.takeover', input);
    const approved = await s.approve(draft, s.reviewer, [fiscalAck]);
    const ordinary = journal(
      (await s.evidence('nota-curenta.pdf')).id,
      [
        { account: '5121', side: 'D', amount: '1.00' },
        { account: '1012', side: 'C', amount: '1.00' },
      ],
      { date: '2026-02-01' },
    );
    await s.book('ledger.general', ordinary);
    expect((await s.refused(s.post(approved)))?.code).toBe('STALE');
    expect((await s.revise('assets.takeover', approved, input)).issues).toMatchObject([
      { code: 'ASSET_TAKEOVER_LATE', severity: 'block' },
    ]);

    const clean = await company();
    const card = await clean.register(previousCard('MF-001'));
    await openAssets(clean.s);
    const same = await takeoverInput(clean.s, [carried(card.id)]);
    const posted = await takeOver(clean.s, same);
    expect((await clean.s.propose('assets.takeover', same)).entry?.id).toBe(posted.entry?.id);
    expect(
      (
        await clean.s.refused(
          clean.s.propose('assets.takeover', await takeoverInput(clean.s, same.assets)),
        )
      )?.code,
    ).toBe('SUBJECT_EXISTS');
    // Evaluate the same date after posting, past admission's idempotent return of the holder.
    const evaluated = await clean.s.db.read((tx) =>
      clean.s.engine.proposals.evaluate(
        tx,
        clean.s.owner.companyId,
        null,
        assetTakeover,
        assetTakeover.input.parse(same),
      ),
    );
    expect(evaluated.effect).toBeNull();
    expect(evaluated.issues).toMatchObject([
      { code: 'ASSET_ALREADY_TAKEN_OVER', severity: 'block' },
    ]);
    expect(
      (await clean.s.refused(clean.s.invoke(clean.s.owner, 'years.create', year(2025))))?.code,
    ).toBe('YEAR_BEFORE_OPENING');
  });

  test('continuation redistributes a non-native opening balance and reaches cost in the last month', async () => {
    const { s, register } = await company();
    const card = (number: string) => ({
      ...previousCard(number),
      value: '1.00',
      commissionedOn: '2025-09-15',
      lifeMonths: 6,
    });
    const { id } = await register(card('MF-001'));
    const disposed = await register(card('MF-002'));
    await openAssets(s, '2.00', '0.90', '1.10');
    const posted = await takeOver(
      s,
      await takeoverInput(s, [carried(id, '0.45', 3), carried(disposed.id, '0.45', 3)]),
    );
    expect(posted.issues).toMatchObject([
      {
        code: 'ASSET_TAKEOVER_SCHEDULE',
        severity: 'info',
        details: { assetId: id, depreciated: '0.45', straightLine: '0.50' },
      },
      {
        code: 'ASSET_TAKEOVER_SCHEDULE',
        severity: 'info',
        details: { assetId: disposed.id, depreciated: '0.45', straightLine: '0.50' },
      },
      { code: fiscalAck, severity: 'ack' },
    ]);
    expect(lines(await s.book('assets.depreciate', { month: '2026-01' }))).toEqual([
      'D 6811 0.36',
      'C 2814 0.18',
      'C 2814 0.18',
    ]);
    await s.invoke(s.owner, 'profile.record', {
      axis: 'policy.assets.disposal_month',
      value: 'excluded',
      effectiveFrom: cutover,
      evidenceId: (await s.evidence('politici-contabile.pdf')).id,
    });
    await s.invoke(s.owner, 'assets.dispose', {
      assetId: disposed.id,
      date: '2026-02-01',
      evidenceId: (await s.evidence('pv-casare.pdf')).id,
    });
    expect(lines(await s.book('assets.derecognize', { assetId: disposed.id }))).toEqual([
      'D 2814 0.63',
      'D 6583 0.37',
      'C 214 1.00',
    ]);
    for (const [month, amount] of [
      ['2026-02', '0.19'],
      ['2026-03', '0.18'],
    ]) {
      expect(lines(await s.book('assets.depreciate', { month }))).toEqual([
        `D 6811 ${amount}`,
        `C 2814 ${amount}`,
      ]);
    }
    expect((await s.list(s.owner, 'assets.list'))[0]).toMatchObject({
      depreciated: '1.00',
      remaining: '0.00',
    });
    expect(codes(await s.propose('assets.depreciate', { month: '2026-04' }))).toEqual([
      'NOTHING_TO_DEPRECIATE',
    ]);
  });

  test('a late card blocks depreciation and ordinary postings lock the opening and takeover', async () => {
    const { s, register } = await company();
    const { id } = await register(previousCard('MF-001'));
    const opening = await openAssets(s);
    const posted = await takeOver(s, await takeoverInput(s, [carried(id)]));
    expect(posted.effect?.explanation.summary).toBe('1 mijloc fix preluat în registru.');
    await s.book('assets.depreciate', { month: '2026-01' });
    const missing = await register(previousCard('MF-002'));
    const expand = await takeoverInput(s, [carried(id), carried(missing.id)]);
    expect(await s.refused(s.propose('assets.takeover', expand))).toMatchObject({
      code: 'SUBJECT_EXISTS',
      message: expect.stringContaining('Reconstituiți registrele de la deschidere'),
    });
    const month = await s.propose('assets.depreciate', { month: '2026-02' });
    expect(month.effect).toBeNull();
    expect(month.issues).toMatchObject([
      {
        code: 'DEPRECIATION_GAP',
        severity: 'block',
        message: expect.stringContaining('Reconstituiți registrele de la deschidere'),
      },
    ]);
    // The takeover can only be rebuilt; the general opening's balances still take a correcting entry.
    for (const [entry, message] of [
      [
        posted.entry!,
        /^Preluarea mijloacelor fixe nu mai poate fi stornată după .*Reconstituiți registrele de la deschidere într-o companie nouă, /,
      ],
      [
        opening.entry!,
        /^Nota generală de deschidere nu mai poate fi stornată: .*Corectați soldurile preluate printr-o înregistrare curentă\.$/,
      ],
    ] as const) {
      const reversal = await preview(
        s,
        {
          entryId: entry.id,
          date: cutover,
          method: 'red',
          evidenceId: (await s.evidence('corectie.pdf')).id,
          reason: 'Corecție preluare',
        },
        'ledger.reverse',
      );
      expect(reversal.blocking).toBe(true);
      expect(reversal.issues).toMatchObject([
        {
          code: 'ASSET_TAKEOVER_LATE',
          severity: 'block',
          message: expect.stringMatching(message),
        },
      ]);
    }
  });

  test('records a zero anchor without ledger lines and can reverse it on the opening date', async () => {
    const { s, register } = await company();
    const { id } = await register(previousCard('MF-001'));
    const opening = await openAssets(s, '3600.00', '0.00', '3600.00');
    const input = await takeoverInput(s, [carried(id, '0.00')]);
    const posted = await takeOver(s, input);
    expect(posted.effect).toMatchObject({
      journalClass: 'memo',
      journalCode: 'DESCHIDERE',
      lines: [],
    });
    const before = await preview(s, { month: '2026-01' }, 'assets.depreciate');
    expect(before.effect?.lines[0]?.amount).toBe('163.64');
    const reverse = {
      entryId: posted.entry!.id,
      date: cutover,
      method: 'red',
      evidenceId: (await s.evidence('corectie.pdf')).id,
      reason: 'Corecție registru',
    };
    expect(
      (await preview(s, { ...reverse, date: '2026-02-01' }, 'ledger.reverse')).issues[0]?.code,
    ).toBe('ASSET_TAKEOVER_REVERSAL_DATE');
    expect(
      (await preview(s, { ...reverse, entryId: opening.entry!.id }, 'ledger.reverse')).issues[0]
        ?.code,
    ).toBe('ASSET_TAKEOVER_DEPENDENCY');
    expect((await s.book('ledger.reverse', reverse)).effect?.journalClass).toBe('memo');
    const after = await preview(s, { month: '2026-01' }, 'assets.depreciate');
    expect(after.issues[0]?.code).toBe('DEPRECIATION_GAP');
    expect((await takeOver(s, input)).entry?.id).not.toBe(posted.entry?.id);
  });

  test('carries a fully depreciated asset whose life ended before cutover', async () => {
    const { s, register } = await company();
    const { id } = await register({ ...previousCard('MF-001'), lifeMonths: 12 });
    await openAssets(s, '3600.00', '3600.00', '0.00');
    await takeOver(s, await takeoverInput(s, [carried(id, '3600.00', 0)]));
    expect((await s.list(s.owner, 'assets.list'))[0]).toMatchObject({
      depreciated: '3600.00',
      remaining: '0.00',
    });
    expect(codes(await s.propose('assets.depreciate', { month: '2026-01' }))).toEqual([
      'NOTHING_TO_DEPRECIATE',
    ]);
  });
});
