import { afterAll, describe, expect, test } from 'bun:test';
import type { LocalDate } from 'xfactura-core/time';
import { loadState } from '../../source/engine/kernel/state';
import type { ProposalView } from '../../source/engine/kernel/views';
import { journal, scenario, type Scenario } from './scenario';

/*
 * A note that closes revenue and expenses to 121 beside something else: synthetic, the taxes by
 * hand (16% of the profit, 1% of the micro-enterprise's revenue).
 */

const open: Scenario[] = [];
afterAll(async () => {
  await Promise.all(open.map((s) => s.dispose()));
});

const bnr = `<?xml version="1.0" encoding="utf-8"?>
<DataSet xmlns="http://www.bnr.ro/xsd"><Header><Publisher>National Bank of Romania</Publisher><PublishingDate>2025-12-31</PublishingDate><MessageType>DR</MessageType></Header>
<Body><Subject>Reference rates</Subject><OrigCurrency>RON</OrigCurrency>
<Cube date="2025-12-31"><Rate currency="EUR">5.0800</Rate></Cube>
</Body></DataSet>`;

type Asked = { question: { kind: string; subject: { id: string } } };

/** 100,000 of revenue and 40,000 of expenses in January. */
async function company(incomeTax: 'profit' | 'micro', vat = 'normal_vat') {
  const s = await scenario({ clock: () => Date.parse('2026-12-15T10:00:00Z') });
  open.push(s);
  for (const [axis, value] of [
    ['entity.form', 'srl'],
    ['vat.status', vat],
    ['income_tax', incomeTax],
    ['profit.system', 'quarterly'],
    ['employer', 'yes'],
  ])
    await s.invoke(s.owner, 'profile.record', {
      axis,
      value,
      effectiveFrom: '2026-01-01',
      evidenceId: (await s.evidence(`${axis}.pdf`)).id,
    });
  const { id: rates } = await s.invoke<{ id: string }>(s.owner, 'evidence.record', {
    filename: 'bnr.xml',
    mediaType: 'application/xml',
    base64: Buffer.from(bnr).toString('base64'),
  });
  await s.invoke(s.owner, 'fx.importBnr', { evidenceId: rates });
  const anaf = await s.invoke<{ id: string }>(s.owner, 'parties.create', {
    kind: 'ro_public_institution',
    country: 'RO',
    name: 'ANAF',
  });
  /** `D 5121 100.00; C 704 100.00`, dated. */
  const note = async (date: string, text: string) =>
    s.book(
      'ledger.general',
      journal(
        (await s.evidence('nota.pdf')).id,
        text.split('; ').map((line) => {
          const [side, account, amount] = line.split(' ') as ['D' | 'C', string, string];
          return { side, account, amount };
        }),
        { date },
      ),
    );
  await note('2026-01-10', 'D 5121 100000.00; C 704 100000.00');
  await note('2026-01-11', 'D 628 40000.00; C 5121 40000.00');
  let last: ProposalView | undefined;
  const basis: string[] = [];
  /** The first quarter's tax, computed again on the same proposal, with no losses to carry. */
  const tax = async () => {
    const input = {
      [incomeTax === 'profit' ? 'period' : 'quarter']: '2026-Q1',
      date: '2026-03-31',
      authorityId: anaf.id,
    };
    last ??= await s.propose(`tax.${incomeTax}`, input);
    const losses = last.issues.find((issue) => issue.code === 'PROFIT_LOSSES');
    if (losses && !basis.length) {
      const { id } = await s.invoke<{ id: string }>(
        s.owner,
        'questions.ask',
        (losses.details as Asked).question,
      );
      const evidenceIds = [(await s.evidence('d101.pdf')).id];
      await s.invoke(s.owner, 'questions.answer', {
        questionId: id,
        value: { vintages: [], evidenceIds },
      });
      basis.push(id);
    }
    last = await s.invoke<ProposalView>(s.owner, `tax.${incomeTax}.revise`, {
      proposalId: last.id,
      version: last.version,
      input,
      basis: { answers: basis },
    });
    return last;
  };
  const answer = async (entryId: string, value: unknown) => {
    const { id } = await s.invoke<{ id: string }>(s.owner, 'questions.ask', {
      kind: 'closing.lines',
      subject: { kind: 'entry', id: entryId },
      params: {},
    });
    await s.invoke(s.owner, 'questions.answer', { questionId: id, value });
  };
  const waiting = async () =>
    (await s.work(s.owner, { kinds: ['taxaccount.closing'] })).map((item) => item.subject.id);
  return { s, note, tax, answer, waiting };
}

const booked = (proposal: ProposalView) => proposal.effect?.lines[0]?.amount;
const mixed = (proposal: ProposalView) =>
  proposal.issues.filter((issue) => issue.code === 'CLOSING_MIXED');

const cases = [
  {
    name: 'a sale cancelled',
    text: 'D 704 10000.00; C 5121 10000.00; D 704 90000.00; C 628 40000.00; C 121 50000.00',
    amounts: ['60000.00', '50000.00'],
    lines: [3, 4],
    due: '8000.00',
  },
  {
    name: 'an expense returned',
    text: 'D 5121 2000.00; C 628 2000.00; D 704 100000.00; C 628 38000.00; C 121 62000.00',
    amounts: ['60000.00', '62000.00'],
    lines: [3, 4],
    due: '9920.00',
  },
  {
    name: '711 closed from its debit balance',
    before: 'D 711 1000.00; C 345 1000.00',
    text: 'D 704 100000.00; C 628 40000.00; C 711 1000.00; C 121 59000.00; D 581 5.00; C 5121 5.00',
    amounts: ['60000.00', '59000.00'],
    lines: [1, 2, 3],
    due: '9440.00',
  },
];

describe('a closing note that does not add up', () => {
  test.each(cases)(
    'the profit tax names it and waits: $name',
    async ({ before, text, amounts, lines, due }) => {
      const { s, note, tax, answer, waiting } = await company('profit');
      if (before) await note('2026-01-20', before);
      const posted = await note('2026-01-31', text);
      const refused = await tax();
      expect(refused.effect).toBeNull();
      expect(mixed(refused)).toHaveLength(1);
      const [issue] = mixed(refused);
      expect(issue).toMatchObject({ severity: 'block' });
      expect(issue!.message).toContain(`Nota nr. ${posted.entry!.number} din 2026-01-31`);
      for (const amount of amounts) expect(issue!.message).toContain(`${amount} lei`);
      expect((issue!.details as Asked).question).toMatchObject({
        kind: 'closing.lines',
        subject: { kind: 'entry', id: posted.entry!.id },
      });
      expect(await waiting()).toEqual([posted.entry!.id]);
      // Nobody knows, or lines that do not add up either: it goes on waiting.
      await answer(posted.entry!.id, { unknown: true });
      expect(mixed(await tax())).toHaveLength(1);
      await answer(posted.entry!.id, { lines: lines.slice(1) });
      expect(await waiting()).toEqual([posted.entry!.id]);
      await answer(posted.entry!.id, { lines });
      const settled = await tax();
      expect([mixed(settled), booked(settled)]).toEqual([[], due]);
      expect(await waiting()).toEqual([]);
      // Another answer makes the approved tax stale.
      const approved = await s.approve(
        settled,
        s.reviewer,
        settled.issues.filter((item) => item.severity === 'ack').map((item) => item.code),
      );
      await answer(posted.entry!.id, { unknown: true });
      expect((await s.refused(s.post(approved)))?.code).toBe('STALE');
    },
    120_000,
  );

  test('such a note posted after a tax is approved makes it stale', async () => {
    const { s, note, tax } = await company('profit');
    const approved = await s.approve(await tax(), s.reviewer, ['PROFIT_MINIMUM_TAX']);
    const read = async () =>
      s.db.read(async (tx) => {
        const { loaded, readSet } = await loadState(tx, s.company.id, {
          turnover: [
            {
              prefixes: ['7'],
              from: '2026-01-01' as LocalDate,
              to: '2026-03-31' as LocalDate,
              beforeClosing: true,
            },
          ],
        });
        return { mixed: loaded.mixedClosings?.length ?? 0, turnover: readSet[0]!.version };
      });
    const before = await read();
    // Every line on classes 6 and 7 reads as the closing: the turnover itself stays the same, and
    // its read does not.
    await note('2026-02-28', 'D 704 100000.00; C 628 40000.00; C 121 55000.00; C 5121 5000.00');
    expect((await s.refused(s.post(approved)))?.code).toBe('STALE');
    const after = await read();
    expect([before.mixed, after.mixed]).toEqual([0, 1]);
    expect(after.turnover).not.toBe(before.turnover);
  }, 60_000);

  test('reversed and booked in two, the tax is right', async () => {
    const { s, note, tax, waiting } = await company('profit');
    const posted = await note('2026-01-31', cases[0]!.text);
    await s.book('ledger.reverse', {
      entryId: posted.entry!.id,
      date: '2026-02-10',
      method: 'black',
      evidenceId: (await s.evidence('storno.pdf')).id,
      reason: 'Separarea închiderii',
    });
    expect(mixed(await tax())).toEqual([]);
    await note('2026-02-10', 'D 704 10000.00; C 5121 10000.00');
    await note('2026-02-10', 'D 704 90000.00; C 628 40000.00; C 121 50000.00');
    expect(booked(await tax())).toBe('8000.00');
    expect(await waiting()).toEqual([]);
  }, 120_000);

  test('what 121 passes on to reserves and 1171, and a sale beside a whole closing, are no difference', async () => {
    for (const [text, due] of [
      [
        'D 704 100000.00; C 628 40000.00; C 121 60000.00; D 129 2000.00; C 1061 2000.00; D 5121 5.00; C 581 5.00',
        '9600.00',
      ],
      [
        'D 704 100000.00; C 628 40000.00; C 121 60000.00; D 121 60000.00; C 1171 60000.00; D 5121 5.00; C 581 5.00',
        '9600.00',
      ],
      [
        'D 704 100000.00; C 628 40000.00; C 121 60000.00; D 121 2000.00; C 1061 2000.00; D 5121 5.00; C 581 5.00',
        '9600.00',
      ],
      [
        'D 704 100000.00; C 628 40000.00; C 121 60000.00; D 5121 5000.00; C 1012 5000.00',
        '9600.00',
      ],
      [
        'D 704 100000.00; C 628 40000.00; C 121 60000.00; D 5121 7000.00; C 704 7000.00',
        '10720.00',
      ],
    ] as const) {
      const { note, tax } = await company('profit');
      await note('2026-01-31', text);
      const proposal = await tax();
      expect([text, mixed(proposal), booked(proposal)]).toEqual([text, [], due]);
    }
  }, 240_000);

  test('the micro tax, the thresholds, interim dividends and the VAT registration wait for it too', async () => {
    const { s, note, tax, answer } = await company('micro', 'non_vat');
    const posted = await note('2026-01-31', cases[0]!.text);
    const refused = await tax();
    expect([refused.effect, mixed(refused).length]).toEqual([null, 1]);
    const evaluate = async () => {
      const { determinations } = await s.invoke<{
        determinations: { axis: string; status: string; questions: Asked['question'][] }[];
      }>(s.owner, 'determinations.evaluate', { year: 2026 });
      return determinations.find((item) => item.axis === 'vat.threshold')!;
    };
    expect(await evaluate()).toMatchObject({
      status: 'needs_evidence',
      questions: [{ kind: 'closing.lines', subject: { id: posted.entry!.id } }],
    });
    // The next year's limits read this one's turnover.
    const next = await s.invoke<{
      determinations: { axis: string; questions: Asked['question'][] }[];
    }>(s.owner, 'determinations.evaluate', { year: 2027 });
    expect(
      next.determinations
        .find((item) => item.axis === 'income_tax')!
        .questions.map((question) => question.kind),
    ).toContain('closing.lines');
    const registration = async () =>
      (
        await s.invoke<{ unsupported: { code: string }[] }>(s.owner, 'vat.registration', {
          year: 2026,
        })
      ).unsupported.map((item) => item.code);
    expect(await registration()).toContain('CLOSING_MIXED');
    const person = await s.invoke<{ id: string }>(s.owner, 'parties.create', {
      kind: 'ro_individual',
      country: 'RO',
      name: 'Popescu Ana',
    });
    const interim = async () =>
      s.propose('dividends.interim', {
        date: '2026-04-20',
        evidenceId: (await s.evidence('hotarare.pdf')).id,
        statementsEvidenceId: (await s.evidence('situatii.pdf')).id,
        quarterEnd: '2026-03-31',
        reserves: '0.00',
        fromReserves: '0.00',
        shareholders: [{ partyId: person.id, amount: '1000.00' }],
      });
    expect(mixed(await interim())).toHaveLength(1);

    await answer(posted.entry!.id, { lines: [3, 4] });
    // 90,000 of revenue.
    const settled = await tax();
    expect([mixed(settled), booked(settled)]).toEqual([[], '900.00']);
    expect((await evaluate()).status).toBe('proposed');
    expect(await registration()).not.toContain('CLOSING_MIXED');
    expect(mixed(await interim())).toEqual([]);
  }, 120_000);
});
