import { afterAll, describe, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import type { DeclarationValidator } from '../../source/engine/adapters/declaration-validator';
import type { ActionView } from '../../source/engine/kernel/actions';
import type { ProposalView } from '../../source/engine/kernel/views';
import { cui, january, vatBooks, type VatBooks } from './fixtures/vat-carry';
import { camt, camtEntry, iban } from './fixtures/bank';
import { pdfDocument, show } from './fixtures/pdf';

// Synthetic company opening its books on 1 January 2026 with balances towards the state. Expected
// amounts and dates by hand: a period's VAT, D112 and D100 are due by the 25th of the next month
// (Codul fiscal art. 323, 147 alin. (1), 41), 25 January 2026 and 25 October 2025 fall on a
// weekend, and what falls due on 25 December is due by the 21st or the working day before (Codul
// de procedură fiscală art. 155 alin. (2)); rd. 38 and rd. 41 of
// D300 take the previous return's unpaid and carried-forward balances (art. 303 alin. (7)).
const open: VatBooks[] = [];
afterAll(async () => {
  await Promise.all(open.map(({ s }) => s.dispose()));
});

const codes = (proposal: ProposalView) => proposal.issues.map((issue) => issue.code);
type Position = {
  openItem: string;
  account: string;
  claim: boolean;
  type: string;
  period: string | null;
  due: string | null;
  opening: string | null;
  balance?: string;
};

/** A validator that accepts every return: these tests read what the engine wrote. */
const accepts: DeclarationValidator = {
  id: 'accepts',
  validate: async () => ({ ok: true, messages: [] }),
  pdf: async () => ({ ok: false, messages: [] }),
};

async function books(
  balances: { account: string; side: 'D' | 'C'; amount: string }[],
  authorityKind = 'ro_public_institution',
) {
  const made = await vatBooks(2026, false, accepts);
  open.push(made);
  const { s } = made;
  const authority = await s.invoke<{ id: string }>(s.owner, 'parties.create', {
    kind: authorityKind,
    country: 'RO',
    name: 'ANAF',
  });
  const bank = balances.reduce(
    (sum, line) => sum + (line.side === 'C' ? 1n : -1n) * BigInt(line.amount.replace('.', '')),
    5_000_000n,
  );
  const amount = `${bank / 100n}.${String(bank % 100n).padStart(2, '0')}`;
  const general = await made.opening(
    [
      { account: '5121', side: 'D', amount },
      ...balances.map((line) => ({ ...line, newItem: `b-${line.account}` })),
      { account: '1012', side: 'C', amount: '50000.00' },
    ],
    {
      newItems: balances.map((line) => ({ ref: `b-${line.account}`, partyId: authority.id })),
    },
  );
  const item = new Map(
    general.effect!.openItems.map((spec) => [spec.controlAccount, spec.id] as const),
  );
  const input = (items: { account: string; rows: Record<string, unknown>[] }[], round = 1) => ({
    date: '2026-01-01',
    evidenceId: made.evidenceId,
    openingEntryId: general.entry!.id,
    round,
    items: items.map(({ account, rows }) => ({ openItem: item.get(account)!, rows })),
  });
  const propose = (items: Parameters<typeof input>[0], round?: number) =>
    s.propose('tax.opening', input(items, round));
  /** The codes a preview gives, without a proposal. */
  const previewed = async (treatment: string, given: unknown) =>
    (
      await s.invoke<{ issues: { code: string }[] }>(s.owner, 'proposals.preview', {
        treatment,
        input: given,
      })
    ).issues.map((issue) => issue.code);
  const preview = (items: Parameters<typeof input>[0], extra: Record<string, unknown> = {}) =>
    previewed('tax.opening', { ...input(items), ...extra });
  const balance = async () =>
    (
      await s.invoke<{ rows: { account: string }[] }>(s.owner, 'ledger.trialBalance', {
        financialYearId: s.year.id,
      })
    ).rows;
  return {
    ...made,
    authority: authority.id,
    general,
    item,
    input,
    propose,
    preview,
    previewed,
    balance,
  };
}

const d300 = (made: VatBooks, options: Record<string, unknown> = {}, period = january) =>
  made.s.invoke<{ id: string; evidenceId: string; state: string }>(
    made.s.owner,
    'declarations.prepare',
    {
      kind: 'D300',
      period,
      options: {
        declarant: { lastName: 'Popescu', firstName: 'Ana', role: 'Administrator' },
        caen: '6201',
        bank: 'Banca Exemplu',
        account: iban,
        refundRequested: false,
        ...options,
      },
    },
  );
async function xml(made: VatBooks, options: Record<string, unknown> = {}) {
  const { evidenceId } = await d300(made, options);
  const file = await made.s.invoke<{ base64: string }>(made.s.owner, 'evidence.get', {
    id: evidenceId,
  });
  return Buffer.from(file.base64, 'base64').toString();
}
/** The codes a preparation is refused with. */
const refusedFor = async (prepared: Promise<unknown>) => {
  try {
    await prepared;
    return [];
  } catch (error) {
    const { code, details } = error as {
      code: string;
      details?: { problems?: { code: string }[] };
    };
    return details?.problems?.map((problem) => problem.code) ?? [code];
  }
};
const vatRow = (period: string, amount: string, kind = 'principal') => ({
  kind,
  type: 'vat',
  period,
  amount,
});
/** A VAT payment from the bank account the opening left with `opening`. */
async function movement(
  made: Awaited<ReturnType<typeof books>>,
  amount: string,
  opening: string,
  closing: string,
) {
  const { s } = made;
  await made.fact('tax.facilities', 'none', '2026-01-01');
  const { id: evidenceId } = await s.invoke<{ id: string }>(s.owner, 'evidence.record', {
    filename: 'extras.xml',
    mediaType: 'application/xml',
    base64: Buffer.from(
      camt({
        opening,
        closing,
        from: '2026-01-01',
        to: '2026-01-31',
        entries: camtEntry({ amount, bankRef: 'TVA-1', date: '2026-01-26', text: 'Plata TVA' }),
      }),
    ).toString('base64'),
  });
  await s.invoke(s.owner, 'bank.import', { evidenceId, financialYearId: s.year.id });
  const [found] = await s.list<{ id: string }>(s.owner, 'bank.movements');
  return found!.id;
}
const storno = (made: { evidenceId: string }, entryId: string, date: string) => ({
  entryId,
  date,
  method: 'red',
  reason: 'Se reface după defalcare',
  evidenceId: made.evidenceId,
});
async function sale(made: Awaited<ReturnType<typeof books>>) {
  const document = await made.doc({
    direction: 'sale',
    number: 'V-1',
    date: '2026-01-10',
    note: undefined,
    net: '1000.00',
    tax: '210.00',
    gross: '1210.00',
  });
  await made.post('invoices.recognize', { documentId: document.id, account: '704' });
  await made.post('vat.settle', {
    period: january,
    date: '2026-01-31',
    authorityId: made.authority,
    offsetCarried: true,
    evidenceId: made.evidenceId,
  });
}
async function authorize({ s }: VatBooks, artifactId: string) {
  const view = await s.invoke<ActionView>(s.owner, 'declarations.authorize.request', {
    artifactId,
  });
  await s.invoke(s.reviewer, 'actions.approve', { id: view.id, previewHash: view.previewHash });
  await s.invoke(s.reviewer, 'actions.execute', { id: view.id });
}
const row = (text: string, element: string) =>
  new RegExp(`\\b${element}="(-?\\d+)"`).exec(text)?.[1] ?? '0';

describe('itemizing the opening balances towards the state', () => {
  test('VAT owed in euro, the Union scheme’s, stays outside the account in lei and its returns', async () => {
    const made = await vatBooks(2026, false, accepts);
    open.push(made);
    const { s } = made;
    const { id: authority } = await s.invoke<{ id: string }>(s.owner, 'parties.create', {
      kind: 'ro_public_institution',
      country: 'RO',
      name: 'ANAF',
    });
    const { id: rates } = await s.invoke<{ id: string }>(s.owner, 'evidence.record', {
      filename: 'bnr.xml',
      mediaType: 'application/xml',
      base64: Buffer.from(
        `<?xml version="1.0"?>
<DataSet xmlns="http://www.bnr.ro/xsd"><Header><Publisher>National Bank of Romania</Publisher><PublishingDate>2025-12-31</PublishingDate><MessageType>DR</MessageType></Header>
<Body><Subject>Reference rates</Subject><OrigCurrency>RON</OrigCurrency>
<Cube date="2025-12-31"><Rate currency="EUR">5.0000</Rate></Cube>
</Body></DataSet>`,
      ).toString('base64'),
    });
    await s.invoke(s.owner, 'fx.importBnr', { evidenceId: rates });
    const general = await made.opening(
      [
        { account: '5121', side: 'D', amount: '50800.00' },
        { account: '4423', side: 'C', amount: '300.00', newItem: 'lei' },
        {
          account: '4423',
          side: 'C',
          amount: '500.00',
          newItem: 'euro',
          currency: { code: 'EUR', amount: '100.00', rate: '5.0000', rateId: 'BNR/EUR/2025-12-31' },
        },
        { account: '1012', side: 'C', amount: '50000.00' },
      ],
      {
        newItems: [
          { ref: 'lei', partyId: authority },
          { ref: 'euro', partyId: authority },
        ],
      },
    );
    const item = (currency: string) =>
      general.effect!.openItems.find((spec) => spec.currency === currency)!.id;
    // Asked of the lei alone.
    expect(
      (await s.work(s.owner))
        .filter(({ kind }) => kind === 'taxaccount.unitemized')
        .map(({ subject }) => subject.id),
    ).toEqual([item('RON')]);
    const itemized = (openItem: string, amount: string) => ({
      date: '2026-01-01',
      evidenceId: made.evidenceId,
      openingEntryId: general.entry!.id,
      round: 1,
      items: [{ openItem, rows: [vatRow('2025-12', amount)] }],
    });
    const seen = await s.invoke<{ issues: { code: string }[] }>(s.owner, 'proposals.preview', {
      treatment: 'tax.opening',
      input: itemized(item('EUR'), '500.00'),
    });
    expect(seen.issues.map(({ code }) => code)).toEqual(['CURRENCY']);
    await made.post('tax.opening', itemized(item('RON'), '300.00'));
    // The return starts from the lei; the position shows both.
    expect(row(await xml(made), 'R35_2')).toBe('300');
    const { items } = await s.invoke<{
      items: {
        account: string;
        currency: string;
        balanceCurrency: string | null;
        balance: string;
      }[];
    }>(s.owner, 'taxaccount.position', { date: '2026-01-15' });
    expect(
      items
        .map(({ currency, balanceCurrency, balance }) => [currency, balanceCurrency, balance])
        .sort(),
    ).toEqual([
      ['EUR', '100.00', '500.00'],
      ['RON', null, '300.00'],
    ]);
  });

  test('each obligation gets its period and due date, and no account balance changes', async () => {
    const made = await books([
      { account: '4423', side: 'C', amount: '900.00' },
      { account: '4315', side: 'C', amount: '250.00' },
      { account: '4411', side: 'C', amount: '300.00' },
    ]);
    const before = await made.balance();
    const proposal = await made.propose([
      {
        account: '4423',
        rows: [
          { kind: 'principal', type: 'vat', period: '2025-11', amount: '400.00' },
          { kind: 'principal', type: 'vat', period: '2025-12', amount: '500.00' },
        ],
      },
      {
        account: '4315',
        // The D112 period of 2025 is not recorded, so its deadline is the person's to state.
        rows: [
          {
            kind: 'principal',
            type: 'cas',
            period: '2025-12',
            amount: '250.00',
            dueDate: '2026-01-26',
          },
        ],
      },
      {
        account: '4411',
        // Owed 500.00 for the third quarter and 200.00 overpaid for the second: two rows.
        rows: [
          {
            kind: 'principal',
            type: 'profit',
            period: '2025-Q3',
            amount: '500.00',
            dueDate: '2025-10-27',
          },
          { kind: 'overpaid', type: 'profit', period: '2025-Q2', amount: '200.00' },
        ],
      },
    ]);
    // The register has no deadline of the quarterly profit tax for 2025: the proposal says it rests
    // on the date a person stated, and records the rule it looked for.
    expect(codes(proposal)).toEqual(['RULE_GAP', 'TAX_OPENING_DUE_STATED']);
    expect(proposal.issues[0]).toMatchObject({
      severity: 'info',
      message:
        'Impozit pe profit 2025-Q3: termenul legal de plată nu este în registrul de reguli; scadența este cea indicată de o persoană.',
      details: { key: 'ro.deadline.D100.profit' },
    });
    await made.s.post(await made.approved(proposal));
    expect(await made.balance()).toEqual(before);

    const { items } = await made.s.invoke<{ items: Position[] }>(
      made.s.owner,
      'taxaccount.position',
      { date: '2026-01-01' },
    );
    const seen = items
      .map((item) => [item.account, item.type, item.period, item.due, item.claim, item.opening])
      .sort();
    expect(seen).toEqual(
      [
        ['4315', 'cas', '2025-12', '2026-01-26', false, 'itemized'],
        ['4411', 'overpaid', '2025-Q2', null, true, 'itemized'],
        ['4411', 'profit', '2025-Q3', '2025-10-27', false, 'itemized'],
        ['4423', 'vat', '2025-11', '2025-12-19', false, 'itemized'],
        ['4423', 'vat', '2025-12', '2026-01-26', false, 'itemized'],
      ].sort(),
    );
  });

  test('what cannot be itemized is confirmed, stays asked and is itemized by a later round', async () => {
    const made = await books([{ account: '4423', side: 'C', amount: '900.00' }]);
    const row = { kind: 'principal', type: 'vat', period: '2025-12', amount: '600.00' };
    const first = await made.propose([{ account: '4423', rows: [row] }]);
    expect(codes(first)).toEqual(['TAX_OPENING_REMAINDER']);
    await made.s.post(await made.approved(first));
    const waiting = async () =>
      (await made.s.work(made.s.owner)).filter((item) => item.kind === 'taxaccount.unitemized');
    const [work] = await waiting();
    expect(work!.subject.id).toBe(made.item.get('4423')!);
    expect(work!.message).toContain('300,00 lei');

    // The same obligation cannot be itemized twice; another period can.
    expect(
      await made.preview([{ account: '4423', rows: [{ ...row, amount: '300.00' }] }], { round: 2 }),
    ).toContain('TAX_OPENING_DUPLICATE');
    await made.s.book(
      'tax.opening',
      made.input([{ account: '4423', rows: [{ ...row, period: '2025-10', amount: '300.00' }] }], 2),
    );
    expect(await waiting()).toEqual([]);
  });

  test('a period is never guessed, netted or taken from the current books', async () => {
    const made = await books([
      { account: '4423', side: 'C', amount: '900.00' },
      { account: '4424', side: 'D', amount: '100.00' },
      { account: '4481', side: 'C', amount: '50.00' },
    ]);
    const refused = async (account: string, rows: Record<string, unknown>[]) =>
      made.preview([{ account, rows }]);
    const vat = { kind: 'principal', type: 'vat', period: '2025-12', amount: '900.00' };
    expect(await refused('4423', [{ ...vat, period: undefined }])).toEqual(['TAX_OPENING_PERIOD']);
    expect(await refused('4423', [{ ...vat, period: '2025' }])).toEqual(['TAX_OPENING_PERIOD']);
    expect(await refused('4423', [{ ...vat, period: '2026-01' }])).toEqual(['TAX_OPENING_PERIOD']);
    expect(await refused('4423', [{ ...vat, type: 'cas' }])).toEqual(['TAX_OPENING_TYPE']);
    expect(await refused('4423', [{ ...vat, amount: '900.01' }])).toEqual(['TAX_OPENING_EXCEEDS']);
    expect(await refused('4423', [{ ...vat, amount: '0.00' }])).toEqual(['TAX_OPENING_AMOUNT']);
    expect(await refused('4423', [vat, vat])).toContain('TAX_OPENING_DUPLICATE');
    expect(await refused('4424', [{ ...vat, amount: '100.00' }])).toEqual(['TAX_OPENING_KIND']);
    // A decision's accessories are due when the decision says.
    expect(
      await refused('4481', [
        { kind: 'interest', type: 'vat', period: '2025-06', amount: '50.00' },
      ]),
    ).toEqual(['TAX_OPENING_DUE']);
    expect(
      await made.preview([{ account: '4423', rows: [vat] }], {
        openingEntryId: crypto.randomUUID(),
      }),
    ).toEqual(['TAX_OPENING_ENTRY']);
  });

  test('a tax with a name of its own is itemized once', async () => {
    const made = await books([{ account: '447', side: 'C', amount: '900.00' }]);
    const fund = {
      kind: 'principal',
      type: 'other',
      label: 'Fond de mediu',
      period: '2025-12',
      amount: '300.00',
      dueDate: '2026-01-26',
    };
    await made.post('tax.opening', made.input([{ account: '447', rows: [fund] }]));
    const again = (label: string) =>
      made.preview([{ account: '447', rows: [{ ...fund, label }] }], { round: 2 });
    expect(await again('fond de  MEDIU')).toContain('TAX_OPENING_DUPLICATE');
    expect(await again('Fond de handicap')).not.toContain('TAX_OPENING_DUPLICATE');
  });

  test('a balance opened on a partner that is no authority is refused', async () => {
    const made = await books([{ account: '4423', side: 'C', amount: '900.00' }], 'ro_legal_entity');
    const proposal = await made.propose([
      {
        account: '4423',
        rows: [{ kind: 'principal', type: 'vat', period: '2025-12', amount: '900.00' }],
      },
    ]);
    expect(codes(proposal)).toEqual(['TAX_AUTHORITY']);
  });

  test('the general opening is not reversed while its itemization stands', async () => {
    const made = await books([{ account: '4423', side: 'C', amount: '900.00' }]);
    const posted = await made.s.book(
      'tax.opening',
      made.input([
        {
          account: '4423',
          rows: [{ kind: 'principal', type: 'vat', period: '2025-12', amount: '900.00' }],
        },
      ]),
    );
    const reversal = (entryId: string) => ({
      entryId,
      date: '2026-01-01',
      method: 'red',
      reason: 'Preluare greșită',
      evidenceId: made.evidenceId,
    });
    const reverse = (entryId: string) => made.previewed('ledger.reverse', reversal(entryId));
    expect(await reverse(made.general.entry!.id)).toContain('TAX_OPENING_DEPENDENCY');
    // Its storno is dated the day the books open, or the balance would stand twice until then.
    const late = { ...reversal(posted.entry!.id), date: '2026-01-15' };
    expect(await made.previewed('ledger.reverse', late)).toContain('TAX_OPENING_REVERSAL_DATE');
    await made.post('ledger.reverse', reversal(posted.entry!.id));
    expect(await reverse(made.general.entry!.id)).toEqual([]);
  });
});

describe('settling and paying the itemized balances', () => {
  test('a VAT settlement offsets what was carried forward, not a refund or an unknown', async () => {
    const made = await books([{ account: '4424', side: 'D', amount: '350.00' }]);
    await made.post(
      'tax.opening',
      made.input([
        {
          account: '4424',
          rows: [
            { kind: 'carried_forward', type: 'vat', period: '2025-12', amount: '150.00' },
            { kind: 'refund_requested', type: 'vat', period: '2025-09', amount: '120.00' },
          ],
        },
      ]),
    );
    const sale = await made.doc({
      direction: 'sale',
      number: 'V-1',
      date: '2026-01-10',
      note: undefined,
      net: '1000.00',
      tax: '210.00',
      gross: '1210.00',
    });
    await made.post('invoices.recognize', { documentId: sale.id, account: '704' });
    const settled = await made.s.propose('vat.settle', {
      period: january,
      date: '2026-01-31',
      authorityId: made.authority,
      offsetCarried: true,
      evidenceId: made.evidenceId,
    });
    expect(codes(settled)).toContain('VAT_CARRIED_UNKNOWN');
    // 210.00 collected less the 150.00 carried forward: the 120.00 asked back and the 80.00
    // nobody itemized stay on 4424.
    expect(
      settled
        .effect!.lines.filter((line) => line.account === '4424')
        .map((line) => [line.side, line.amount]),
    ).toEqual([['C', '150.00']]);
  });
});

describe('payments and decisions read the itemized balances', () => {
  test('what the opening holds on 4482 is distributed only once somebody says what it was paid for', async () => {
    const made = await books([
      { account: '4482', side: 'D', amount: '300.00' },
      { account: '4423', side: 'C', amount: '200.00' },
      { account: '4315', side: 'C', amount: '90.00' },
    ]);
    const { s, authority } = made;
    await made.fact('tax.facilities', 'none', '2026-01-01');
    const claim = async () =>
      (
        await s.invoke<{ items: (Position & { distributes?: string })[] }>(
          s.owner,
          'taxaccount.position',
          {},
        )
      ).items
        .filter((item) => item.claim)
        .map(({ type, distributes, balance }) => [type, distributes, balance]);
    expect(await claim()).toEqual([['other', undefined, '300.00']]);
    const itemized = await made.propose([
      { account: '4482', rows: [{ kind: 'undistributed', type: 'vat', amount: '300.00' }] },
      { account: '4423', rows: [{ ...vatRow('2025-12', '200.00'), dueDate: '2026-01-26' }] },
    ]);
    await s.post(await made.approved(itemized));
    expect(await claim()).toEqual([['excess', 'vat', '300.00']]);
    const distributed = async (excessOf?: string) =>
      s.propose('tax.distribute', {
        authorityId: authority,
        date: '2026-01-26',
        ...(excessOf ? { excessOf } : {}),
      });
    expect(codes(await distributed())).toEqual(['NOTHING_TO_DISTRIBUTE']);
    expect(
      (await distributed('vat')).effect!.lines.map((line) => [
        line.side,
        line.account,
        line.amount,
      ]),
    ).toEqual([
      ['D', '4423', '200.00'],
      ['C', '4482', '200.00'],
    ]);
  });

  test('VAT paid before it was itemized: the payment is taken back, the balance itemized, the payment booked again', async () => {
    const made = await books([{ account: '4423', side: 'C', amount: '900.00' }]);
    const waiting = async () =>
      (await made.s.work(made.s.owner)).filter((item) => item.kind === 'taxaccount.unitemized');
    const pay = {
      movementId: await movement(made, '500.00', '50900.00', '50400.00'),
      authorityId: made.authority,
      to: 'vat',
    };
    const first = await made.post('tax.pay', {
      ...pay,
      dueDates: [{ openItem: made.item.get('4423'), dueDate: '2026-01-26' }],
    });
    // The whole opening balance still waits, and the item says what to take back first.
    const [work] = await waiting();
    expect(work!.message).toContain('900,00 lei');
    expect(work!.message).toContain(`nota nr. ${first.entry!.number}`);
    expect(work!.next).toContainEqual(
      expect.objectContaining({
        inputHint: {
          treatment: 'ledger.reverse',
          input: { entryId: first.entry!.id, date: '2026-01-26' },
        },
      }),
    );
    const rows = [vatRow('2025-12', '500.00'), vatRow('2025-11', '400.00')];
    expect(await made.preview([{ account: '4423', rows }])).toEqual(['TAX_OPENING_SETTLED']);
    // Not even what the payment left: which obligation it settled is not known.
    expect(await made.preview([{ account: '4423', rows: rows.slice(1) }])).toEqual([
      'TAX_OPENING_SETTLED',
    ]);

    await made.post('ledger.reverse', storno(made, first.entry!.id, '2026-01-26'));
    await made.post('tax.opening', made.input([{ account: '4423', rows }]));
    await made.post('tax.pay', pay);
    expect(await waiting()).toEqual([]);
    const { items } = await made.s.invoke<{ items: Position[] }>(
      made.s.owner,
      'taxaccount.position',
      { date: '2026-01-31' },
    );
    // November's 400.00 first, then 100.00 of December's.
    expect(items.map((item) => [item.period, item.balance])).toEqual([['2025-12', '400.00']]);
    expect(row(await xml(made), 'R35_2')).toBe('400');
    expect(await made.balance()).toContainEqual(expect.objectContaining({ account: '4423' }));
  });

  test('settled whole, it is asked while the opening month is open', async () => {
    const made = await books([{ account: '4423', side: 'C', amount: '900.00' }]);
    const { s } = made;
    const waiting = async () =>
      (await s.work(s.owner)).filter((item) => item.kind === 'taxaccount.unitemized').length;
    await made.post('tax.pay', {
      movementId: await movement(made, '900.00', '50900.00', '50000.00'),
      authorityId: made.authority,
      to: 'vat',
      dueDates: [{ openItem: made.item.get('4423'), dueDate: '2026-01-26' }],
    });
    expect(await waiting()).toBe(1);
    const request = await s.close(january);
    const { findings } = request.preview as { findings: { code: string; severity: string }[] };
    expect(findings.map(({ code }) => code)).toContain('TAX_OPENING_UNITEMIZED');
    expect(findings.filter(({ severity }) => severity === 'block')).toEqual([]);
    await s.invoke(s.reviewer, 'actions.approve', {
      id: request.id,
      previewHash: request.previewHash,
    });
    await s.invoke(s.reviewer, 'actions.execute', { id: request.id });
    expect(await waiting()).toBe(0);
  });

  test('a payment settles the oldest carried obligation first', async () => {
    const made = await books([{ account: '4411', side: 'C', amount: '700.00' }]);
    const { s } = made;
    await made.fact('tax.facilities', 'none', '2026-01-01');
    const quarter = (period: string, amount: string, dueDate: string) => ({
      kind: 'principal',
      type: 'profit',
      period,
      amount,
      dueDate,
    });
    await made.post(
      'tax.opening',
      made.input([
        {
          account: '4411',
          rows: [
            quarter('2025-Q3', '500.00', '2025-10-27'),
            quarter('2025-Q2', '200.00', '2025-07-25'),
          ],
        },
      ]),
    );
    const { id: evidenceId } = await s.invoke<{ id: string }>(s.owner, 'evidence.record', {
      filename: 'extras.xml',
      mediaType: 'application/xml',
      base64: Buffer.from(
        camt({
          opening: '50700.00',
          closing: '50400.00',
          from: '2026-01-01',
          to: '2026-01-31',
          entries: camtEntry({
            amount: '300.00',
            bankRef: 'TAX-1',
            date: '2026-01-12',
            text: 'Plata contul unic',
          }),
        }),
      ).toString('base64'),
    });
    await s.invoke(s.owner, 'bank.import', { evidenceId, financialYearId: s.year.id });
    const [movement] = await s.list<{ id: string }>(s.owner, 'bank.movements');
    const paid = await s.propose('tax.pay', {
      movementId: movement!.id,
      authorityId: made.authority,
      to: 'single',
    });
    // 300.00 paid: the second quarter's 200.00, then 100.00 of the third's.
    const { distribution } = paid.effect!.explanation.details as {
      distribution: { obligation: string; amount: string }[];
    };
    expect(distribution.map((row) => [row.obligation.slice(-7), row.amount])).toEqual([
      ['2025-Q2', '200.00'],
      ['2025-Q3', '100.00'],
    ]);
  });

  test('a refund decision offsets the refund asked for before the move, by its period', async () => {
    const made = await books([
      { account: '4424', side: 'D', amount: '350.00' },
      { account: '4418', side: 'C', amount: '100.00' },
    ]);
    const { s } = made;
    await made.post(
      'tax.opening',
      made.input([
        {
          account: '4424',
          rows: [
            { kind: 'refund_requested', type: 'vat', period: '2025-09', amount: '200.00' },
            { kind: 'carried_forward', type: 'vat', period: '2025-12', amount: '150.00' },
          ],
        },
        {
          account: '4418',
          rows: [
            {
              kind: 'principal',
              type: 'micro',
              period: '2025-Q3',
              amount: '100.00',
              dueDate: '2025-10-27',
            },
          ],
        },
      ]),
    );
    const texts = [
      'DECIZIE DE RAMBURSARE A TAXEI PE VALOAREA ADAUGATA',
      'Nr. 7 din 20.01.2026, comunicata la 20.01.2026',
      `CUI: ${cui}`,
      'TVA aprobata la rambursare: 200,00',
      'Compensat impozit micro 2025-Q3: 100,00',
      'Total: 200,00',
    ];
    const { id: evidenceId } = await s.invoke<{ id: string }>(s.owner, 'evidence.record', {
      filename: 'decizie.pdf',
      mediaType: 'application/pdf',
      base64: Buffer.from(
        pdfDocument([
          { content: texts.map((text, index) => show(72, 780 - index * 20, text)).join('\n') },
        ]),
      ).toString('base64'),
    });
    const source = { kind: 'vat_refund', period: '2025-09' };
    const document = await s.invoke<{ id: string }>(s.owner, 'documents.record', {
      evidenceId,
      kind: 'tax.decision',
      body: {
        decision: 'refund',
        title: 'Decizie de rambursare a taxei pe valoarea adăugată',
        issuer: { name: 'AJFP Galați' },
        taxpayer: { name: 'Pilot SRL', taxId: cui },
        number: '7',
        issueDate: '2026-01-20',
        communicatedOn: '2026-01-20',
        lines: [
          { kind: 'refund', label: 'TVA aprobată la rambursare', amount: '200.00', source },
          {
            kind: 'offset',
            obligation: 'micro',
            period: '2025-Q3',
            label: 'Compensat impozit micro',
            amount: '100.00',
            source,
          },
        ],
        totals: { amount: '200.00' },
      },
    });
    const offset = await s.propose('tax.decision', {
      documentId: document.id,
      authorityId: made.authority,
    });
    // The approved 200.00 are all that was asked back: the carried 150.00 are not part of it.
    expect(codes(offset)).not.toContain('TAX_REFUND_PARTIAL');
    expect(
      offset.effect!.lines.map((line) => `${line.side} ${line.account} ${line.amount}`),
    ).toEqual(['D 4418 100.00', 'C 4424 100.00']);
  });

  test('a sum overpaid on a tax’s own account goes to 4482, and ANAF’s offset is booked from there', async () => {
    const made = await books([
      { account: '4315', side: 'C', amount: '150.00' },
      { account: '4418', side: 'C', amount: '100.00' },
    ]);
    const { s, authority, evidenceId: proof } = made;
    await s.post(
      await made.approved(
        await made.propose([
          {
            account: '4315',
            rows: [
              {
                kind: 'principal',
                type: 'cas',
                period: '2025-12',
                amount: '200.00',
                dueDate: '2026-01-26',
              },
              { kind: 'overpaid', type: 'cas', period: '2025-10', amount: '50.00' },
            ],
          },
          {
            account: '4418',
            rows: [
              {
                kind: 'principal',
                type: 'micro',
                period: '2025-Q3',
                amount: '100.00',
                dueDate: '2025-10-27',
              },
            ],
          },
        ]),
      ),
    );
    const { items } = await s.invoke<{ items: Position[] }>(s.owner, 'taxaccount.position', {});
    await s.book('ledger.general', {
      date: '2026-01-15',
      purpose: 'general',
      reference: 'NC-1',
      description: 'CAS plătită în plus',
      evidenceId: proof,
      lines: [
        { account: '4482', side: 'D', amount: '50.00', newItem: 'over' },
        {
          account: '4315',
          side: 'C',
          amount: '50.00',
          openItem: items.find(({ type }) => type === 'overpaid')!.openItem,
        },
      ],
      newItems: [{ ref: 'over', partyId: authority }],
    });
    const texts = [
      'DECIZIE PRIVIND COMPENSAREA',
      'Nr. 8 din 20.01.2026, comunicata la 20.01.2026',
      `CUI: ${cui}`,
      'Compensat impozit micro 2025-Q3: 50,00',
    ];
    const { id: evidenceId } = await s.invoke<{ id: string }>(s.owner, 'evidence.record', {
      filename: 'compensare.pdf',
      mediaType: 'application/pdf',
      base64: Buffer.from(
        pdfDocument([
          { content: texts.map((text, index) => show(72, 780 - index * 20, text)).join('\n') },
        ]),
      ).toString('base64'),
    });
    const document = await s.invoke<{ id: string }>(s.owner, 'documents.record', {
      evidenceId,
      kind: 'tax.decision',
      body: {
        decision: 'offset',
        title: 'Decizie privind compensarea obligațiilor fiscale',
        issuer: { name: 'AJFP Galați' },
        taxpayer: { name: 'Pilot SRL', taxId: cui },
        number: '8',
        issueDate: '2026-01-20',
        communicatedOn: '2026-01-20',
        lines: [
          {
            kind: 'offset',
            obligation: 'micro',
            period: '2025-Q3',
            label: 'Compensat impozit micro',
            amount: '50.00',
            source: { kind: 'overpayment', period: null },
          },
        ],
        totals: { amount: '50.00' },
      },
    });
    const offset = await s.propose('tax.decision', {
      documentId: document.id,
      authorityId: authority,
    });
    // One kind of money on 4482: nothing to ask.
    expect(codes(offset).filter((code) => code.startsWith('TAX_'))).toEqual([]);
    expect(
      offset.effect!.lines.map((line) => `${line.side} ${line.account} ${line.amount}`),
    ).toEqual(['D 4418 50.00', 'C 4482 50.00']);
  });
});

describe('the returns and the calendar read the itemized balances', () => {
  test('the first D300 takes the unpaid VAT carried in to rd. 38', async () => {
    const made = await books([{ account: '4423', side: 'C', amount: '900.00' }]);
    // Not itemized: no row may take it, unless the person states the previous return's balances.
    expect(await refusedFor(d300(made))).toEqual(['OPENING_VAT_UNITEMIZED']);
    expect(row(await xml(made, { previous: { unpaid: 900 } }), 'R35_2')).toBe('900');
    await made.s.book(
      'tax.opening',
      made.input([{ account: '4423', rows: [vatRow('2025-12', '900.00')] }]),
    );
    const text = await xml(made);
    expect(row(text, 'R35_2')).toBe('900');
    expect(row(text, 'R38_2')).toBe('0');
    expect(await refusedFor(d300(made, { previous: { unpaid: 800 } }))).toEqual([
      'PREVIOUS_ITEMIZED',
    ]);
    // February waits for January: the balances pass through the first return.
    expect(await refusedFor(d300(made, {}, '2026-02'))).toContain('PREVIOUS_MISSING');
  });

  test('rd. 41 takes only what was carried forward, not a refund asked for', async () => {
    const made = await books([{ account: '4424', side: 'D', amount: '350.00' }]);
    await made.s.book(
      'tax.opening',
      made.input([
        {
          account: '4424',
          rows: [
            vatRow('2025-12', '150.00', 'carried_forward'),
            vatRow('2025-09', '200.00', 'refund_requested'),
          ],
        },
      ]),
    );
    const text = await xml(made);
    expect(row(text, 'R35_2')).toBe('0');
    expect(row(text, 'R38_2')).toBe('150');
  });

  test('owed and carried forward together, the previous return says which balance it closed with', async () => {
    const made = await books([
      { account: '4423', side: 'C', amount: '900.00' },
      { account: '4424', side: 'D', amount: '150.00' },
    ]);
    await made.s.book(
      'tax.opening',
      made.input([
        { account: '4423', rows: [vatRow('2025-11', '900.00')] },
        { account: '4424', rows: [vatRow('2025-12', '150.00', 'carried_forward')] },
      ]),
    );
    expect(await refusedFor(d300(made))).toEqual(['PREVIOUS_BOTH']);
    expect(await refusedFor(d300(made, { previous: { unpaid: 915 } }))).toEqual(['PREVIOUS_BOTH']);
    // Nor both, nor neither: the return closed with one balance.
    for (const previous of [
      { unpaid: 0, negative: 0 },
      { unpaid: 750, negative: 150 },
    ])
      expect(await refusedFor(d300(made, { previous }))).toEqual(['PREVIOUS_BOTH']);
    // 900 owed less December's 150: the previous return closed with 750 to pay.
    expect(row(await xml(made, { previous: { unpaid: 750 } }), 'R35_2')).toBe('750');
  });

  test('VAT itemized in part: the person states the whole balance, within what the books hold', async () => {
    const owed = await books([{ account: '4423', side: 'C', amount: '900.00' }]);
    await owed.post(
      'tax.opening',
      owed.input([{ account: '4423', rows: [vatRow('2025-12', '600.00')] }]),
    );
    expect(await refusedFor(d300(owed))).toEqual(['OPENING_VAT_UNITEMIZED']);
    for (const unpaid of [585, 915])
      expect(await refusedFor(d300(owed, { previous: { unpaid } }))).toEqual(['PREVIOUS_RANGE']);
    expect(row(await xml(owed, { previous: { unpaid: 900 } }), 'R35_2')).toBe('900');

    const claimed = await books([{ account: '4424', side: 'D', amount: '900.00' }]);
    await claimed.post(
      'tax.opening',
      claimed.input([{ account: '4424', rows: [vatRow('2025-12', '600.00', 'carried_forward')] }]),
    );
    expect(await refusedFor(d300(claimed))).toEqual(['OPENING_VAT_UNITEMIZED']);
    expect(await refusedFor(d300(claimed, { previous: { negative: 500 } }))).toEqual([
      'PREVIOUS_RANGE',
    ]);
    expect(row(await xml(claimed, { previous: { negative: 600 } }), 'R38_2')).toBe('600');
  });

  test('a first return after the opening period is refused though nothing was itemized', async () => {
    const made = await books([{ account: '4423', side: 'C', amount: '900.00' }]);
    expect(await refusedFor(d300(made, {}, '2026-02'))).toEqual(['PREVIOUS_MISSING']);
  });

  test('what was stated of an unitemized balance stays in the next return while unpaid', async () => {
    const made = await books([{ account: '4423', side: 'C', amount: '900.00' }]);
    await sale(made);
    const first = await d300(made, { previous: { unpaid: 900 } });
    await authorize(made, first.id);
    // 900 stated and January's 210.
    const second = await d300(made, {}, '2026-02');
    const file = await made.s.invoke<{ base64: string }>(made.s.owner, 'evidence.get', {
      id: second.evidenceId,
    });
    expect(row(Buffer.from(file.base64, 'base64').toString(), 'R35_2')).toBe('1110');
  });

  test('stated in part, the first return asks what the rest is, before any payment', async () => {
    const made = await books([{ account: '4423', side: 'C', amount: '900.00' }]);
    expect(await refusedFor(d300(made, { previous: { unpaid: 600 } }))).toEqual([
      'OPENING_VAT_UNITEMIZED',
    ]);
    // Stated whole, what is paid of it needs no question afterwards.
    await authorize(made, (await d300(made, { previous: { unpaid: 900 } })).id);
    const paid = await made.s.propose('tax.pay', {
      movementId: await movement(made, '300.00', '50900.00', '50600.00'),
      authorityId: made.authority,
      to: 'vat',
      dueDates: [{ openItem: made.item.get('4423'), dueDate: '2026-01-26' }],
    });
    expect(codes(paid)).toContain('TAX_OPENING_FIRST');
    await made.s.post(await made.approved(paid));
    const { evidenceId } = await d300(made, {}, '2026-02');
    const file = await made.s.invoke<{ base64: string }>(made.s.owner, 'evidence.get', {
      id: evidenceId,
    });
    expect(row(Buffer.from(file.base64, 'base64').toString(), 'R35_2')).toBe('600');
  });

  test('a wrong period is corrected by an entry that keeps an obligation and a period', async () => {
    const made = await books([{ account: '4423', side: 'C', amount: '900.00' }]);
    const posted = await made.post(
      'tax.opening',
      made.input([{ account: '4423', rows: [vatRow('2025-12', '900.00')] }]),
    );
    const { id: openItem } = posted.effect!.openItems[0]!;
    // An ordinary entry onto another item loses the period: the return refuses, naming it.
    const plain = await made.post('ledger.general', {
      date: '2026-01-31',
      purpose: 'general',
      reference: 'NC-1',
      description: 'Corectarea perioadei',
      evidenceId: made.evidenceId,
      lines: [
        { account: '4423', side: 'D', amount: '900.00', openItem },
        { account: '4423', side: 'C', amount: '900.00', newItem: 'vat' },
      ],
      newItems: [{ ref: 'vat', partyId: made.authority, dueDate: '2025-12-19' }],
    });
    expect(await refusedFor(d300(made))).toEqual(['OPENING_VAT_CLOSED']);
    // Only the person can say that the debt itself is gone.
    expect(row(await xml(made, { extinguishedOpening: [plain.entry!.id] }), 'R35_2')).toBe('0');
    await made.post('ledger.reverse', storno(made, plain.entry!.id, '2026-01-31'));

    const before = await made.balance();
    const correction = (rows: Record<string, unknown>[], extra = {}) => ({
      date: '2026-01-31',
      evidenceId: made.evidenceId,
      reason: 'Suma este din decontul lunii noiembrie',
      items: [{ openItem, rows }],
      ...extra,
    });
    const refused = (input: unknown) => made.previewed('tax.correctOpening', input);
    expect(await refused(correction([vatRow('2026-01', '900.00')]))).toEqual([
      'TAX_OPENING_PERIOD',
    ]);
    expect(await refused(correction([vatRow('2025-11', '901.00')]))).toEqual([
      'TAX_OPENING_EXCEEDS',
    ]);
    expect(
      await refused(correction([vatRow('2025-11', '900.00')], { date: '2025-12-31' })),
    ).toEqual(['DATE']);
    expect(
      await refused(
        correction([], {
          items: [{ openItem: made.item.get('4423'), rows: [vatRow('2025-11', '900.00')] }],
        }),
      ),
    ).toEqual(['TAX_OPENING_ITEM']);
    await made.post('tax.correctOpening', correction([vatRow('2025-11', '900.00')]));
    expect(await made.balance()).toEqual(before);
    const { items } = await made.s.invoke<{ items: Position[] }>(
      made.s.owner,
      'taxaccount.position',
      { date: '2026-01-31' },
    );
    expect(items.map((item) => [item.type, item.period, item.due, item.opening])).toEqual([
      ['vat', '2025-11', '2025-12-19', 'itemized'],
    ]);
    expect(row(await xml(made), 'R35_2')).toBe('900');
  });

  test('a claim corrected from a refund to a balance carried forward reaches rd. 41', async () => {
    const made = await books([{ account: '4424', side: 'D', amount: '150.00' }]);
    const posted = await made.post(
      'tax.opening',
      made.input([{ account: '4424', rows: [vatRow('2025-12', '150.00', 'refund_requested')] }]),
    );
    expect(row(await xml(made), 'R38_2')).toBe('0');
    await made.post('tax.correctOpening', {
      date: '2026-01-31',
      evidenceId: made.evidenceId,
      reason: 'Rambursarea nu a fost cerută în decont',
      items: [
        {
          openItem: posted.effect!.openItems[0]!.id,
          rows: [vatRow('2025-12', '150.00', 'carried_forward')],
        },
      ],
    });
    expect(row(await xml(made), 'R38_2')).toBe('150');
  });

  const correctionOf = (
    made: Awaited<ReturnType<typeof books>>,
    openItem: string,
    rows: Record<string, unknown>[],
  ) => ({
    date: '2026-02-10',
    evidenceId: made.evidenceId,
    reason: 'Se corectează preluarea',
    items: [{ openItem, rows }],
  });
  /** An invoice of a day with 21% VAT, recognized. */
  const invoice = async (
    made: Awaited<ReturnType<typeof books>>,
    direction: 'sale' | 'purchase',
    number: string,
    day: string,
    lei: number,
  ) => {
    const document = await made.doc({
      direction,
      number,
      date: day,
      note: undefined,
      net: `${lei}.00`,
      tax: `${(lei * 21) / 100}.00`,
      gross: `${(lei * 121) / 100}.00`,
    });
    await made.post('invoices.recognize', {
      documentId: document.id,
      account: direction === 'sale' ? '704' : '628',
    });
  };
  const settle = (made: Awaited<ReturnType<typeof books>>, period: string, day: string) =>
    made.post('vat.settle', {
      period,
      date: day,
      authorityId: made.authority,
      offsetCarried: true,
      evidenceId: made.evidenceId,
    });
  const reopen = async ({ s }: VatBooks, artifactId: string) => {
    const view = await s.invoke<ActionView>(s.owner, 'declarations.reopen.request', {
      artifactId,
      reason: 'Se corectează soldul de TVA preluat',
    });
    await s.invoke(s.reviewer, 'actions.approve', { id: view.id, previewHash: view.previewHash });
    await s.invoke(s.reviewer, 'actions.execute', { id: view.id });
  };
  const replace = (made: VatBooks, supersedesId: string, period = january) =>
    made.s.invoke<{ id: string; evidenceId: string }>(made.s.owner, 'declarations.prepare', {
      kind: 'D300',
      period,
      supersedesId,
      options: {
        declarant: { lastName: 'Popescu', firstName: 'Ana', role: 'Administrator' },
        caen: '6201',
        bank: 'Banca Exemplu',
        account: iban,
        refundRequested: false,
      },
    });
  const read = async (made: VatBooks, { evidenceId }: { evidenceId: string }) =>
    Buffer.from(
      (
        await made.s.invoke<{ base64: string }>(made.s.owner, 'evidence.get', {
          id: evidenceId,
        })
      ).base64,
      'base64',
    ).toString();

  /** ANAF's steps after the authorization, written as the exports and receipts would. */
  const file = async ({ s }: VatBooks, artifactId: string, steps: string[]) => {
    for (const state of steps)
      await s.db.write((tx) =>
        tx.run(sql`insert into acc_artifact_events
          (company_id, artifact_id, seq, state, actor, detail, evidence_id, created_by)
          select company_id, artifact_id, max(seq) + 1, ${state}, 'INTERNT-1', null,
            (select evidence_id from acc_artifacts a where a.id = artifact_id), created_by
          from acc_artifact_events where artifact_id = ${artifactId}`),
      );
  };
  /** A person records January's return as filed through ANAF's portal, with its receipt. */
  const filedOutside = async ({ s }: VatBooks, period: string) => {
    const asked = await s.invoke<{ id: string }>(s.owner, 'questions.ask', {
      kind: 'obligation.filed',
      subject: { kind: 'obligation', id: `D300/${period}` },
      params: { kind: 'D300', period },
    });
    await s.invoke(s.reviewer, 'questions.answer', {
      questionId: asked.id,
      value: {
        registrationNumber: 'INTERNT-400000001-2026',
        submittedOn: '2026-02-24',
        evidenceId: (await s.evidence('recipisa-d300.pdf')).id,
        payable: 0,
        negative: 0,
        refundRequested: false,
        booksComplete: true,
      },
    });
  };
  const submitted = ['exported_for_signing', 'signed_imported', 'submitted'];
  const correctionIssues = async (made: VatBooks, input: unknown) =>
    (
      await made.s.invoke<{
        issues: { code: string; severity: string; message: string; details?: unknown }[];
      }>(made.s.owner, 'proposals.preview', { treatment: 'tax.correctOpening', input })
    ).issues;

  test.each([
    ['submitted', submitted, 'înregistrați întâi răspunsul'],
    ['accepted', [...submitted, 'accepted'], 'cereți ANAF îndreptarea erorii materiale'],
    [
      'filed outside xFactura',
      [],
      'primită mai târziu se deduce în perioada în care a fost primită',
    ],
  ] as const)(
    'a %s D300 is neither contradicted nor followed by another, and February starts from it',
    async (state, steps, way) => {
      const made = await books([{ account: '4424', side: 'D', amount: '150.00' }]);
      const { s } = made;
      const opened = await made.post(
        'tax.opening',
        made.input([{ account: '4424', rows: [vatRow('2025-12', '150.00', 'refund_requested')] }]),
      );
      const first = await d300(made);
      await authorize(made, first.id);
      await file(made, first.id, [...steps]);
      if (state === 'filed outside xFactura') await filedOutside(made, january);
      const input = correctionOf(made, opened.effect!.openItems[0]!.id, [
        vatRow('2025-12', '150.00', 'carried_forward'),
      ]);
      const filed = async () => {
        const issues = await correctionIssues(made, input);
        expect(issues.map(({ code, details }) => [code, details])).toEqual([
          ['OPENING_VAT_FILED', { periods: [january] }],
        ]);
        expect(issues[0]!.message).toContain(way);
      };
      await filed();
      // The period stays locked, so that nothing is posted that no return would carry.
      const reopening = await s.invoke<ActionView>(s.owner, 'declarations.reopen.request', {
        artifactId: first.id,
        reason: 'Se corectează soldul de TVA preluat',
      });
      const [finding, ...others] = (
        reopening.preview as { findings: { code: string; message: string }[] }
      ).findings;
      expect([finding?.code, others]).toEqual(['VAT_RETURN_FILED', []]);
      expect(finding!.message).toContain(way);
      expect(await s.refused(reopen(made, first.id))).not.toBeNull();
      // Named as replaced or prepared beside it, January's second return goes nowhere.
      const refused = (await s.refused(replace(made, first.id)))!;
      expect(refused.code).toBe('VAT_RETURN_FILED');
      expect(refused.message).toContain(way);
      const beside = await d300(made);
      const view = await s.invoke<ActionView>(s.owner, 'declarations.authorize.request', {
        artifactId: beside.id,
      });
      expect(
        (view.preview as { findings: { code: string }[] }).findings.map(({ code }) => code),
      ).toEqual(['VAT_RETURN_FILED']);

      // February: rd. 41 is what January filed, the books settle the same, and the 150 stay on
      // their own item as January declared them.
      await invoice(made, 'sale', 'V-1', '2026-02-10', 1000);
      const settled = await settle(made, '2026-02', '2026-02-28');
      expect(settled.effect!.lines.find(({ account }) => account === '4423')?.amount).toBe(
        '210.00',
      );
      const second = await d300(made, {}, '2026-02');
      const text = await read(made, second);
      expect([row(text, 'R38_2'), row(text, 'R41_2')]).toEqual(['0', '210']);
      await authorize(made, second.id);
      const { items } = await s.invoke<{ items: Position[] }>(s.owner, 'taxaccount.position', {
        date: '2026-02-28',
      });
      expect(
        items
          .filter(({ account }) => account === '4424')
          .map(({ claim, period, opening, balance }) => [claim, period, opening, balance]),
      ).toEqual([[true, '2025-12', 'itemized', '150.00']]);
    },
  );

  test('a filed D300 stops neither an entry without VAT nor the other returns of its period', async () => {
    const made = await books([{ account: '4424', side: 'D', amount: '150.00' }]);
    await made.post(
      'tax.opening',
      made.input([{ account: '4424', rows: [vatRow('2025-12', '150.00', 'carried_forward')] }]),
    );
    await invoice(made, 'purchase', 'C-1', '2026-01-10', 1000);
    const first = await d300(made);
    await authorize(made, first.id);
    await file(made, first.id, [...submitted, 'accepted']);
    // The settlement and a bank fee are dated in January; neither adds a VAT entry to it.
    await settle(made, january, '2026-01-31');
    await made.post('ledger.general', {
      date: '2026-01-31',
      purpose: 'general',
      reference: 'NC-1',
      description: 'Comision bancar',
      evidenceId: made.evidenceId,
      lines: [
        { account: '627', side: 'D', amount: '10.00' },
        { account: '5121', side: 'C', amount: '10.00' },
      ],
    });
    // January's D394 is prepared, authorized, filed and rectified as before.
    const d394 = (supersedesId?: string) =>
      made.s.invoke<{ id: string; state: string }>(made.s.owner, 'declarations.prepare', {
        kind: 'D394',
        period: january,
        ...(supersedesId ? { supersedesId } : {}),
        options: {
          caen: '6201',
          phone: '0236000000',
          consultation: false,
          affiliates: false,
          representative: { name: 'Popescu Ana', role: 'Administrator', address: 'Galați' },
          preparer: {
            kind: 'company',
            cui: '18547290',
            name: 'Pilot SRL',
            capacity: 'Administrator',
          },
        },
      });
    const informative = await d394();
    await authorize(made, informative.id);
    await file(made, informative.id, [...submitted, 'accepted']);
    expect((await d394(informative.id)).state).toBe('validated_official');
  });

  test('a rejected return is replaced, and the approver confirms it was not filed elsewhere', async () => {
    const made = await books([{ account: '4424', side: 'D', amount: '150.00' }]);
    const opened = await made.post(
      'tax.opening',
      made.input([{ account: '4424', rows: [vatRow('2025-12', '150.00', 'refund_requested')] }]),
    );
    const first = await d300(made);
    await authorize(made, first.id);
    await file(made, first.id, [...submitted, 'rejected']);
    const input = correctionOf(made, opened.effect!.openItems[0]!.id, [
      vatRow('2025-12', '150.00', 'carried_forward'),
    ]);
    expect(await made.previewed('tax.correctOpening', input)).toEqual(['OPENING_VAT_DECLARED']);
    await reopen(made, first.id);
    expect(
      (await correctionIssues(made, input)).map(({ code, severity }) => [code, severity]),
    ).toEqual([['OPENING_VAT_UNFILED', 'ack']]);
    await made.post('tax.correctOpening', input);
    const second = await replace(made, first.id);
    expect(row(await read(made, second), 'R38_2')).toBe('150');
    await authorize(made, second.id);
    expect(await refusedFor(d300(made, {}, '2026-02'))).toEqual([]);
  });

  test('corrected and then filed after all: the correction is reversed, never the return replaced', async () => {
    const made = await books([{ account: '4424', side: 'D', amount: '150.00' }]);
    const opened = await made.post(
      'tax.opening',
      made.input([{ account: '4424', rows: [vatRow('2025-12', '150.00', 'carried_forward')] }]),
    );
    const first = await d300(made);
    await authorize(made, first.id);
    await reopen(made, first.id);
    const corrected = await made.post(
      'tax.correctOpening',
      correctionOf(made, opened.effect!.openItems[0]!.id, [
        vatRow('2025-12', '150.00', 'refund_requested'),
      ]),
    );
    await file(made, first.id, [...submitted, 'accepted']);
    const refused = (await made.s.refused(d300(made, {}, '2026-02')))!;
    expect(refused.code).toBe('PREVIOUS_OUTDATED');
    expect(refused.message).toContain('stornați înregistrarea care le-a schimbat');
    expect(refused.message).not.toContain('îl înlocuiește');
    await made.post('ledger.reverse', storno(made, corrected.entry!.id, '2026-02-10'));
    const second = await d300(made, {}, '2026-02');
    expect(row(await read(made, second), 'R38_2')).toBe('150');
  });

  test('a refund is not authorized while a later settlement offsets what it claims', async () => {
    const made = await books([{ account: '4424', side: 'D', amount: '150.00' }]);
    const { s } = made;
    await made.post(
      'tax.opening',
      made.input([{ account: '4424', rows: [vatRow('2025-12', '150.00', 'carried_forward')] }]),
    );
    await invoice(made, 'purchase', 'C-1', '2026-01-10', 30000);
    await settle(made, january, '2026-01-31');
    await invoice(made, 'sale', 'V-1', '2026-02-10', 1000);
    const offset = await settle(made, '2026-02', '2026-02-28');
    const findings = async (artifactId: string) =>
      (
        (await s.invoke<ActionView>(s.owner, 'declarations.authorize.request', { artifactId }))
          .preview as { findings: { code: string; message: string }[] }
      ).findings;
    // Carried forward, the same sums are February's to use.
    expect(await findings((await d300(made)).id)).toEqual([]);
    const first = await d300(made, { refundRequested: true });
    expect(row(await read(made, first), 'R42_2')).toBe('6450');
    const [finding, ...others] = await findings(first.id);
    expect([finding?.code, others]).toEqual(['VAT_REFUND_OFFSET', []]);
    for (const part of [`nota nr. ${offset.entry!.number} `, '2026-02-28', '210.00 lei'])
      expect(finding!.message).toContain(part);

    await made.post('ledger.reverse', storno(made, offset.entry!.id, '2026-02-28'));
    await authorize(made, first.id);
    const again = await made.post('vat.settle', {
      period: '2026-02',
      date: '2026-02-28',
      authorityId: made.authority,
      offsetCarried: true,
      evidenceId: made.evidenceId,
      round: 2,
    });
    expect(
      again.effect!.lines.map((line) => `${line.side} ${line.account} ${line.amount}`),
    ).toEqual(['D 4427 210.00', 'C 4423 210.00']);
    // The books hold the 6,450 claimed and February's 210 owed, and the returns say the same.
    const { items } = await s.invoke<{ items: Position[] }>(s.owner, 'taxaccount.position', {
      date: '2026-02-28',
    });
    const claims = items.filter(({ account }) => account === '4424');
    expect(claims.reduce((sum, { balance }) => sum + Number(balance), 0)).toBe(6450);
    const second = await d300(made, {}, '2026-02');
    const february = await read(made, second);
    expect([row(february, 'R38_2'), row(february, 'R41_2')]).toEqual(['0', '210']);
    await authorize(made, second.id);
    expect(row(await read(made, await d300(made, {}, '2026-03')), 'R35_2')).toBe('210');
  });

  test('a filed December differing by its rounded rows is stated as filed, and no further', async () => {
    // December 2025's rd. 45 adds at most 29 rounded rows: 14 lei and a half.
    for (const [account, side, key, element, kind] of [
      ['4423', 'C', 'unpaid', 'R35_2', 'principal'],
      ['4424', 'D', 'negative', 'R38_2', 'carried_forward'],
    ] as const) {
      const rows = (amount: string) => [{ account, rows: [vatRow('2025-12', amount, kind)] }];
      const made = await books([{ account, side, amount: '900.40' }]);
      for (const lei of [885, 915])
        expect(await refusedFor(d300(made, { previous: { [key]: lei } }))).toEqual(
          // Below, what is left of a debt would be in no return: it is itemized first.
          lei === 915 ? ['PREVIOUS_RANGE'] : key === 'unpaid' ? ['OPENING_VAT_UNITEMIZED'] : [],
        );
      for (const lei of [898, 902])
        expect(row(await xml(made, { previous: { [key]: lei } }), element)).toBe(String(lei));
      // Itemized whole after a return that took 898, and beside a filed 902.
      const first = await d300(made, { previous: { [key]: 898 } });
      await authorize(made, first.id);
      expect(await made.preview(rows('900.40'))).toEqual([]);

      const itemized = await books([{ account, side, amount: '900.40' }]);
      await itemized.post('tax.opening', itemized.input(rows('900.40')));
      expect(row(await xml(itemized), element)).toBe('900');
      for (const lei of [885, 915])
        expect(await refusedFor(d300(itemized, { previous: { [key]: lei } }))).toEqual([
          'PREVIOUS_ITEMIZED',
        ]);
      const other = key === 'unpaid' ? 'negative' : 'unpaid';
      expect(await refusedFor(d300(itemized, { previous: { [other]: 0 } }))).toEqual([
        'PREVIOUS_UNSTATED',
      ]);
      const filed = await d300(itemized, { previous: { [key]: 902 } });
      expect(row(await read(itemized, filed), element)).toBe('902');
      await authorize(itemized, filed.id);
      // Nothing was paid or used of it: February carries the filed figure, not the books' 900.
      const next = await d300(itemized, {}, '2026-02');
      expect(row(await read(itemized, next), element)).toBe('902');
    }
  });

  test('on a small balance the rounding admitted is the balance itself, and what is admitted is said', async () => {
    const made = await books([{ account: '4424', side: 'D', amount: '5.00' }]);
    await made.post(
      'tax.opening',
      made.input([{ account: '4424', rows: [vatRow('2025-12', '5.00', 'carried_forward')] }]),
    );
    expect(await refusedFor(d300(made, { previous: { negative: 11 } }))).toEqual([
      'PREVIOUS_ITEMIZED',
    ]);
    const first = await d300(made, { previous: { negative: 7 } });
    expect(row(await read(made, first), 'R38_2')).toBe('7');
    const view = await made.s.invoke<ActionView>(made.s.owner, 'declarations.authorize.request', {
      artifactId: first.id,
    });
    const { findings, notices } = view.preview as Record<
      string,
      { code: string; message: string }[]
    >;
    expect(findings!).toEqual([]);
    expect(notices!.map(({ code }) => code)).toEqual(['PREVIOUS_ROUNDING']);
    expect(notices![0]!.message).toContain('(7 lei) este cu 2 lei mai mare');
    // The books' own figure needs no word.
    const exact = await d300(made);
    const plain = await made.s.invoke<ActionView>(made.s.owner, 'declarations.authorize.request', {
      artifactId: exact.id,
    });
    expect(plain.preview).not.toHaveProperty('notices');
  });

  test('a payment of the filed figure names the lei beyond the books', async () => {
    const made = await books([{ account: '4423', side: 'C', amount: '900.00' }]);
    await made.post(
      'tax.opening',
      made.input([{ account: '4423', rows: [vatRow('2025-12', '900.00')] }]),
    );
    await sale(made);
    const pay = async (amount: string, closing: string) =>
      made.s.propose('tax.pay', {
        movementId: await movement(made, amount, '50900.00', closing),
        authorityId: made.authority,
        to: 'vat',
      });
    const paid = await pay('902.00', '49998.00');
    const said = paid.issues.find((issue) => issue.code === 'TAX_ROUNDING_PAID')!;
    expect(said.severity).toBe('ack');
    expect(said.message).toContain('depășește cu 2,00 lei');
    expect(said.message).toContain('2026-01');
  });

  test('December filed outside gives January its balances, checked against the opening', async () => {
    const file = async (made: Awaited<ReturnType<typeof books>>, figures: object) => {
      const { s } = made;
      const asked = await s.invoke<{ id: string }>(s.owner, 'questions.ask', {
        kind: 'obligation.filed',
        subject: { kind: 'obligation', id: 'D300/2025-12' },
        params: { kind: 'D300', period: '2025-12' },
      });
      await s.invoke(s.reviewer, 'questions.answer', {
        questionId: asked.id,
        value: {
          registrationNumber: 'INTERNT-400000002-2026',
          submittedOn: '2026-01-24',
          evidenceId: (await s.evidence('recipisa-d300.pdf')).id,
          refundRequested: false,
          booksComplete: true,
          ...figures,
        },
      });
    };
    const made = await books([{ account: '4423', side: 'C', amount: '900.00' }]);
    await file(made, { payable: 950, negative: 0 });
    expect(await refusedFor(d300(made))).toEqual(['PREVIOUS_RANGE']);
    // Nobody itemized the opening, and nothing is typed again at the return.
    await file(made, { payable: 902, negative: 0 });
    expect(row(await read(made, await d300(made)), 'R35_2')).toBe('902');
    expect(await refusedFor(d300(made, { previous: { unpaid: 900 } }))).toEqual(['PREVIOUS_KNOWN']);
    const claimed = await books([{ account: '4424', side: 'D', amount: '6300.00' }]);
    await file(claimed, { payable: 0, negative: 6300, refundRequested: true });
    expect(row(await read(claimed, await d300(claimed)), 'R38_2')).toBe('0');
    await file(claimed, { payable: 0, negative: 6300 });
    expect(row(await read(claimed, await d300(claimed)), 'R38_2')).toBe('6300');
  });

  test('rounding never covers a balance itemized otherwise after its return', async () => {
    const made = await books([{ account: '4424', side: 'D', amount: '900.00' }]);
    const opened = await made.post(
      'tax.opening',
      made.input([{ account: '4424', rows: [vatRow('2025-12', '900.00', 'carried_forward')] }]),
    );
    await authorize(made, (await d300(made)).id);
    // Ten lei of what rd. 41 took become a refund asked for: a change, though a small one.
    expect(
      await made.previewed(
        'tax.correctOpening',
        correctionOf(made, opened.effect!.openItems[0]!.id, [
          vatRow('2025-12', '890.00', 'carried_forward'),
          vatRow('2025-09', '10.00', 'refund_requested'),
        ]),
      ),
    ).toEqual(['OPENING_VAT_DECLARED']);
  });

  test.each([
    // January's rd. 41 before and after; February's 210 less what is carried forward.
    ['refund_requested', 'carried_forward', '0', '150', '60'],
    ['carried_forward', 'refund_requested', '150', '0', '210'],
  ])(
    'a claim read by an authorized return: from %s to %s only once its period is reopened',
    async (from, to, before, after, due) => {
      const made = await books([{ account: '4424', side: 'D', amount: '150.00' }]);
      const { s } = made;
      const opened = await made.post(
        'tax.opening',
        made.input([{ account: '4424', rows: [vatRow('2025-12', '150.00', from)] }]),
      );
      const { id: openItem } = opened.effect!.openItems[0]!;
      const first = await d300(made);
      expect(row(await read(made, first), 'R38_2')).toBe(before);
      await authorize(made, first.id);
      await invoice(made, 'sale', 'V-1', '2026-02-10', 1000);
      const february = await d300(made, {}, '2026-02');

      const input = correctionOf(made, openItem, [vatRow('2025-12', '150.00', to)]);
      expect(await made.previewed('tax.correctOpening', input)).toEqual(['OPENING_VAT_DECLARED']);
      // Another period on the same row of the return changes nothing it declared.
      expect(
        await made.previewed(
          'tax.correctOpening',
          correctionOf(made, openItem, [vatRow('2025-11', '150.00', from)]),
        ),
      ).toEqual([]);

      await reopen(made, first.id);
      await made.post('tax.correctOpening', input);
      // Until January is replaced, February neither starts from it nor keeps what it read.
      expect(await refusedFor(d300(made, {}, '2026-02'))).toEqual(['PREVIOUS_MISSING']);
      expect(JSON.stringify((await s.refused(d300(made, {}, '2026-02')))?.details)).toContain(
        'decontul perioadei precedente sau autorizați din nou decontul redeschis: soldurile',
      );
      const stale = await s.invoke<ActionView>(s.owner, 'declarations.authorize.request', {
        artifactId: february.id,
      });
      expect(
        (stale.preview as { findings: { code: string }[] }).findings.map(({ code }) => code),
      ).toEqual(['STALE']);
      const second = await replace(made, first.id);
      expect(row(await read(made, second), 'R38_2')).toBe(after);
      // Superseded and its replacement not yet authorized: no return to start from.
      expect(await refusedFor(d300(made, {}, '2026-02'))).toEqual(['PREVIOUS_MISSING']);
      await authorize(made, second.id);

      const settled = await settle(made, '2026-02', '2026-02-28');
      const payable = settled.effect!.lines.find((line) => line.account === '4423');
      expect(payable?.amount).toBe(`${due}.00`);
      const text = await read(made, await d300(made, {}, '2026-02'));
      expect([row(text, 'R38_2'), row(text, 'R41_2')]).toEqual([after, due]);
    },
  );

  test('a return is replaced only once its period is reopened', async () => {
    const made = await books([{ account: '4423', side: 'C', amount: '900.00' }]);
    const first = await d300(made, { previous: { unpaid: 900 } });
    await authorize(made, first.id);
    const second = await d300(made, { previous: { unpaid: 900 } });
    const refused = await made.s.refused(authorize(made, second.id));
    expect(refused?.code).toBe('TAX_PERIOD_LOCKED');
  });

  test('every return that read the opening is reopened, and they are replaced in order', async () => {
    const made = await books([{ account: '4424', side: 'D', amount: '150.00' }]);
    const opened = await made.post(
      'tax.opening',
      made.input([{ account: '4424', rows: [vatRow('2025-12', '150.00', 'carried_forward')] }]),
    );
    const first = await d300(made);
    await authorize(made, first.id);
    const second = await d300(made, {}, '2026-02');
    await authorize(made, second.id);
    const input = correctionOf(made, opened.effect!.openItems[0]!.id, [
      vatRow('2025-12', '150.00', 'refund_requested'),
    ]);
    await reopen(made, first.id);
    const held = await made.s.invoke<{ issues: { code: string; details?: unknown }[] }>(
      made.s.owner,
      'proposals.preview',
      { treatment: 'tax.correctOpening', input },
    );
    expect(held.issues.map(({ code, details }) => [code, details])).toEqual([
      ['OPENING_VAT_DECLARED', { periods: ['2026-02'] }],
    ]);
    await reopen(made, second.id);
    const corrected = await made.post('tax.correctOpening', input);
    await authorize(made, (await replace(made, first.id)).id);
    // February still says what the old January did: reopened, it is not in force.
    const march = await d300(made, {}, '2026-03');
    expect((await made.s.refused(authorize(made, march.id)))?.code).toBe('BLOCKING_ISSUES');
    const replaced = await replace(made, second.id, '2026-02');
    await authorize(made, replaced.id);
    expect(row(await read(made, replaced), 'R38_2')).toBe('0');
    // Taking the correction back would bring the 150 into the books alone.
    expect(
      await made.previewed('ledger.reverse', storno(made, corrected.entry!.id, '2026-02-10')),
    ).toEqual(['OPENING_VAT_DECLARED']);
    expect(await refusedFor(d300(made, {}, '2026-03'))).toEqual([]);
  });

  test('itemized after the return, only as the person had stated it', async () => {
    const made = await books([{ account: '4424', side: 'D', amount: '900.00' }]);
    await authorize(made, (await d300(made, { previous: { negative: 600 } })).id);
    const rows = (carried: string, refund: string) => [
      {
        account: '4424',
        rows: [
          vatRow('2025-12', carried, 'carried_forward'),
          vatRow('2025-09', refund, 'refund_requested'),
        ],
      },
    ];
    for (const [carried, refund] of [
      ['500.00', '400.00'],
      ['700.00', '200.00'],
    ] as const)
      expect(await made.preview(rows(carried, refund))).toEqual(['OPENING_VAT_DECLARED']);
    const opened = await made.post('tax.opening', made.input(rows('600.00', '300.00')));
    // Taking it back leaves the balance to the person's figure again; another split does not.
    await made.post('ledger.reverse', storno(made, opened.entry!.id, '2026-01-01'));
    expect(await made.preview(rows('500.00', '400.00'), { round: 2 })).toEqual([
      'OPENING_VAT_DECLARED',
    ]);
    await made.post('tax.opening', made.input(rows('600.00', '300.00'), 2));
    expect(await refusedFor(d300(made, {}, '2026-02'))).toEqual([]);
  });

  test.each([true, false])(
    "February settled before January's return is prepared: rd. 38 is the same, itemized %p",
    async (itemized) => {
      const made = await books([{ account: '4423', side: 'C', amount: '900.00' }]);
      if (itemized)
        await made.post(
          'tax.opening',
          made.input([{ account: '4423', rows: [vatRow('2025-12', '900.00')] }]),
        );
      await sale(made);
      await invoice(made, 'sale', 'V-2', '2026-02-10', 2000);
      await settle(made, '2026-02', '2026-02-28');
      const first = await d300(made, itemized ? {} : { previous: { unpaid: 900 } });
      expect(row(await read(made, first), 'R35_2')).toBe('900');
      await authorize(made, first.id);
      const second = await read(made, await d300(made, {}, '2026-02'));
      // 900 and January's 210; with February's 420, 1,530 to pay.
      expect([row(second, 'R35_2'), row(second, 'R41_2')]).toEqual(['1110', '1530']);
    },
  );

  test("a later month's debt never stands in for what January left unpaid", async () => {
    const made = await books([{ account: '4423', side: 'C', amount: '900.00' }]);
    await made.post(
      'tax.opening',
      made.input([{ account: '4423', rows: [vatRow('2025-12', '900.00')] }]),
    );
    await authorize(made, (await d300(made)).id);
    await made.post('tax.pay', {
      movementId: await movement(made, '900.00', '50900.00', '50000.00'),
      authorityId: made.authority,
      to: 'vat',
    });
    await invoice(made, 'sale', 'V-3', '2026-03-10', 1000);
    await settle(made, '2026-03', '2026-03-31');
    expect(row(await read(made, await d300(made, {}, '2026-02')), 'R35_2')).toBe('0');
  });

  test('a correction never raises a debt without saying so', async () => {
    const made = await books([{ account: '4423', side: 'C', amount: '900.00' }]);
    const overpaid = vatRow('2025-11', '500.00', 'overpaid');
    expect(await made.preview([{ account: '4423', rows: [overpaid] }])).toContain(
      'TAX_OPENING_UNSTATED',
    );
    const opened = await made.post(
      'tax.opening',
      made.input([
        { account: '4423', rows: [vatRow('2025-12', '600.00'), vatRow('2025-11', '300.00')] },
      ]),
    );
    const { id } = opened.effect!.openItems[0]!;
    const issues = (rows: Record<string, unknown>[]) =>
      made.previewed('tax.correctOpening', correctionOf(made, id, rows));
    expect(await issues([vatRow('2025-10', '500.00', 'overpaid')])).toEqual([
      'TAX_OPENING_UNSTATED',
    ]);
    // 1,100 owed and 500 overpaid are the 600 there was: both are shown to whoever approves.
    expect(
      await issues([vatRow('2025-12', '1100.00'), vatRow('2025-10', '500.00', 'overpaid')]),
    ).toEqual(['TAX_OPENING_GROWN']);
    expect(await issues([vatRow('2025-10', '200.00')])).toEqual(['TAX_OPENING_STAYS']);
    // November already holds 300: the corrected 600 stands beside them.
    expect(await issues([vatRow('2025-11', '600.00')])).toEqual(['TAX_OPENING_HELD']);
    expect(await issues([vatRow('2025-10', '600.00')])).toEqual([]);
  });

  test('a figure left out of the previous return is not zero', async () => {
    const owed = await books([{ account: '4423', side: 'C', amount: '900.00' }]);
    expect((await owed.s.refused(d300(owed, { previous: {} })))?.code).toBe('VALIDATION');
    expect(await refusedFor(d300(owed, { previous: { negative: 0 } }))).toEqual([
      'PREVIOUS_UNSTATED',
    ]);
    // Zero is a figure: the 900 lei of the books are then in no return, and need their itemization.
    expect(await refusedFor(d300(owed, { previous: { unpaid: 0 } }))).toEqual([
      'OPENING_VAT_UNITEMIZED',
    ]);
    const claimed = await books([{ account: '4424', side: 'D', amount: '900.00' }]);
    expect(await refusedFor(d300(claimed, { previous: { unpaid: 0 } }))).toEqual([
      'PREVIOUS_UNSTATED',
    ]);
  });

  test('a debt paid by an associate is named once, and later returns keep it', async () => {
    const made = await books([{ account: '4423', side: 'C', amount: '900.00' }]);
    const opened = await made.post(
      'tax.opening',
      made.input([{ account: '4423', rows: [vatRow('2025-12', '900.00')] }]),
    );
    const associate = await made.s.invoke<{ id: string }>(made.s.owner, 'parties.create', {
      kind: 'ro_individual',
      country: 'RO',
      name: 'Ion Exemplu',
    });
    const paid = await made.post('ledger.general', {
      date: '2026-01-26',
      purpose: 'general',
      reference: 'NC-2',
      description: 'TVA plătită de asociat',
      evidenceId: made.evidenceId,
      lines: [
        { account: '4423', side: 'D', amount: '900.00', openItem: opened.effect!.openItems[0]!.id },
        { account: '4551', side: 'C', amount: '900.00', newItem: 'loan' },
      ],
      newItems: [{ ref: 'loan', partyId: associate.id }],
    });
    const refused = (await made.s.refused(d300(made)))!;
    expect(refused.code).toBe('OPENING_VAT_CLOSED');
    expect(refused.message).toContain('plătită de altcineva');
    expect(refused.message).not.toContain('extinguishedOpening');
    expect(
      await refusedFor(d300(made, { extinguishedOpening: [paid.entry!.id, opened.entry!.id] })),
    ).toEqual(['EXTINGUISHED_UNKNOWN']);
    await authorize(made, (await d300(made, { extinguishedOpening: [paid.entry!.id] })).id);
    const second = await d300(made, {}, '2026-02');
    expect(row(await read(made, second), 'R35_2')).toBe('0');
    await authorize(made, second.id);
    expect(await refusedFor(d300(made, {}, '2026-03'))).toEqual([]);
  });

  test.each([true, false])(
    'a balance whose return asked for the refund is not offset: asked %p',
    async (refundRequested) => {
      const made = await books([{ account: '4424', side: 'D', amount: '150.00' }]);
      await made.post(
        'tax.opening',
        made.input([{ account: '4424', rows: [vatRow('2025-12', '150.00', 'carried_forward')] }]),
      );
      await invoice(made, 'purchase', 'C-1', '2026-01-10', 30000);
      await settle(made, january, '2026-01-31');
      const first = await d300(made, { refundRequested });
      expect(row(await read(made, first), 'R42_2')).toBe('6450');
      const input = {
        period: '2026-02',
        date: '2026-02-28',
        authorityId: made.authority,
        offsetCarried: true,
        evidenceId: made.evidenceId,
      };
      await invoice(made, 'sale', 'V-1', '2026-02-10', 1000);
      // December's before January's, whatever their ids.
      const before = await made.s.propose('vat.settle', input);
      const posted = (proposal: ProposalView) =>
        proposal.effect!.lines.map((line) => `${line.side} ${line.account} ${line.amount}`);
      expect(posted(before)).toEqual(['D 4427 210.00', 'C 4424 150.00', 'C 4424 60.00']);
      await authorize(made, first.id);
      // The proposal read which returns asked for a refund: one authorized since makes it stale.
      const stale = await made.s.refused(made.s.post(await made.approved(before)));
      expect(stale?.code).toBe(refundRequested ? 'STALE' : undefined);
      if (!refundRequested) return;
      const preview = await made.s.invoke<{
        issues: { code: string }[];
        effect: ProposalView['effect'];
      }>(made.s.owner, 'proposals.preview', {
        treatment: 'vat.settle',
        input: { ...input, round: 2 },
      });
      // The refund took December's 150 with January's 6,300: neither is offset.
      expect(preview.issues.map(({ code }) => code)).toEqual(['VAT_REFUND_REQUESTED']);
      expect(
        preview.effect!.lines.map((line) => `${line.side} ${line.account} ${line.amount}`),
      ).toEqual(['D 4427 210.00', 'C 4423 210.00']);
      expect(row(await read(made, await d300(made, {}, '2026-02')), 'R38_2')).toBe('0');
    },
  );

  test('the calendar lists what is carried and still owed, by due date', async () => {
    const made = await books([
      { account: '4423', side: 'C', amount: '900.00' },
      { account: '444', side: 'C', amount: '70.00' },
    ]);
    await made.s.book(
      'tax.opening',
      made.input([
        {
          account: '4423',
          rows: [
            { kind: 'principal', type: 'vat', period: '2025-11', amount: '400.00' },
            { kind: 'principal', type: 'vat', period: '2025-12', amount: '500.00' },
          ],
        },
      ]),
    );
    const calendar = await made.s.invoke<{
      carried: {
        type: string;
        period: string | null;
        due: string | null;
        status: string;
        balance: string;
      }[];
      carriedGap: string | null;
    }>(made.s.owner, 'obligations.calendar', {
      from: january,
      to: january,
      today: '2026-01-10',
    });
    expect(calendar.carriedGap).toBeNull();
    expect(
      calendar.carried.map(({ type, period, due, status, balance }) => [
        type,
        period,
        due,
        status,
        balance,
      ]),
    ).toEqual([
      ['vat', '2025-11', '2025-12-19', 'overdue', '400.00'],
      ['vat', '2025-12', '2026-01-26', 'due', '500.00'],
      ['salary_tax', null, null, 'unitemized', '70.00'],
    ]);
  });
});
