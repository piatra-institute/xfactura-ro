import { afterAll, describe, expect, test } from 'bun:test';
import path from 'node:path';
import { DukIntegrator } from '../../source/engine/adapters/declaration-validator';
import type { ProposalView } from '../../source/engine/kernel/views';
import { journal, scenario, type Scenario } from './scenario';
import { formatsThrough2026 } from './fixtures/formats';
import type { ReturnFormats } from 'xfactura-core/ro/declarations/formats';

const open: Scenario[] = [];
afterAll(async () => {
  await Promise.all(open.map((s) => s.dispose()));
});

const dist = path.join(import.meta.dir, '../../../..', '.validators/anaf/dist');
const official = DukIntegrator.available(dist) && Bun.which('java') ? test : test.skip;

/** A company with 100,000 lei of retained profit, an individual and a company as shareholders;
 * on the registry's layouts unless given (the D205 of 2026 has none verified). */
async function company(validator?: DukIntegrator, formats?: ReturnFormats) {
  const s = await scenario({
    cui: '18547290',
    ...(formats ? { formats } : {}),
    ...(validator ? { declarationValidator: validator } : {}),
  });
  open.push(s);
  const { id: opening } = await s.evidence('balanta-deschidere.pdf');
  await s.book(
    'ledger.general',
    journal(
      opening,
      [
        { account: '5121', side: 'D', amount: '100000.00' },
        { account: '1171', side: 'C', amount: '100000.00' },
      ],
      { date: '2026-01-01', purpose: 'opening' },
    ),
  );
  const party = (kind: string, name: string, taxId?: string) =>
    s.invoke<{ id: string }>(s.owner, 'parties.create', {
      kind,
      country: 'RO',
      name,
      ...(taxId ? { taxId } : {}),
    });
  const anaf = await s.invoke<{ id: string }>(s.owner, 'parties.create', {
    kind: 'ro_public_institution',
    country: 'RO',
    name: 'ANAF',
  });
  const person = await party('ro_individual', 'Popescu Ana');
  const holding = await party('ro_legal_entity', 'Holding Exemplu SRL', '14399840');
  const decision = async () => (await s.evidence('hotarare-aga.pdf')).id;
  return { s, anaf, person, holding, decision };
}

const lines = (proposal: ProposalView) =>
  proposal.effect?.lines.map((line) => `${line.side} ${line.account} ${line.amount}`);

describe('dividends', () => {
  test('distributed from retained profit, then taxed at 16% when paid', async () => {
    const { s, anaf, person, holding, decision } = await company();
    const distributed = await s.propose('dividends.distribute', {
      date: '2026-05-20',
      evidenceId: await decision(),
      shareholders: [
        { partyId: person.id, amount: '30000.00' },
        { partyId: holding.id, amount: '10000.00' },
      ],
    });
    expect(lines(distributed)).toEqual(['D 1171 40000.00', 'C 457 30000.00', 'C 457 10000.00']);
    const posted = await s.post(await s.approve(distributed));
    const [personal, corporate] = posted.effect!.openItems;

    const withhold = (openItem: string, gross: string) =>
      s.propose('dividends.withhold', {
        distributionEntryId: posted.entry!.id,
        openItem,
        date: '2026-06-10',
        gross,
        authorityId: anaf.id,
      });
    const individual = await withhold(personal!.id, '30000.00');
    expect(lines(individual)).toEqual(['D 457 4800.00', 'C 446 4800.00']);
    // Due with June's D100: 25 July 2026 is a Saturday, so the next working day.
    expect(individual.effect!.openItems.map((item) => item.dueDate)).toEqual(['2026-07-27']);
    await s.post(await s.approve(individual));

    // A company shareholder: the reviewer confirms the art. 43 alin. (4) exemption does not apply.
    const toCompany = await withhold(corporate!.id, '10000.00');
    expect(toCompany.issues.map((issue) => issue.code)).toEqual(['DIVIDEND_EXEMPTION']);
    await s.post(await s.approve(toCompany, s.reviewer, ['DIVIDEND_EXEMPTION']));
    expect((await s.trialBalance()).rows.find((row) => row.account === '446')?.closing).toEqual({
      debit: '0.00',
      credit: '6400.00',
    });
    expect((await s.trialBalance()).rows.find((row) => row.account === '457')?.closing).toEqual({
      debit: '0.00',
      credit: '33600.00',
    });
  });

  test('refuses distributing more than the retained profit, or paying more than is owed', async () => {
    const { s, anaf, person, decision } = await company();
    const tooMuch = await s.propose('dividends.distribute', {
      date: '2026-05-20',
      evidenceId: await decision(),
      shareholders: [{ partyId: person.id, amount: '100000.01' }],
    });
    expect(tooMuch.issues.map((issue) => issue.code)).toEqual(['DISTRIBUTABLE']);
    const posted = await s.post(
      await s.approve(
        await s.propose('dividends.distribute', {
          date: '2026-05-20',
          evidenceId: await decision(),
          shareholders: [{ partyId: person.id, amount: '1000.00' }],
        }),
      ),
    );
    const over = await s.propose('dividends.withhold', {
      distributionEntryId: posted.entry!.id,
      openItem: posted.effect!.openItems[0]!.id,
      date: '2026-05-10',
      gross: '1000.01',
      authorityId: anaf.id,
    });
    expect(over.issues.map((issue) => issue.code)).toEqual(['DATE', 'AMOUNT']);
  });
});

describe('last year’s loss still on 121', () => {
  type Line = [account: string, side: 'D' | 'C', amount: string];
  /** The books of a company: 20,000 lei retained, a loss of 3,000 lei for 2025 on 121. */
  async function losing(s: Scenario, owner = s.owner, approver = s.reviewer) {
    const invoke = <T>(operation: string, input: unknown) => s.invoke<T>(owner, operation, input);
    const evidence = async () =>
      (
        await invoke<{ id: string }>('evidence.record', {
          filename: 'nota.pdf',
          mediaType: 'application/pdf',
          base64: Buffer.from(crypto.randomUUID()).toString('base64'),
        })
      ).id;
    const book = async (treatment: string, input: unknown) =>
      s.post(await s.approve(await s.propose(treatment, input, owner), approver), approver);
    const note = async (date: string, lines: Line[], purpose = 'general') =>
      book(
        'ledger.general',
        journal(
          await evidence(),
          lines.map(([account, side, amount]) => ({ account, side, amount })),
          { date, purpose },
        ),
      );
    await note(
      '2026-01-01',
      [
        ['5121', 'D', '35000.00'],
        ['121', 'D', '3000.00'],
        ['1012', 'C', '10000.00'],
        ['1068', 'C', '8000.00'],
        ['1171', 'C', '20000.00'],
      ],
      'opening',
    );
    const person = await invoke<{ id: string }>('parties.create', {
      kind: 'ro_individual',
      country: 'RO',
      name: 'Popescu Ana',
    });
    const dividend = async (amount: string) =>
      s.propose(
        'dividends.distribute',
        {
          date: '2026-07-20',
          evidenceId: await evidence(),
          shareholders: [{ partyId: person.id, amount }],
        },
        owner,
      );
    const limit = async (lei: number) =>
      [await dividend(`${lei}.00`), await dividend(`${lei}.01`)].map((proposal) =>
        proposal.issues.map((issue) => issue.code),
      );
    const reverse = async (entryId: string, method: 'red' | 'black') =>
      book('ledger.reverse', {
        entryId,
        date: '2026-05-05',
        method,
        evidenceId: await evidence(),
        reason: 'Acoperirea pierderii, refăcută',
      });
    return { note, dividend, limit, reverse };
  }
  const held = [[], ['DISTRIBUTABLE']];
  const cover = (amount: string): Line[] => [
    ['1068', 'D', amount],
    ['121', 'C', amount],
  ];
  const closing: Line[] = [
    ['704', 'D', '500.00'],
    ['121', 'C', '500.00'],
  ];

  test('covered on 121 in two entries, reversed in red and in black, in this company alone', async () => {
    const s = await scenario();
    open.push(s);
    const { note, limit, reverse } = await losing(s);
    const other = await s.engine.companies.create(s.owner.actorId, crypto.randomUUID(), {
      name: 'Alta SRL',
      cui: '14399840',
      year: 2026,
    });
    const otherOwner = { actorId: s.owner.actorId, companyId: other.id };
    const second = await losing(s, otherOwner, otherOwner);
    await second.note('2026-04-15', cover('3000.00'));
    expect(await second.limit(20000)).toEqual(held);
    expect(await limit(17000)).toEqual(held);

    const first = await note('2026-02-15', cover('1000.00'));
    await note('2026-03-31', closing);
    expect(await limit(18000)).toEqual(held);
    const rest = await note('2026-04-15', cover('2000.00'));
    expect(await limit(20000)).toEqual(held);
    await reverse(first.entry!.id, 'red');
    expect(await limit(19000)).toEqual(held);
    await reverse(rest.entry!.id, 'black');
    expect(await limit(17000)).toEqual(held);
    expect(await second.limit(20000)).toEqual(held);
  }, 60_000);

  test('covered on 121 from the legal reserve, two reserves or a shareholder’s payment', async () => {
    for (const [lei, sources] of [
      [19000, [['1061', '2000.00']]],
      [
        20000,
        [
          ['1061', '2000.00'],
          ['1068', '1000.00'],
        ],
      ],
      [20000, [['5121', '3000.00']]],
    ] as const) {
      const s = await scenario();
      open.push(s);
      const { note, limit } = await losing(s);
      await note('2026-01-05', [
        ['5121', 'D', '2000.00'],
        ['1061', 'C', '2000.00'],
      ]);
      const covered = sources.reduce((sum, [, amount]) => sum + Number(amount), 0);
      await note('2026-02-10', [
        ...sources.map(([account, amount]): Line => [account, 'D', amount]),
        ['121', 'C', `${covered}.00`],
        // A sale closed in the same note; beside the bank's own line nobody could tell them apart.
        ...(lei === 20000 && sources.length === 1
          ? []
          : ([
              ['5121', 'D', '500.00'],
              ['704', 'C', '500.00'],
              ['704', 'D', '500.00'],
              ['121', 'C', '500.00'],
            ] satisfies Line[])),
      ]);
      expect(await limit(lei)).toEqual(held);
    }
  }, 60_000);

  test('a covering entry makes a dividend stale, a monthly closing does not', async () => {
    const s = await scenario();
    open.push(s);
    const { note, dividend } = await losing(s);
    const beside = await s.approve(await dividend('1000.00'));
    await note('2026-03-31', closing);
    // Nor does an entry on 1068 that leaves 121 alone.
    await note('2026-04-10', [
      ['5121', 'D', '100.00'],
      ['1068', 'C', '100.00'],
    ]);
    expect((await s.post(beside)).status).toBe('posted');
    const stale = await s.approve(await dividend('1000.00'));
    // It touches 121 and 1068 alone: no other account the dividend reads.
    await note('2026-04-15', cover('3000.00'));
    expect((await s.refused(s.post(stale)))?.code).toBe('STALE');
  }, 60_000);

  describe('this year’s profit moved to 1171 by hand', () => {
    test('is held back until the year ends, named by its note, and freed by its reversal', async () => {
      const s = await scenario();
      open.push(s);
      const { note, dividend, limit, reverse } = await losing(s);
      await note('2026-04-10', [
        ['5121', 'D', '5000.00'],
        ['704', 'C', '5000.00'],
      ]);
      await note('2026-04-30', [
        ['704', 'D', '5000.00'],
        ['121', 'C', '5000.00'],
      ]);
      expect(await limit(17000)).toEqual(held);
      const before = await s.approve(await dividend('1000.00'));
      const early = await note('2026-05-02', [
        ['121', 'D', '5000.00'],
        ['1171', 'C', '5000.00'],
      ]);
      expect((await s.refused(s.post(before)))?.code).toBe('STALE');
      expect(await limit(17000)).toEqual(held);
      const { message } = (await dividend('22000.00')).issues[0]!;
      expect(message).toContain('5000.00 lei din profitul exercițiului în curs');
      expect(message).toContain(`prin nota nr. ${early.entry!.number} din 2026-05-02. `);
      await reverse(early.entry!.id, 'black');
      expect(await limit(17000)).toEqual(held);
      expect((await dividend('17000.01')).issues[0]!.message).not.toContain('în curs');
    }, 60_000);

    test('without a loss of last year, a monthly closing leaves the dividend as it was', async () => {
      const s = await scenario();
      open.push(s);
      const { note, dividend, limit } = await losing(s);
      // Last year's loss carried by hand: allowed after the year ended.
      await note('2026-02-10', [
        ['1171', 'D', '3000.00'],
        ['121', 'C', '3000.00'],
      ]);
      expect(await limit(17000)).toEqual(held);
      const beside = await s.approve(await dividend('1000.00'));
      await note('2026-03-31', closing);
      expect((await s.post(beside)).status).toBe('posted');
    }, 60_000);
  });
});

describe('a dividend is taxed once', () => {
  const codes = (proposal: ProposalView) => proposal.issues.map((issue) => issue.code);
  /** 10,000 lei owed to an individual, the withholding on a date and what a payment settles. */
  async function owed() {
    const { s, anaf, person, decision } = await company();
    const posted = await s.book('dividends.distribute', {
      date: '2026-05-20',
      evidenceId: await decision(),
      shareholders: [{ partyId: person.id, amount: '10000.00' }],
    });
    const openItem = posted.effect!.openItems[0]!.id;
    const withhold = (date: string, gross: string, extra: Record<string, unknown> = {}) =>
      s.propose('dividends.withhold', {
        distributionEntryId: posted.entry!.id,
        openItem,
        date,
        gross,
        authorityId: anaf.id,
        ...extra,
      });
    const post = async (proposal: ProposalView) => s.post(await s.approve(proposal));
    const pay = async (date: string, amount: string) =>
      s.book(
        'ledger.general',
        journal(
          (await s.evidence('plata-dividende.pdf')).id,
          [
            { account: '457', side: 'D', amount, openItem },
            { account: '5121', side: 'C', amount },
          ],
          { date },
        ),
      );
    const revise = (proposal: ProposalView, gross: string, extra: Record<string, unknown> = {}) =>
      s.revise('dividends.withhold', proposal, {
        distributionEntryId: posted.entry!.id,
        openItem,
        date: '2026-12-31',
        gross,
        authorityId: anaf.id,
        ...extra,
      });
    return { s, withhold, revise, post, pay };
  }

  test('the net left after the withholding is not taxed again on another date', async () => {
    const { s, withhold, post } = await owed();
    const first = await withhold('2026-06-10', '10000.00');
    expect(lines(first)).toEqual(['D 457 1600.00', 'C 446 1600.00']);
    const posted = await post(first);
    const again = await withhold('2026-06-11', '8400.00');
    expect(codes(again)).toEqual(['ALREADY_WITHHELD']);
    expect(again.effect).toBeNull();
    // Reversed, the dividend is taxed again, whole.
    await s.book('ledger.reverse', {
      entryId: posted.entry!.id,
      date: '2026-06-12',
      reason: 'Reținere înregistrată din greșeală',
      evidenceId: (await s.evidence('nota-stornare.pdf')).id,
      method: 'black',
    });
    expect(lines(await withhold('2026-06-13', '10000.00'))).toEqual([
      'D 457 1600.00',
      'C 446 1600.00',
    ]);
  });

  test('twenty parts of 500 tax 10,000 lei and not a leu more', async () => {
    const { withhold, post } = await owed();
    for (let day = 1; day <= 20; day++) {
      const part = await withhold(`2026-06-${String(day).padStart(2, '0')}`, '500.00');
      expect(part.effect!.lines[0]!.memo).toBe('Venit brut 500.00 lei');
      await post(part);
    }
    const more = await withhold('2026-07-01', '62.00');
    expect(codes(more)).toEqual(['ALREADY_WITHHELD']);
    expect(more.issues[0]!.message).toContain('suma rămasă este netul de plată');
  }, 240_000);

  test('a dividend opened from another program: what is already net is said, with its document', async () => {
    const s = await scenario({ cui: '18547290' });
    open.push(s);
    const party = (kind: string, name: string) =>
      s.invoke<{ id: string }>(s.owner, 'parties.create', { kind, country: 'RO', name });
    const anaf = await party('ro_public_institution', 'ANAF');
    const person = await party('ro_individual', 'Popescu Ana');
    const opened = await s.book(
      'ledger.general',
      journal(
        (await s.evidence('balanta-dividende.pdf')).id,
        [
          { account: '5121', side: 'D', amount: '9000.00' },
          { account: '457', side: 'C', amount: '9000.00', newItem: 'd' },
        ],
        { date: '2026-01-01', purpose: 'opening', newItems: [{ ref: 'd', partyId: person.id }] },
      ),
    );
    const evidenceId = (await s.evidence('registru-dividende-2025.pdf')).id;
    const withhold = (date: string, gross: string, net?: string) =>
      s.propose('dividends.withhold', {
        distributionEntryId: opened.entry!.id,
        openItem: opened.effect!.openItems[0]!.id,
        date,
        gross,
        authorityId: anaf.id,
        ...(net === undefined ? {} : { opening: { net, evidenceId } }),
      });
    const asked = await withhold('2026-01-20', '9000.00');
    expect(codes(asked)).toEqual(['OPENING_NET']);
    expect(asked.effect).toBeNull();
    expect(codes(await withhold('2026-01-21', '9000.00', '9000.00'))).toEqual(['ALREADY_WITHHELD']);
    expect(codes(await withhold('2026-01-22', '9000.00', '0'))).toEqual([]);
    expect(codes(await withhold('2026-01-23', '4000.00', '5000.00'))).toEqual([]);
    expect(codes(await withhold('2026-01-24', '4000.01', '5000.00'))).toEqual(['ALREADY_WITHHELD']);
  }, 120_000);

  test('one note that withheld for two shareholders: the gross of each is said, with its document', async () => {
    const { s, anaf, person, decision } = await company();
    const second = await s.invoke<{ id: string }>(s.owner, 'parties.create', {
      kind: 'ro_individual',
      country: 'RO',
      name: 'Ionescu Dan',
    });
    const posted = await s.book('dividends.distribute', {
      date: '2026-05-20',
      evidenceId: await decision(),
      shareholders: [
        { partyId: person.id, amount: '10000.00' },
        { partyId: second.id, amount: '5000.00' },
      ],
    });
    const [first, other] = [person.id, second.id].map(
      (id) => posted.effect!.openItems.find((item) => item.partyId === id)!.id,
    );
    // 4,000 and 2,000 gross: 960 of tax in one line, 5,040 paid.
    await s.book(
      'ledger.general',
      journal(
        (await s.evidence('stat-dividende.pdf')).id,
        [
          { account: '457', side: 'D', amount: '4000.00', openItem: first! },
          { account: '457', side: 'D', amount: '2000.00', openItem: other! },
          { account: '446', side: 'C', amount: '960.00', newItem: 'tax' },
          { account: '5121', side: 'C', amount: '5040.00' },
        ],
        { date: '2026-06-10', newItems: [{ ref: 'tax', partyId: anaf.id }] },
      ),
    );
    const evidenceId = (await s.evidence('registru-dividende.pdf')).id;
    const withhold = (date: string, gross: string, taxed?: string) =>
      s.propose('dividends.withhold', {
        distributionEntryId: posted.entry!.id,
        openItem: first!,
        date,
        gross,
        authorityId: anaf.id,
        ...(taxed === undefined ? {} : { earlier: { taxed, evidenceId } }),
      });
    const asked = await withhold('2026-07-01', '6000.00');
    expect(codes(asked)).toEqual(['EARLIER_GROSS']);
    expect(asked.issues[0]!.message).toContain('(640.00 lei)');
    expect(lines(await withhold('2026-07-02', '6000.00', '4000.00'))).toEqual([
      'D 457 960.00',
      'C 446 960.00',
    ]);
    expect(codes(await withhold('2026-07-03', '5500.01', '4500.00'))).toEqual(['ALREADY_WITHHELD']);
  });

  test('partial payments, then the year-end tax on what is still unpaid, and nothing at its payment', async () => {
    const { withhold, revise, post, pay } = await owed();
    // 4,000 paid in June: 640 of tax, 3,360 net. In December 1,000 more is taxed, not paid yet.
    await post(await withhold('2026-06-10', '4000.00'));
    await pay('2026-06-10', '3360.00');
    await post(await withhold('2026-12-20', '1000.00'));
    // The item holds 5,840; what was never taxed is 5,000.
    const unpaid = { unpaidAtYearEnd: true };
    const tooMuch = await withhold('2026-12-31', '5840.00', unpaid);
    expect(codes(tooMuch)).toEqual(['ALREADY_WITHHELD']);
    expect(tooMuch.issues[0]!.message).toContain('10000.00');
    const yearEnd = await revise(tooMuch, '5000.00', unpaid);
    expect(lines(yearEnd)).toEqual(['D 457 800.00', 'C 446 800.00']);
    await post(yearEnd);
    // Paid in January, the net owes nothing more (art. 97 alin. (7)).
    expect(codes(await withhold('2027-01-10', '5040.00'))).toEqual(['ALREADY_WITHHELD']);
  });
});

describe('D205 from the books', () => {
  /** A synthetic CNP with a valid control digit. */
  const cnp = (body: string) => {
    const weights = [2, 7, 9, 1, 4, 6, 3, 5, 8, 2, 7, 9];
    const control =
      weights.reduce((sum, weight, index) => sum + weight * Number(body[index]), 0) % 11;
    return `${body}${control === 10 ? 1 : control}`;
  };

  official(
    "the D100 of the month paid and the D205 of the year pass ANAF's validator; companies are left out of D205",
    async () => {
      // The D205 of 2026, in the layout of 2025: the engine refuses it until someone verifies one.
      const { s, anaf, person, holding, decision } = await company(
        new DukIntegrator(dist),
        formatsThrough2026,
      );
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
      const posted = await s.post(
        await s.approve(
          await s.propose('dividends.distribute', {
            date: '2026-05-20',
            evidenceId: await decision(),
            shareholders: [
              { partyId: person.id, amount: '30000.00' },
              { partyId: holding.id, amount: '10000.00' },
            ],
          }),
        ),
      );
      const [personal, corporate] = posted.effect!.openItems;
      for (const [item, gross, ack] of [
        [personal!.id, '30000.00', []],
        [corporate!.id, '10000.00', ['DIVIDEND_EXEMPTION']],
      ] as const)
        await s.post(
          await s.approve(
            await s.propose('dividends.withhold', {
              distributionEntryId: posted.entry!.id,
              openItem: item,
              date: '2026-06-10',
              gross,
              authorityId: anaf.id,
            }),
            s.reviewer,
            [...ack],
          ),
        );
      // June's D100: the tax withheld from the individual (604) and from the company (150).
      const june = await s.invoke<{ state: string; steps: { detail: string | null }[] }>(
        s.owner,
        'declarations.prepare',
        {
          kind: 'D100',
          period: '2026-06',
          options: { declarant: { lastName: 'Popescu', firstName: 'Ana', role: 'Administrator' } },
        },
      );
      expect(JSON.parse(june.steps[0]!.detail!).obligations).toEqual(['dividends', 'dividends']);
      expect(june.state).toBe('validated_official');
      const options = {
        declarant: { lastName: 'Popescu', firstName: 'Ana', role: 'Administrator' },
        paidAs: 'gross',
      };
      const prepare = () =>
        s.invoke<{ state: string; steps: { detail: string | null }[] }>(
          s.owner,
          'declarations.prepare',
          { kind: 'D205', period: '2026', options },
        );
      expect(JSON.stringify(await s.refused(prepare()))).toContain('D205_CNP');
      await s.invoke(s.owner, 'parties.recordCnp', {
        partyId: person.id,
        cnp: cnp('285072217002'),
      });
      const prepared = await prepare();
      expect(JSON.parse(prepared.steps[0]!.detail!)).toEqual({
        year: '2026',
        individuals: 1,
        companies: 1,
      });
      expect([prepared.state, prepared.steps.at(-1)?.detail ?? null]).toEqual([
        'validated_official',
        null,
      ]);
    },
    120_000,
  );
});
