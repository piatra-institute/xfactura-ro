// Random histories of returns filed here and outside xFactura, beside a model kept by hand: every
// leu of VAT is in one return, or waits for the first one not filed.
import { afterAll, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import type { DeclarationValidator } from '../../source/engine/adapters/declaration-validator';
import { camt, camtEntry } from './fixtures/bank';
import {
  regularizationBooks,
  summaryOf,
  type RegularizationBooks,
} from './fixtures/vat-regularization';

const open: { s: { dispose(): Promise<void> } }[] = [];
afterAll(async () => {
  await Promise.all(open.map(({ s }) => s.dispose()));
});
const accepts = {
  id: 'validator de test',
  validate: async () => ({ ok: true, messages: [] }),
  pdf: async () => ({ ok: false, messages: [] }),
} as unknown as DeclarationValidator;

const random = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const months = ['2026-01', '2026-02', '2026-03', '2026-04'];
const next = (month: string) => `2026-${String(Number(month.slice(5)) + 1).padStart(2, '0')}`;
const lastDay = (month: string) =>
  new Date(Date.UTC(2026, Number(month.slice(5)), 0)).toISOString().slice(0, 10);

/** An operation: what its booking is proposed with, its VAT to pay (negative to recover), and the
 * period whose return declares it. */
interface Operation {
  treatment: string;
  input: Record<string, unknown>;
  vat: number;
  month: string;
  entryId?: string;
  place?: string;
}

async function history(books: RegularizationBooks, cash: boolean, seed: number) {
  const { s } = books;
  const roll = random(seed * 7919);
  const chance = (share: number) => roll() < share;
  let number = 10;
  let bank = 50000;
  await books.fact('tax.facilities', 'none', '2026-01-01');
  if (cash)
    await s.invoke(s.owner, 'treasury.createAccount', {
      kind: 'cash',
      name: 'Casierie',
      currency: 'RON',
      ledgerAccount: '5311',
      openedOn: '2026-01-01',
    });
  if (cash)
    await books.post('ledger.general', {
      date: '2026-01-02',
      purpose: 'general',
      reference: 'NUMERAR',
      description: 'Numerar adus în casierie',
      evidenceId: books.evidenceId,
      lines: [
        { account: '5311', side: 'D', amount: '900000.00' },
        { account: '7588', side: 'C', amount: '900000.00' },
      ],
    });

  // The model: what the period's return declares, by period.
  const declares = new Map<string, number>();
  const add = (period: string, vat: number) =>
    declares.set(period, (declares.get(period) ?? 0) + vat);
  const outside = new Set<string>();
  const done: Operation[] = [];
  if (!cash)
    for (const [posted, vat] of [
      [books.v1, 210],
      [books.c1, -210],
    ] as const) {
      const account = vat > 0 ? '704' : '628';
      done.push({
        treatment: 'invoices.recognize',
        input: { documentId: posted.documentId, account },
        vat,
        month: '2026-01',
        entryId: posted.entry!.id,
        place: '2026-01',
      });
      add('2026-01', vat);
    }

  /** An operation of a month, not booked: an invoice, or its settlement under VAT on collection. */
  const operation = async (month: string): Promise<Operation> => {
    const direction = chance(0.6) ? 'sale' : 'purchase';
    const hundreds = 1 + Math.floor(roll() * 30);
    const date = `${month}-${String(3 + Math.floor(roll() * 25)).padStart(2, '0')}`;
    const name = `${direction === 'sale' ? 'V' : 'C'}${number++}`;
    const amounts = {
      net: `${hundreds * 100}.00`,
      tax: `${hundreds * 21}.00`,
      gross: `${hundreds * 121}.00`,
    };
    const vat = (direction === 'sale' ? 21 : -21) * hundreds;
    const { id } = await books.document(direction, name, date, amounts);
    const input = { documentId: id, account: direction === 'sale' ? '704' : '628' };
    if (!cash) return { treatment: 'invoices.recognize', input, vat, month };
    await books.post('invoices.recognize', input);
    const item = await books.lookup(name);
    return {
      treatment: 'cash.record',
      input: {
        account: '5311',
        date,
        direction: direction === 'sale' ? 'receipt' : 'payment',
        number: `CH-${name}`,
        partyId: item.partyId,
        evidenceId: books.evidenceId,
        allocations: [{ openItem: item.id, amount: amounts.gross }],
      },
      vat,
      month,
    };
  };
  /** Books a treatment, answering what it asks of a return filed outside. */
  const book = async (treatment: string, input: Record<string, unknown>, held: boolean) => {
    const seen = await s.invoke<{ issues: { code: string; details?: unknown }[] }>(
      s.owner,
      'proposals.preview',
      { treatment, input },
    );
    const asked = seen.issues.find((issue) => issue.code === 'VAT_FILED_CONTENT');
    if (asked) {
      const { question } = asked.details as { question: Record<string, unknown> };
      const { id } = await s.invoke<{ id: string }>(s.owner, 'questions.ask', question);
      await s.invoke(s.reviewer, 'questions.answer', { questionId: id, value: { held } });
    }
    return books.post(treatment, input);
  };
  /** Books an operation while `current` is the first period not filed. */
  const enter = async (item: Operation, current: string, held = false) => {
    const posted = await book(item.treatment, item.input, held);
    item.entryId = posted.entry!.id;
    item.place = held ? item.month : item.month < current ? current : item.month;
    add(item.place, item.vat);
    done.push(item);
  };
  /** Reverses an operation in the month `current`, which the return of its period held or not. */
  const reverse = async (item: Operation, current: string, held: boolean) => {
    await book(
      'ledger.reverse',
      {
        entryId: item.entryId,
        date: `${current}-28`,
        method: 'red',
        reason: 'Înregistrată greșit',
        evidenceId: books.evidenceId,
      },
      held,
    );
    add(held && item.place! < current ? current : item.place!, -item.vat);
    done.splice(done.indexOf(item), 1);
  };
  const settle = async (month: string) => {
    // A period without VAT, or whose entries cancel out, has nothing to settle.
    const input = {
      period: month,
      date: lastDay(month),
      authorityId: books.authority.id,
      offsetCarried: true,
      evidenceId: books.evidenceId,
    };
    const seen = await s.invoke<{ issues: { code: string }[] }>(s.owner, 'proposals.preview', {
      treatment: 'vat.settle',
      input,
    });
    if (!seen.issues.some((issue) => issue.code === 'NOTHING_TO_SETTLE'))
      await books.post('vat.settle', input);
  };
  const pick = (items: Operation[]) => items[Math.floor(roll() * items.length)];

  let balance = 0;
  let owed = 0;
  let paid = 0;
  const filed: string[] = [];
  for (const month of months) {
    const current = next(month);
    for (let count = 1 + Math.floor(roll() * 3); count > 0; count--) {
      const past = months.filter((item) => item <= month);
      await enter(await operation(past[Math.floor(roll() * past.length)]!), month);
    }
    const wrong = pick(done);
    if (wrong && chance(0.4)) {
      await reverse(wrong, month, true);
      if (chance(0.6)) await enter(wrong, month);
    }
    // The return: rd. 38 or 41 from the one before it.
    const carried = balance < 0 ? balance : owed;
    // The settlement booked before the return is prepared, or after it is filed.
    let early = false;
    if (chance(0.6)) {
      // Filed on the portal from other records: with operations not booked, without booked ones.
      const missing = [await operation(month), await operation(month)].filter(() => chance(0.7));
      const extra = pick(done.filter((item) => item.month === month && item.place === month));
      const omitted = extra && chance(0.6) ? extra : undefined;
      const held =
        (declares.get(month) ?? 0) +
        missing.reduce((sum, item) => sum + item.vat, 0) -
        (omitted?.vat ?? 0);
      balance = held + carried;
      outside.add(month);
      const figures = {
        payable: Math.max(balance, 0),
        negative: Math.max(-balance, 0),
        refundRequested: false,
        submittedOn: `${current}-20`,
      };
      await books.filedOutside(month, { ...figures, booksComplete: false });
      const differs = held !== (declares.get(month) ?? 0);
      const codes = (await books.problems(current)).map((problem) => problem.code);
      expect(codes.includes('OUTSIDE_VAT_DIFFERS')).toBe(differs);
      for (const item of missing) await enter(item, current, true);
      if (omitted) {
        await reverse(omitted, current, false);
        await enter(omitted, current);
      }
      if (chance(0.5)) await enter(await operation(month), current);
      if (chance(0.5)) await books.filedOutside(month, { ...figures, booksComplete: true });
      if (chance(0.5)) await enter(await operation(month), current);
      expect(declares.get(month) ?? 0).toBe(held);
    } else {
      early = (seed + filed.length) % 2 === 0;
      if (early) await settle(month);
      const artifact = await books.confirmed(month);
      const { balances } = summaryOf(artifact);
      balance = (declares.get(month) ?? 0) + carried;
      expect(balances.R41_2 - balances.R42_2).toBe(balance);
      await books.authorize(artifact.id);
      await books.step(artifact.id, ...books.filing, 'accepted');
    }
    filed.push(month);
    if (!early) await settle(month);
    // Rd. 45 paid on the 25th, or left for the next return's rd. 38.
    owed = Math.max(balance, 0);
    const payment = owed > 0 && chance(0.5) ? owed : 0;
    if (payment) {
      const entry = camtEntry({
        amount: `${payment}.00`,
        bankRef: `TVA-${month}`,
        date: `${current}-25`,
        text: 'TVA',
      });
      const { id } = await s.invoke<{ id: string }>(s.owner, 'evidence.record', {
        filename: `extras-${current}.xml`,
        mediaType: 'application/xml',
        base64: Buffer.from(
          camt({
            opening: `${bank}.00`,
            closing: `${bank - payment}.00`,
            from: `${current}-25`,
            to: `${current}-25`,
            entries: entry,
          }),
        ).toString('base64'),
      });
      await s.invoke(s.owner, 'bank.import', { evidenceId: id, financialYearId: s.year.id });
      const movements = await s.list<{ id: string; bookingDate: string }>(
        s.owner,
        'bank.movements',
      );
      await books.post('tax.pay', {
        movementId: movements.find((item) => item.bookingDate === `${current}-25`)!.id,
        authorityId: books.authority.id,
        to: 'vat',
      });
      bank -= payment;
      paid += payment;
      owed = 0;
    }
  }

  const booked = await s.db.read((tx) =>
    tx.all<{ period: string; bani: string }>(sql`
      select tax_period as period, cast(sum(case direction when 'output' then tax_bani
        else -deductible_bani end) as text) as bani
      from acc_tax_entries where exigibility is not null group by tax_period`),
  );
  const standing = (rows: Iterable<[string, number]>) =>
    Object.fromEntries([...rows].filter(([, vat]) => vat !== 0).sort());
  expect(standing(booked.map((row) => [row.period, Number(row.bani) / 100]))).toEqual(
    standing(declares),
  );
  // Filed and waiting together are what the ledger holds of VAT, with what was paid of it.
  const [ledger] = await s.db.read((tx) =>
    tx.all<{ bani: string }>(sql`
      select cast(sum(case side when 'C' then bani else -bani end) as text) as bani
      from acc_lines where account glob '4423*' or account glob '4424*' or account glob '4426*'
        or account glob '4427*'`),
  );
  const total = [...declares.values()].reduce((sum, vat) => sum + vat, 0);
  expect(Number(ledger!.bani) / 100 + paid).toBe(total);
  // The first return not filed closes the chain.
  const last = summaryOf(await books.confirmed(next(filed.at(-1)!)));
  expect(last.balances.R41_2 - last.balances.R42_2).toBe(
    (declares.get(next(filed.at(-1)!)) ?? 0) + (balance < 0 ? balance : owed),
  );
  return outside.size;
}

/** The histories run: `VAT_HISTORIES=100-200` runs more. In 13, 19 and 20 a month to recover
 * comes after an unpaid one, and what is left is paid. */
const [from, to] = (process.env.VAT_HISTORIES ?? '0-0').split('-').map(Number) as [number, number];
const seeds = from
  ? Array.from({ length: to - from + 1 }, (_, n) => from + n)
  : [1, 2, 3, 6, 13, 19, 20];
for (const seed of seeds)
  test(`history ${seed}${seed % 2 ? '' : ', VAT on collection'}`, async () => {
    const cash = seed % 2 === 0;
    const books = await regularizationBooks(cash, accepts, { clock: () => Date.UTC(2026, 11, 20) });
    open.push(books);
    await history(books, cash, seed);
  });
