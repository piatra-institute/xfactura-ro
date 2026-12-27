// Rd. 38 and 41 of a D300 through months of returns, beside a model kept by hand: what the return
// before left to pay less what was paid of it, or what it left to recover.
import { sql } from 'drizzle-orm';
import { afterAll, describe, expect, test } from 'bun:test';
import type { DeclarationValidator } from '../../source/engine/adapters/declaration-validator';
import type { ActionView } from '../../source/engine/kernel/actions';
import type { ProposalView } from '../../source/engine/kernel/views';
import { owedByReturns } from '../../source/engine/kernel/outside-vat';
import { loadState } from '../../source/engine/kernel/state';
import { vatBalance } from '../../source/engine/kernel/vat-balance';
import {
  openingVat,
  standingVatReturns,
  type VatReturnSummary,
} from '../../source/engine/kernel/vat-returns';
import { camt, camtEntry, iban } from './fixtures/bank';
import { invoiceXml } from './fixtures/invoice';
import { pdfDocument, show } from './fixtures/pdf';
import { cui, vatBooks } from './fixtures/vat-carry';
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

type Options = NonNullable<Parameters<typeof regularizationBooks>[2]>;
const start = async (options: Options = {}) => {
  const books = await regularizationBooks(false, accepts, {
    clock: () => Date.UTC(2026, 11, 20),
    ...options,
  });
  open.push(books);
  await books.fact('tax.facilities', 'none', '2026-01-01');
  return books;
};

const lastDay = (month: number, year = 2026) =>
  new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10);

/** Books an operation that rests on people's answers. */
const citing = async (
  { s }: Pick<RegularizationBooks, 's'>,
  treatment: string,
  input: object,
  answers: string[],
) => {
  const proposal = await s.invoke<ProposalView>(s.owner, 'proposals.propose', {
    treatment,
    input,
    basis: { answers },
  });
  return s.post(await s.approve(proposal));
};

/** Pays VAT to the state in a month, by a bank statement of its own: the payment's entry, and what
 * books it again once reversed. */
const payer = (books: Pick<RegularizationBooks, 's' | 'post' | 'authority'>, year = 2026) => {
  let bank = 50000;
  return async (amount: number, month: number, day = '27', cites?: string[], to = 'vat') => {
    const { s } = books;
    const mm = String(month).padStart(2, '0');
    const date = `${year}-${mm}-${day}`;
    const { id } = await s.invoke<{ id: string }>(s.owner, 'evidence.record', {
      filename: `extras-${mm}.xml`,
      mediaType: 'application/xml',
      base64: Buffer.from(
        camt({
          opening: bank.toFixed(2),
          closing: (bank - amount).toFixed(2),
          from: `${year}-${mm}-01`,
          to: lastDay(month, year),
          entries: camtEntry({
            amount: amount.toFixed(2),
            bankRef: `TVA-${mm}`,
            date,
            text: 'TVA',
          }),
        }),
      ).toString('base64'),
    });
    bank -= amount;
    await s.invoke(s.owner, 'bank.import', { evidenceId: id, financialYearId: s.year.id });
    const movements = await s.list<{ id: string; bookingDate: string }>(s.owner, 'bank.movements');
    const input = {
      movementId: movements.find((item) => item.bookingDate === date)!.id,
      authorityId: books.authority.id,
      to,
    };
    const book = () => books.post('tax.pay', input);
    const entryId = (await (cites ? citing(books, 'tax.pay', input, cites) : book())).entry!.id;
    return { book, entryId, date };
  };
};
const settle = (books: RegularizationBooks, period: string, date: string, extra = {}) =>
  books.post('vat.settle', {
    period,
    date,
    authorityId: books.authority.id,
    evidenceId: books.evidenceId,
    ...extra,
  });

/** Closes a month, a person answering each finding that is not about the VAT. */
const close = async (books: RegularizationBooks, month: string) => {
  const { s } = books;
  const request = await s.close(month);
  const { findings } = request.preview as { findings: { code: string; severity?: string }[] };
  for (const { code } of findings.filter((item) => item.severity === 'block'))
    await s.confirm(month, code, 'Verificat pentru această lună de contabil.');
  await s.closeApproved(month);
};

/** Books a decision on VAT, communicated that day: a difference of VAT, or interest. */
const decide = async (
  books: RegularizationBooks,
  kind: 'principal' | 'interest',
  amount: number,
  date: string,
) => {
  const { s } = books;
  const figure = amount.toFixed(2);
  const day = date.split('-').reverse().join('.');
  const line = {
    kind,
    obligation: 'vat',
    period: '2025-12',
    label: 'TVA stabilita',
    amount: figure,
    ...(kind === 'interest' ? { base: '10000.00', days: 20 } : {}),
  };
  const texts = [
    'DECIZIE',
    `Nr. ${date}-${kind} din ${day} comunicata la ${day}`,
    `CUI: ${cui}`,
    `${line.label}: ${figure.replace('.', ',')}`,
    `Total: ${figure.replace('.', ',')}`,
  ];
  const { id: evidenceId } = await s.invoke<{ id: string }>(s.owner, 'evidence.record', {
    filename: `decizie-${date}-${kind}.pdf`,
    mediaType: 'application/pdf',
    base64: Buffer.from(
      pdfDocument([{ content: texts.map((text, n) => show(72, 780 - n * 20, text)).join('\n') }]),
    ).toString('base64'),
  });
  const { id } = await s.invoke<{ id: string }>(s.owner, 'documents.record', {
    evidenceId,
    kind: 'tax.decision',
    body: {
      decision: kind === 'interest' ? 'accessories' : 'assessment',
      title: 'Decizie',
      issuer: { name: 'AJFP Galați' },
      taxpayer: { name: 'Pilot SRL', taxId: cui },
      number: `${date}-${kind}`,
      issueDate: date,
      communicatedOn: date,
      lines: [line],
      totals: { amount: figure },
    },
  });
  const posted = await books.post('tax.decision', {
    documentId: id,
    authorityId: books.authority.id,
    ...(kind === 'principal' ? { accounts: [{ line: 0, account: '6588' }] } : {}),
  });
  return { documentId: id, ...posted };
};
/** A decision that offsets a sum paid in excess against the micro tax, as recorded. */
const offsetDecision = async (books: RegularizationBooks, amount: number, date: string) => {
  const { s } = books;
  const figure = amount.toFixed(2);
  const day = date.split('-').reverse().join('.');
  const texts = [
    'DECIZIE',
    `Nr. 90 din ${day} comunicata la ${day}`,
    `CUI: ${cui}`,
    `Compensat: ${figure.replace('.', ',')}`,
  ];
  const { id: evidenceId } = await s.invoke<{ id: string }>(s.owner, 'evidence.record', {
    filename: 'decizie-compensare.pdf',
    mediaType: 'application/pdf',
    base64: Buffer.from(
      pdfDocument([{ content: texts.map((text, n) => show(72, 780 - n * 20, text)).join('\n') }]),
    ).toString('base64'),
  });
  const { id } = await s.invoke<{ id: string }>(s.owner, 'documents.record', {
    evidenceId,
    kind: 'tax.decision',
    body: {
      decision: 'offset',
      title: 'Decizie privind compensarea obligațiilor fiscale',
      issuer: { name: 'AJFP Galați' },
      taxpayer: { name: 'Pilot SRL', taxId: cui },
      number: '90',
      issueDate: date,
      communicatedOn: date,
      lines: [
        {
          kind: 'offset',
          obligation: 'micro',
          label: 'Compensat',
          amount: figure,
          source: { kind: 'overpayment', period: null },
        },
      ],
      totals: { amount: figure },
    },
  });
  return id;
};
/** What a person says of a decision: whether it is outstanding. */
const standingOf = async (books: RegularizationBooks, documentId: string, value: object) => {
  const { s } = books;
  const { id } = await s.invoke<{ id: string }>(s.owner, 'questions.ask', {
    kind: 'vat.decision',
    subject: { kind: 'document', id: documentId },
  });
  await s.invoke(s.reviewer, 'questions.answer', { questionId: id, value });
  return id;
};
/** Books a service from another Member State by a buyer not registered: VAT of a D301. */
const special = async (books: RegularizationBooks, number: string, date: string, vat: number) => {
  const { id } = await books.document('purchase', number, date, {
    country: 'DE',
    counterparty: 'DE123456789',
    category: 'AE',
    rate: '0',
    net: (vat / 0.21).toFixed(2),
    tax: '0.00',
    gross: (vat / 0.21).toFixed(2),
  });
  await books.post('invoices.crossBorder', {
    documentId: id,
    account: '628',
    supply: 'services_general_rule',
    deduction: 'none',
    authorityId: books.authority.id,
  });
};
/** The note a refusal gives, written on a day. */
const written = (books: RegularizationBooks, input: object, date: string, reference = 'NC-4482') =>
  books.post('ledger.general', {
    ...input,
    date,
    reference,
    description: 'Plata de TVA pusă pe datoria pe care a stins-o',
    evidenceId: books.evidenceId,
  });
const openItem = async (books: RegularizationBooks, account: string) =>
  (await books.s.list<{ id: string; account: string }>(books.s.owner, 'openItems.list')).find(
    (item) => item.account === account,
  )!.id;
const openingEntry = async (books: RegularizationBooks) =>
  (
    await books.s.db.write((tx) =>
      tx.all<{ id: string }>(sql`select id from acc_entries order by seq limit 1`),
    )
  )[0]!.id;
/** Corrects the opening: VAT owed for December that it had left out. */
const missedDebt = async (books: RegularizationBooks, amount: number) => {
  await books.post('ledger.reverse', {
    entryId: await openingEntry(books),
    date: '2026-01-01',
    method: 'red',
    reason: 'TVA din decembrie lipsea din deschidere',
    evidenceId: books.evidenceId,
  });
  return books.opening(
    [
      { account: '5121', side: 'D', amount: '50000.00' },
      { account: '4423', side: 'C', amount: amount.toFixed(2), newItem: 'vat' },
      { account: '1012', side: 'C', amount: (50000 - amount).toFixed(2) },
    ],
    { newItems: [{ ref: 'vat', partyId: books.authority.id, dueDate: '2026-01-26' }] },
  );
};
/** Itemizes an amount of the opening. */
const itemize = async (books: RegularizationBooks, account: string, row: object) =>
  books.post('tax.opening', {
    date: '2026-01-01',
    evidenceId: books.evidenceId,
    openingEntryId: await openingEntry(books),
    round: 1,
    items: [{ openItem: await openItem(books, account), rows: [row] }],
  });

/** Has ANAF reject a period's return, and opens the period again. */
const rejected = async (books: RegularizationBooks, period: string, extra = {}) => {
  const { id } = await books.confirmed(period, extra);
  await books.authorize(id);
  await books.step(id, ...books.filing, 'rejected');
  return id;
};
const reopened = async (books: RegularizationBooks, artifactId: string) => {
  const { s } = books;
  const view = await s.invoke<ActionView>(s.owner, 'declarations.reopen.request', {
    artifactId,
    reason: 'Decont respins de ANAF, se depune din nou',
  });
  await s.invoke(s.reviewer, 'actions.approve', { id: view.id, previewHash: view.previewHash });
  await s.invoke(s.reviewer, 'actions.execute', { id: view.id });
};

/** What decisions, or the VAT of a D301, left unpaid on 4423, in lei. */
const openDecisions = async (books: RegularizationBooks, treatment = 'tax.decision') =>
  (
    await books.s.db.write((tx) =>
      tx.all<{ lei: number }>(sql`
        select coalesce(sum(case l.side when 'C' then l.bani else -l.bani end), 0) / 100.0 as lei
        from acc_open_items o
        join acc_lines l on l.company_id = o.company_id and l.open_item_id = o.id
        join acc_entries e on e.id = o.origin_entry_id
        join acc_proposals p on p.id = e.proposal_id
        where o.control_account like '4423%' and p.treatment_id = ${treatment}`),
    )
  )[0]!.lei;

const suspension = (books: RegularizationBooks, day: string, until?: string) => ({
  outstanding: false,
  ground: 'suspended',
  from: day,
  ...(until ? { until } : {}),
  evidenceId: books.evidenceId,
  reason: 'Executarea deciziei este suspendată de instanță.',
});

interface Step {
  /** The period's own VAT: to pay, or negative to recover. */
  net: number;
  /** Paid, before its return is prepared, of the balance the return before it left. */
  pay?: number | 'all' | 'half';
  /** Paid above it. */
  over?: number;
  /** Its last month closed, once its return is settled. */
  close?: boolean;
  refund?: boolean;
  /** Set by a decision of the month: VAT, and interest on VAT. */
  assess?: number;
  interest?: number;
  /** The month's decision is suspended by a court, until the end of a later month (its index). */
  suspended?: number;
  /** VAT of a D301 of the days before the registration, booked in the month, unpaid. */
  special?: number;
  /** The decisions booked after the month's payment, not before it. */
  decideLate?: boolean;
  /** Settled with VAT carried forward offset, without it, only once the next return asks or, VAT to
   * recover, after the next return, which asks nothing. */
  settle?: 'offset' | 'plain' | 'late' | 'after';
  /** Before its return is filed, the next one is asked for: after ANAF rejected it, or with none,
   * the month settled by then or not. */
  waits?: { for: 'rejected' | 'unfiled'; settled: boolean };
  /** Its return filed outside xFactura, on the first day after the month. */
  outside?: boolean;
  /** ANAF pays, before this month's return, the refunds asked for in settled months. */
  refunded?: boolean;
}

interface OpenVat {
  id: string;
  account: string;
  balance: string;
  position: { origin: { date: string } };
}
/** What the books hold open on an account, the earliest first, and its sum in lei, positive as it
 * is owed. */
const openOn = async (books: RegularizationBooks, account: string) =>
  (await books.s.list<OpenVat>(books.s.owner, 'openItems.list'))
    .filter((item) => item.account === account && Number(item.balance) !== 0)
    .sort((a, b) => (a.position.origin.date < b.position.origin.date ? -1 : 1));
const heldOn = async (books: RegularizationBooks, account: string) =>
  (await openOn(books, account)).reduce((sum, item) => sum - Number(item.balance), 0);

/** The months the random companies went through, and those whose return was refused, with why. */
const tally = {
  months: 0,
  outside: 0,
  settledAfter: 0,
  refunded: 0,
  /** Returns asked for while the one before was rejected or not filed: refused, or with nothing to
   * carry. */
  waited: 0,
  nothing: 0,
  /** Returns that left a decision out, and those that took one back. */
  leftOut: 0,
  back: 0,
  /** D301s booked. */
  special: 0,
  refused: new Map<string, number>(),
};
const refusedFor = (why: string) => tally.refused.set(why, (tally.refused.get(why) ?? 0) + 1);

/** `missed`: VAT of December paid in January and left out of the opening, which is corrected once
 * January's return is filed; the payment is then booked again, or placed by a note. */
/** `registered`: registered for VAT from February, so its first return is February's. */
type Played = Options & { missed?: { amount: number; again: boolean }; registered?: boolean };
/** A return in three waits: rejected first, or asked for by the next one before it is filed. */
const waiting = (step: Step, roll: () => number) => {
  if (roll() < 0.35)
    step.waits = { for: roll() < 0.5 ? 'rejected' : 'unfiled', settled: roll() < 0.5 };
};
async function play(steps: Step[], { missed, registered, ...options }: Played = {}) {
  // The last quarter's return is filed in January.
  const books = await start({ clock: () => Date.UTC(2027, 0, 20), ...options });
  if (registered) {
    await books.fact('vat.status', 'non_vat', '2026-01-01');
    await books.fact('vat.eu', 'special', '2026-01-01');
    await books.fact('vat.status', 'normal_vat', '2026-02-01');
  }
  /** The decisions not outstanding: the answer about each, its sum and the month it ends in. */
  const suspended: {
    id: string;
    documentId: string;
    since: string;
    amount: number;
    ends: number;
  }[] = [];
  const asideAt = (n: number) =>
    suspended.reduce((sum, item) => sum + (item.ends > n ? item.amount : 0), 0);
  const pay = payer(books);
  const early = missed ? await pay(missed.amount, 1, '26') : null;
  if (options.opening?.account === '4482')
    await itemize(books, '4482', {
      kind: 'undistributed',
      type: 'vat',
      amount: options.opening.amount.toFixed(2),
    });
  const length = options.quarterly ? 3 : 1;
  let owed = options.opening?.account === '4423' ? options.opening.amount : 0;
  let negative = options.opening?.account === '4424' ? options.opening.amount : 0;
  const got: number[][] = [];
  const wanted: number[][] = [];
  let credit = options.opening?.account === '4482' ? options.opening.amount : 0;
  let interest = 0;
  // Asked back and not paid yet, once its month is settled.
  let claim = 0;
  // A refund is in no statement here, so its month cannot be closed after it.
  let unstated = false;
  const pending: { period: string; asked: number }[] = [];
  let closed = 0;
  for (const [n, step] of steps.entries()) {
    if (registered && n === 0) continue;
    const month = (n + 1) * length;
    const mm = String(month).padStart(2, '0');
    const period = options.quarterly ? `2026-Q${n + 1}` : `2026-${mm}`;
    const due = Math.max(owed - credit, 0);
    const paid =
      (step.pay === 'all' ? due : step.pay === 'half' ? Math.floor(due / 2) : (step.pay ?? 0)) +
      (step.over ?? 0);
    const decisions = async (day: string) => {
      if (step.assess) {
        const { documentId } = await decide(books, 'principal', step.assess, `2026-${mm}-${day}`);
        if (step.suspended) {
          const id = await standingOf(books, documentId, suspension(books, `2026-${mm}-${day}`));
          suspended.push({
            id,
            documentId,
            since: `2026-${mm}-${day}`,
            amount: step.assess,
            ends: step.suspended,
          });
        }
      }
      if (step.interest) await decide(books, 'interest', step.interest, `2026-${mm}-${day}`);
    };
    if (!step.decideLate) await decisions('05');
    if (step.special) await special(books, `DE-${n}`, '2026-01-15', step.special);
    const specialOpen = await openDecisions(books, 'invoices.crossBorder');
    if (paid > 0)
      await pay(paid, month, '27', suspended.length ? suspended.map(({ id }) => id) : undefined);
    const toSpecial = specialOpen - (await openDecisions(books, 'invoices.crossBorder'));
    if (step.decideLate) await decisions('28');
    // Of a payment, what the books put on the interest is no VAT.
    interest += step.interest ?? 0;
    const toInterest = interest - (await heldOn(books, '4481'));
    interest -= toInterest;
    // Outstanding again: on the return of the month it ends in.
    let back = 0;
    for (const item of suspended.filter(({ ends }) => ends === n)) {
      await standingOf(books, item.documentId, suspension(books, item.since, `2026-${mm}-28`));
      back += item.amount;
    }
    let left =
      owed +
      (step.suspended ? 0 : (step.assess ?? 0)) +
      back -
      credit -
      paid +
      toInterest +
      toSpecial;
    if (step.refunded && claim > 0) {
      let rest = claim;
      const lines: object[] = [{ account: '5121', side: 'D', amount: claim.toFixed(2) }];
      for (const item of await openOn(books, '4424')) {
        const part = Math.min(rest, Number(item.balance));
        if (part <= 0) continue;
        lines.push({ account: '4424', side: 'C', amount: part.toFixed(2), openItem: item.id });
        rest -= part;
      }
      expect(rest).toBe(0);
      await written(books, { purpose: 'general', lines }, `2026-${mm}-28`, `R-${mm}`);
      claim = 0;
      unstated = true;
      tally.refunded++;
    }
    if (step.net) {
      const vat = Math.abs(step.net);
      const net = Math.round((vat * 100) / 0.21) / 100;
      await books.invoice(step.net > 0 ? 'sale' : 'purchase', `S${n}`, `2026-${mm}-10`, {
        net: net.toFixed(2),
        tax: vat.toFixed(2),
        gross: (net + vat).toFixed(2),
      });
    }
    // A decision outstanding again may leave no balance to ask back.
    const refund = (step.refund ?? false) && Math.max(left, 0) - negative + step.net < -5000;
    const extra = {
      refundRequested: refund,
      ...(n === 0 && options.opening
        ? options.opening.account === '4423'
          ? { previous: { unpaid: Math.max(left, 0) } }
          : options.opening.account === '4424'
            ? { previous: { negative } }
            : {}
        : {}),
    };
    tally.months++;
    if (asideAt(n)) tally.leftOut++;
    if (back) tally.back++;
    if (step.special) tally.special++;
    if (steps[n - 1]?.settle === 'late') {
      // Nothing says what was paid of a period not settled: its refusal names the settlement.
      const [problem, ...others] = await books.problems(period, extra);
      expect([problem?.code, others]).toEqual(['PREVIOUS_UNSETTLED', []]);
      refusedFor('a month not settled');
      const { input } = problem!.details as unknown as { input: { period: string } };
      await settle(books, input.period, `2026-${mm}-28`, input);
    }
    // Money above the VAT beside a decision or interest: the note of the refusal places it.
    const owes = async () =>
      (await heldOn(books, '4481')) +
      (await openDecisions(books)) +
      (await openDecisions(books, 'invoices.crossBorder')) -
      asideAt(n);
    const refusal = (await books.problems(period, extra)).find(
      ({ code }) => code === 'VAT_PAYMENT_UNPLACED',
    );
    if (refusal) {
      // It was right to ask: there is money, and a debt it may have paid.
      const money = (await heldOn(books, '4482')) < 0 ? 'on 4482' : 'on the VAT of a month';
      expect([period, left < 0 || money === 'on 4482', (await owes()) > 0]).toEqual([
        period,
        true,
        true,
      ]);
      refusedFor(`money ${money} beside a decision, interest or a D301`);
      const before = await openDecisions(books, 'invoices.crossBorder');
      const { input } = refusal.details as unknown as {
        input: { lines: { account: string; side: string; amount: string }[] };
      };
      await written(books, input, `2026-${mm}-28`, `NC-${mm}`);
      const placed = input.lines
        .filter(({ account }) => account === '4481')
        .reduce((sum, { amount }) => sum + Number(amount), 0);
      interest -= placed;
      left += placed + before - (await openDecisions(books, 'invoices.crossBorder'));
    }
    owed = Math.max(left, 0);
    credit = Math.max(-left, 0);
    // No return passes with money above the VAT beside interest still owed.
    expect([period, Math.min(credit, interest)]).toEqual([period, 0]);
    const balance = owed - negative + step.net;
    const [payable, recover] = [Math.max(balance, 0), Math.max(-balance, 0)];
    const settles = step.net !== 0 && step.settle !== 'late' && step.settle !== 'after';
    let settledEarly = false;
    if (step.outside) {
      await books.filedOutside(period, {
        payable,
        negative: recover,
        refundRequested: refund,
        booksComplete: true,
        submittedOn: new Date(Date.UTC(2026, month, 1)).toISOString().slice(0, 10),
      });
      tally.outside++;
    } else {
      if (step.waits && month + length <= 12) {
        const { for: why, settled } = step.waits;
        const id = why === 'rejected' ? await rejected(books, period, extra) : null;
        if (settled && settles) {
          await settle(
            books,
            period,
            lastDay(month),
            step.settle === 'plain' ? {} : { offsetCarried: true },
          );
          settledEarly = true;
        }
        const next = options.quarterly
          ? `2026-Q${n + 2}`
          : `2026-${String(month + 1).padStart(2, '0')}`;
        const problems = await books.problems(next);
        if (problems.length) refusedFor(`the next one: ${problems[0]!.code}`);
        else {
          const { uncarried } = summaryOf(await books.prepare('D300', next)) as VatReturnSummary;
          const exact = !credit && !(await openDecisions(books));
          if (uncarried) {
            tally.waited++;
            if (exact)
              expect([period, Number(uncarried.amount)]).toEqual([period, payable - recover]);
          } else {
            tally.nothing++;
            expect([period, step.net, exact ? balance : 0]).toEqual([period, 0, 0]);
          }
        }
        if (id) await reopened(books, id);
      }
      const { rows, balances, ...summary } = summaryOf(
        await books.accepted(period, extra),
      ) as ReturnType<typeof summaryOf> & VatReturnSummary;
      // The accounts agree with every return, but for money paid ahead that they hold on VAT the
      // returns had already taken off a balance to recover.
      const apart = Number(summary.balanceDifference?.difference ?? 0);
      expect([period, apart >= 0 && apart <= credit]).toEqual([period, true]);
      got.push([
        (rows.R35_2 ?? 0) + (rows.R36_2 ?? 0),
        rows.R38_2 ?? 0,
        balances.R41_2,
        balances.R42_2,
      ]);
      wanted.push([owed, negative, payable, recover]);
    }
    owed = payable;
    negative = refund ? 0 : recover;
    // Settled only now, a month after its return.
    for (const { period: waits, asked } of pending.splice(0)) {
      claim += asked;
      await settle(books, waits, lastDay(month - length), { offsetCarried: true });
      tally.settledAfter++;
    }
    const asked = refund ? recover : 0;
    if (step.settle === 'after') pending.push({ period, asked });
    else claim += asked;
    if (settles && !settledEarly)
      await settle(
        books,
        period,
        lastDay(month),
        step.settle === 'plain' ? {} : { offsetCarried: true },
      );
    if (n === 0 && missed) {
      await missedDebt(books, missed.amount);
      if (missed.again) {
        await books.post('ledger.reverse', {
          entryId: early!.entryId,
          date: '2026-01-26',
          method: 'red',
          reason: 'Plata era pentru TVA din decembrie',
          evidenceId: books.evidenceId,
        });
        await early!.book();
      } else {
        const amount = missed.amount.toFixed(2);
        const debt = (
          await books.s.list<{ id: string; account: string; date: string }>(
            books.s.owner,
            'openItems.list',
          )
        ).filter(({ account }) => account === '4423');
        const opened = (
          await books.s.db.write((tx) =>
            tx.all<{ id: string }>(sql`select o.id from acc_open_items o
              join acc_entries e on e.id = o.origin_entry_id
              where o.control_account = '4423' and e.date = '2026-01-01'`),
          )
        )[0]!.id;
        expect(debt.map(({ id }) => id)).toContain(opened);
        await written(
          books,
          {
            purpose: 'general',
            lines: [
              { account: '4423', side: 'D', amount, openItem: opened },
              { account: '4482', side: 'C', amount, openItem: await openItem(books, '4482') },
            ],
          },
          '2026-01-31',
        );
      }
    }
    // A month closes after the ones before it.
    if (step.close && !unstated && step.settle !== 'late' && month < 12)
      while (closed < month) await close(books, `2026-${String(++closed).padStart(2, '0')}`);
  }
  expect(got).toEqual(wanted);
}

describe('rd. 38 is what is left of the return before', () => {
  const due = { opening: { account: '4423', amount: 900 } } as const;
  const cases: [string, Step[], Played?][] = [
    [
      'a decision unpaid for three returns, then all paid',
      [{ net: 1000 }, { net: 0, assess: 500 }, { net: 0 }, { net: 200 }, { net: 0, pay: 'all' }],
    ],
    [
      'a decision paid after the return that declared it',
      [
        { net: 1000 },
        { net: 0, pay: 'all', assess: 500 },
        { net: 0, pay: 'all' },
        { net: 100 },
        { net: 0, pay: 'half' },
      ],
    ],
    [
      'a decision taken by VAT to recover, then what is left paid',
      [{ net: 0, assess: 500 }, { net: -800 }, { net: 1000 }, { net: 0, pay: 'all' }, { net: 50 }],
    ],
    [
      'a decision taken in part by VAT to recover',
      [
        { net: 700, assess: 500 },
        { net: -900 },
        { net: 0, pay: 'half' },
        { net: 300, assess: 90 },
        { net: 10, pay: 'all' },
        { net: 20 },
      ],
    ],
    [
      'a decision refunded away',
      [{ net: 0, assess: 500 }, { net: -7000, refund: true }, { net: 300 }, { net: 1, pay: 'all' }],
    ],
    [
      'a decision taken by VAT to recover, paid, then another decision',
      [
        { net: 0, assess: 500 },
        { net: -800 },
        { net: 1000 },
        { net: 0, pay: 'all' },
        { net: 0, assess: 400 },
        { net: 0 },
      ],
    ],
    [
      'money paid ahead on a debt a return had recovered covers a later decision',
      [{ net: 1000 }, { net: -1500 }, { net: 0, over: 300 }, { net: 0, assess: 200 }, { net: 0 }],
    ],
    [
      'a decision booked after its payment',
      [
        { net: 1000 },
        { net: 200, pay: 'all', over: 500 },
        { net: 100, assess: 500 },
        { net: 1, pay: 'all' },
      ],
    ],
    [
      'interest paid before its decision, and with VAT',
      [
        { net: 1000 },
        { net: 200, pay: 'all', over: 40 },
        { net: 100, interest: 40 },
        { net: 10, pay: 'all', over: 60, interest: 60 },
        { net: 5 },
      ],
    ],
    [
      'VAT paid ahead, from the opening',
      [{ net: 100 }, { net: 200 }, { net: 0 }, { net: 10, pay: 'all' }],
      { opening: { account: '4482', amount: 150 } },
    ],
    [
      'the opening corrected later, the payment booked again',
      [{ net: 1000 }, { net: 200 }, { net: 0, pay: 'all' }, { net: 10 }],
      { missed: { amount: 500, again: true } },
    ],
    [
      'the opening corrected later, the payment placed by a note',
      [{ net: 1000 }, { net: 200 }, { net: 0, pay: 'half' }, { net: 10 }],
      { missed: { amount: 500, again: false } },
    ],
    [
      'a refund takes the debt before it',
      [{ net: 1000 }, { net: -7000, refund: true }, { net: 200 }, { net: 300, pay: 'all' }],
    ],
    [
      'after the refund, the rest is paid',
      [
        { net: 1000 },
        { net: -7000, refund: true },
        { net: 200 },
        { net: 300 },
        { net: 100, pay: 'all' },
      ],
    ],
    [
      'a debt, VAT carried forward, then its refund',
      [
        { net: 1000 },
        { net: -3000 },
        { net: -5000, refund: true },
        { net: 200 },
        { net: 9, pay: 'all' },
      ],
    ],
    [
      'an opening not itemized, recovered, then paid',
      [{ net: -400 }, { net: 300, pay: 500 }, { net: 1 }],
      due,
    ],
    [
      'an opening not itemized, paid in part',
      [{ net: -400 }, { net: 300, pay: 250 }, { net: 1, pay: 'half' }],
      due,
    ],
    [
      'an opening not itemized, refunded',
      [{ net: -7000, refund: true }, { net: 200 }, { net: 1, pay: 'all' }],
      due,
    ],
    [
      'VAT to recover not itemized',
      [{ net: 300 }, { net: 900 }, { net: 10, pay: 'half' }],
      { opening: { account: '4424', amount: 800 } },
    ],
    [
      'periods settled only when the next return asks',
      [{ net: 1000, settle: 'late' }, { net: 200, pay: 600, settle: 'late' }, { net: 100 }],
    ],
    [
      'quarters',
      [
        { net: 1000, settle: 'late' },
        { net: -400 },
        { net: 300, pay: 'half' },
        { net: 1, pay: 'all' },
      ],
      { quarterly: true },
    ],
    [
      'quarters with a refund',
      [{ net: 1000 }, { net: -7000, refund: true }, { net: 200 }, { net: 300, pay: 'all' }],
      { quarterly: true },
    ],
  ];
  for (const [name, steps, options] of cases) test(name, () => play(steps, options));

  test('a payment above the balance goes to the next one, the months closed or not', async () => {
    for (const shut of [false, true])
      await play([
        { net: 1000, close: shut },
        { net: 200, pay: 1000, over: 150, close: shut },
        { net: 0 },
        { net: 10, over: 50 },
      ]);
  });

  test('a payment booked before the settlement counts, whatever its size', async () => {
    for (const pay of [1000, 600, 4])
      await play([{ net: 1000, settle: 'late' }, { net: 200, pay }, { net: 100 }]);
  });

  test('an opening paid whole before the first return is in none', async () => {
    await play(
      [
        { net: 100, pay: 'all' },
        { net: 300, pay: 'all' },
      ],
      due,
    );
  });
});

const random = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
/** `VAT_COMPANIES=1-60` runs more. */
const [first, last] = (process.env.VAT_COMPANIES ?? '1-6').split('-').map(Number) as [
  number,
  number,
];
for (let seed = first; seed <= last; seed++)
  test(`random company ${seed}`, async () => {
    const roll = random(seed * 6151);
    const quarterly = seed % 3 === 0;
    const steps: Step[] = [];
    let owed = 0;
    let recover = 0;
    const opening =
      roll() < 0.5
        ? {
            account: roll() < 0.6 ? ('4423' as const) : ('4424' as const),
            amount: 1 + Math.floor(roll() * 2000),
          }
        : undefined;
    if (opening)
      [owed, recover] = opening.account === '4423' ? [opening.amount, 0] : [0, opening.amount];
    for (let n = 0; n < (quarterly ? 4 : 8); n++) {
      const pay = (['all', 'half', 0, 0] as const)[Math.floor(roll() * 4)]!;
      const net = Math.round((roll() - 0.45) * (roll() < 0.2 ? 30000 : 2000));
      // An opening paid in part, or before the first return, is what `previous` is stated without.
      const left = owed - (pay === 'all' ? owed : pay === 'half' ? Math.floor(owed / 2) : 0);
      const balance = left - recover + net;
      const refund = balance < -5000 && roll() < 0.7;
      const late = balance > 0 && net > 0 && left === 0 && recover === 0 && roll() < 0.4;
      const over = n > 0 && roll() < 0.25 ? 1 + Math.floor(roll() * 900) : 0;
      const after = !late && net < 0 && balance < 0 && roll() < 0.3;
      const settle = late ? 'late' : after ? 'after' : roll() < 0.3 ? 'plain' : 'offset';
      const outside = n > 0 && roll() < 0.2;
      const refunded = roll() < 0.5;
      // A month settled or paid back later stays open.
      steps.push({
        net,
        pay,
        over,
        refund,
        settle,
        outside,
        refunded,
        close: !after && roll() < 0.2,
      });
      owed = Math.max(balance, 0);
      recover = refund ? 0 : Math.max(-balance, 0);
    }
    const wait = random(seed * 104_651);
    for (const step of steps) waiting(step, wait);
    await play(steps, { quarterly, ...(opening ? { opening } : {}) });
  });

/** Companies with decisions, interest, money paid ahead and an opening corrected later:
 * `VAT_DECISIONS=1-100` runs more. */
const [from, to] = (process.env.VAT_DECISIONS ?? '1-6').split('-').map(Number) as [number, number];
for (let seed = from; seed <= to; seed++)
  test(`random company ${seed} with decisions`, async () => {
    const roll = random(seed * 7919);
    const quarterly = seed % 4 === 0;
    const some = (most: number) => 20 + Math.floor(roll() * most);
    const kind = Math.floor(roll() * 6);
    const missed =
      kind === 0 && !quarterly ? { amount: some(900), again: roll() < 0.5 } : undefined;
    const opening =
      kind === 1 || kind === 2 || kind === 3
        ? { account: (['4423', '4424', '4482'] as const)[kind - 1]!, amount: some(1500) }
        : undefined;
    const recovers = roll() < 0.5;
    const steps: Step[] = [];
    let owed = opening?.account === '4423' ? opening.amount : 0;
    let recover = opening?.account === '4424' ? opening.amount : 0;
    let credit = opening?.account === '4482' ? opening.amount : 0;
    for (let n = 0; n < (quarterly ? 4 : 7); n++) {
      const pay = (['all', 'all', 'half', 0] as const)[Math.floor(roll() * 4)]!;
      const net = recovers
        ? Math.round((roll() - 0.45) * (roll() < 0.2 ? 30000 : 2000))
        : Math.round(roll() * 1500);
      const assess = n > 0 && roll() < 0.35 ? some(900) : 0;
      const interest = n > 0 && !opening && roll() < 0.35 ? some(100) : 0;
      const over = n > 0 && pay === 'all' && roll() < 0.4 ? some(700) : 0;
      const due = Math.max(owed - credit, 0);
      const paid = (pay === 'all' ? due : pay === 'half' ? Math.floor(due / 2) : 0) + over;
      const left = owed + assess - credit - paid;
      credit = Math.max(-left, 0);
      const balance = Math.max(left, 0) - recover + net;
      const refund = balance < -5000 && roll() < 0.7;
      steps.push({
        net,
        pay,
        over,
        assess,
        interest,
        refund,
        decideLate: roll() < 0.5,
        settle: roll() < 0.3 ? 'plain' : 'offset',
        outside: n > 0 && !missed && roll() < 0.15,
        refunded: roll() < 0.5,
        close: roll() < 0.2 && !(missed && n === 0),
      });
      owed = Math.max(balance, 0);
      recover = refund ? 0 : Math.max(-balance, 0);
    }
    // Decisions suspended for a while or to the end, and VAT of a D301 of a company registered late.
    const turn = random(seed * 104_729);
    for (const [n, step] of steps.entries())
      if (step.assess && turn() < 0.5) step.suspended = n + 1 + Math.floor(turn() * steps.length);
    for (const [n, step] of steps.entries()) if (n > 0 || !missed) waiting(step, turn);
    const registered = !quarterly && !opening && !missed && turn() < 0.6;
    if (registered)
      for (const [n, step] of steps.entries()) {
        step.close = false;
        // Money before the first return pays no VAT of it: `PREVIOUS_PAID_EARLY` asks what it paid.
        if (n === 1) step.over = 0;
        if (n > 0 && turn() < 0.4) step.special = 21 * (1 + Math.floor(turn() * 30));
      }
    await play(steps, {
      quarterly,
      registered,
      ...(opening ? { opening } : {}),
      ...(missed ? { missed } : {}),
    });
  });

afterAll(() => {
  if (process.env.VAT_COMPANIES ?? process.env.VAT_DECISIONS)
    console.log('companies', { ...tally, refused: Object.fromEntries(tally.refused) });
});

describe('what the payments say of a return', () => {
  /** An entry 4423 = 4424 written by a person, on the items the two settlements opened. */
  const offset = async (books: RegularizationBooks, amount: string, date: string) => {
    const items = await books.s.list<{ id: string; account: string }>(
      books.s.owner,
      'openItems.list',
    );
    const item = (account: string) => items.find((row) => row.account === account)!.id;
    await books.post('ledger.general', {
      date,
      purpose: 'general',
      reference: 'NC-1',
      description: 'Compensarea TVA de plată cu TVA de recuperat',
      evidenceId: books.evidenceId,
      lines: [
        { account: '4423', side: 'D', amount, openItem: item('4423') },
        { account: '4424', side: 'C', amount, openItem: item('4424') },
      ],
    });
  };
  const january = { net: '10000.00', tax: '2100.00', gross: '12100.00' };

  test('VAT to recover set against a debt by hand is no payment: the return did it already', async () => {
    const books = await start();
    await books.invoice('sale', 'S1', '2026-01-10', january);
    await books.accepted('2026-01');
    await settle(books, '2026-01', '2026-01-31');
    await books.invoice('purchase', 'S2', '2026-02-10');
    expect(summaryOf(await books.accepted('2026-02')).balances.R41_2).toBe(1890);
    await settle(books, '2026-02', '2026-02-28');
    await offset(books, '210.00', '2026-02-28');
    expect(summaryOf(await books.prepare('D300', '2026-03')).rows.R35_2).toBe(1890);
  });

  test('a refund asked for and set against a later debt pays it', async () => {
    const books = await start();
    await books.invoice('purchase', 'S1', '2026-01-10', {
      net: '40000.00',
      tax: '8400.00',
      gross: '48400.00',
    });
    await books.accepted('2026-01', { refundRequested: true });
    await settle(books, '2026-01', '2026-01-31');
    await books.invoice('sale', 'S2', '2026-02-10', january);
    expect(summaryOf(await books.accepted('2026-02')).balances.R41_2).toBe(2100);
    await settle(books, '2026-02', '2026-02-28');
    await offset(books, '2100.00', '2026-03-05');
    expect(summaryOf(await books.prepare('D300', '2026-03')).rows.R35_2).toBeUndefined();
  });

  test('rd. 45 paid in whole lei leaves nothing, though the books hold less', async () => {
    const books = await start();
    const pay = payer(books);
    await books.invoice('sale', 'S1', '2026-01-10', {
      net: '1002.95',
      tax: '210.62',
      gross: '1213.57',
    });
    const { balances } = summaryOf(await books.accepted('2026-01'));
    expect(balances.R41_2).toBe(211);
    await settle(books, '2026-01', '2026-01-31');
    await pay(211, 2);
    expect(summaryOf(await books.prepare('D300', '2026-02')).rows.R35_2).toBeUndefined();
  });

  test('a correcting return prepared after later payments reads them, and the next one too', async () => {
    const books = await start();
    const pay = payer(books);
    const { s } = books;
    const act = async (operation: string, input: unknown) => {
      const view = await s.invoke<ActionView>(s.owner, operation, input);
      await s.invoke(s.reviewer, 'actions.approve', { id: view.id, previewHash: view.previewHash });
      await s.invoke(s.reviewer, 'actions.execute', { id: view.id });
    };
    const sale = (number: string, date: string, hundreds: number) =>
      books.invoice('sale', number, date, {
        net: `${hundreds * 100}.00`,
        tax: `${hundreds * 21}.00`,
        gross: `${hundreds * 121}.00`,
      });
    await sale('S1', '2026-01-10', 10);
    await books.accepted('2026-01');
    await settle(books, '2026-01', '2026-01-31');
    await sale('S2', '2026-02-10', 20);
    // Rd. 45 of February: 210 and its own 420.
    const wrong = await books.prepare('D300', '2026-02');
    expect(summaryOf(wrong).balances.R41_2).toBe(630);
    await books.authorize(wrong.id);
    await settle(books, '2026-02', '2026-02-28');
    await pay(630, 3);
    await act('declarations.reopen.request', { artifactId: wrong.id, reason: 'Lipsea o factură' });
    await sale('S3', '2026-02-12', 10);
    await settle(books, '2026-02', '2026-02-28', { round: 2 });
    const right = await s.invoke<Awaited<ReturnType<typeof books.prepare>>>(
      s.owner,
      'declarations.prepare',
      {
        kind: 'D300',
        period: '2026-02',
        supersedesId: wrong.id,
        options: {
          declarant: { lastName: 'Popescu', firstName: 'Ana', role: 'Administrator' },
          caen: '6201',
          bank: 'Banca Exemplu',
          account: iban,
          refundRequested: false,
        },
      },
    );
    const { rows, balances } = summaryOf(right);
    expect([rows.R35_2, balances.R41_2]).toEqual([undefined, 630]);
    await books.authorize(right.id);
    // Of its 630, the 420 paid ahead with January's 210 are paid: the late invoice's 210 are left.
    expect(summaryOf(await books.prepare('D300', '2026-03')).rows.R35_2).toBe(210);
  });
});

describe('payments the books cannot place by themselves', () => {
  const sale = (books: RegularizationBooks, month: string, vat: number) => {
    const net = Math.round((vat * 100) / 0.21) / 100;
    return books.invoice('sale', `S${month}`, `2026-${month}-10`, {
      net: net.toFixed(2),
      tax: vat.toFixed(2),
      gross: (net + vat).toFixed(2),
    });
  };
  /** A month's VAT to pay, its return accepted and settled. */
  const month = async (books: RegularizationBooks, mm: string, vat: number) => {
    await sale(books, mm, vat);
    const artifact = await books.accepted(`2026-${mm}`);
    await settle(books, `2026-${mm}`, lastDay(Number(mm)));
    return summaryOf(artifact).rows.R35_2;
  };
  const unpaid = async (books: RegularizationBooks, period: string, extra = {}) =>
    summaryOf(await books.prepare('D300', period, extra)).rows.R35_2;
  const reverse = (books: RegularizationBooks, entryId: string, date: string) =>
    books.post('ledger.reverse', {
      entryId,
      date,
      method: 'red',
      reason: 'Plata a fost înregistrată greșit',
      evidenceId: books.evidenceId,
    });
  type Details = {
    treatment: string;
    input: Record<string, unknown>;
    movements?: string[];
    reopen?: { operation: string; input: { month: string } };
  };
  const only = async (books: RegularizationBooks, period: string, code: string) => {
    const [problem, ...others] = await books.problems(period);
    expect([problem?.code, others]).toEqual([code, []]);
    return { message: problem!.message, details: problem!.details as unknown as Details };
  };
  const reopen = async (books: RegularizationBooks, of: string) => {
    const { s } = books;
    const view = await s.invoke<ActionView>(s.owner, 'periods.reopen.request', {
      month: of,
      reason: 'Se înregistrează din nou plata de TVA',
    });
    await s.invoke(s.reviewer, 'actions.approve', { id: view.id, previewHash: view.previewHash });
    await s.invoke(s.reviewer, 'actions.execute', { id: view.id });
  };

  test('1,150 paid of 1,000, both months closed: 50 of the next 200 are left', async () => {
    const books = await start();
    await month(books, '01', 1000);
    await payer(books)(1150, 2);
    expect(await month(books, '02', 200)).toBeUndefined();
    for (const mm of ['01', '02']) await close(books, `2026-${mm}`);
    expect(await unpaid(books, '2026-03')).toBe(50);
  });

  test('paid before January was settled, the months closed: February owes nothing', async () => {
    const books = await start();
    await sale(books, '01', 1000);
    await books.accepted('2026-01');
    await payer(books)(1000, 2);
    await settle(books, '2026-01', '2026-02-28');
    for (const mm of ['01', '02']) await close(books, `2026-${mm}`);
    expect(await unpaid(books, '2026-02')).toBeUndefined();
  });

  test('a payment reversed and not booked again refuses the return, until its movement is', async () => {
    const books = await start();
    await month(books, '01', 1000);
    const { entryId, book } = await payer(books)(1150, 2);
    await month(books, '02', 200);
    await reverse(books, entryId, '2026-02-28');
    // The month open, the movement is booked again as it is.
    const { message, details } = await only(books, '2026-03', 'PREVIOUS_PAYMENT_REVERSED');
    expect(details).toMatchObject({ treatment: 'tax.pay', input: { to: 'vat' } });
    expect(details.movements).toEqual([details.input.movementId as string]);
    expect(details.reopen).toBeUndefined();
    expect(message).not.toContain('473');
    const again = await book();
    expect(await unpaid(books, '2026-03')).toBe(50);
    // Closed, its month is opened again first, the last one closed before it.
    for (const mm of ['01', '02']) await close(books, `2026-${mm}`);
    await reverse(books, again.entry!.id, '2026-03-06');
    const closed = await only(books, '2026-03', 'PREVIOUS_PAYMENT_REVERSED');
    expect(closed.message).toContain('Luna plății este închisă: redeschideți luna februarie 2026');
    expect(closed.details.reopen).toEqual({
      operation: 'periods.reopen.request',
      input: { month: '2026-02' },
    });
    await reopen(books, '2026-02');
    await book();
    expect(await unpaid(books, '2026-03')).toBe(50);
    // Its storno stays in March: the two notes the message gives let February close again.
    expect(closed.message).toContain('5121 = 473 în februarie 2026');
    for (const [date, debit, credit] of [
      ['2026-02-28', '5121', '473'],
      ['2026-03-06', '473', '5121'],
    ] as const)
      await books.post('ledger.general', {
        date,
        purpose: 'general',
        reference: `NC-${date}`,
        description: 'Plata de TVA stornată în luna următoare',
        evidenceId: books.evidenceId,
        lines: [
          { account: debit, side: 'D', amount: '1150.00' },
          { account: credit, side: 'C', amount: '1150.00' },
        ],
      });
    await close(books, '2026-02');
    expect(await unpaid(books, '2026-03')).toBe(50);
  });

  test('500 of December paid in January, missing from the opening: a person places it', async () => {
    for (const shut of [false, true]) {
      const books = await start();
      const { entryId, book } = await payer(books)(500, 1, '26');
      await month(books, '01', 1000);
      if (shut) await close(books, '2026-01');
      const { message, details } = await only(books, '2026-02', 'PREVIOUS_PAID_EARLY');
      expect(message).toContain('o datorie de dinaintea preluării, care lipsește din deschidere');
      if (shut) {
        // The payment stays: a note in an open month settles January's debt with it.
        expect(details.treatment).toBe('ledger.general');
        await books.post('ledger.general', {
          ...details.input,
          date: '2026-02-28',
          reference: 'NC-2',
          description: 'TVA achitată din plata din ianuarie',
          evidenceId: books.evidenceId,
        });
      } else {
        expect(details).toEqual({ treatment: 'ledger.reverse', input: { entryId } });
        await reverse(books, entryId, '2026-01-31');
        await book();
      }
      expect(await unpaid(books, '2026-02')).toBe(500);
    }
  });

  test('a payment above the balance in a year since closed is still counted', async () => {
    const books = await vatBooks(2025, false, accepts);
    open.push(books);
    const { s } = books;
    const authority = await s.invoke<{ id: string }>(s.owner, 'parties.create', {
      kind: 'ro_public_institution',
      country: 'RO',
      name: 'ANAF',
    });
    await books.fact('tax.facilities', 'none');
    await books.opening([
      { account: '5121', side: 'D', amount: '50000.00' },
      { account: '1012', side: 'C', amount: '50000.00' },
    ]);
    const filed = async (mm: string) => {
      const { id } = await books.doc({
        direction: 'sale',
        number: `S${mm}`,
        date: `2025-${mm}-10`,
        note: undefined,
        net: '1000.00',
        tax: '210.00',
        gross: '1210.00',
      });
      await books.post('invoices.recognize', { documentId: id, account: '704' });
      const artifact = (await books.prepare('D300', `2025-${mm}`)) as Awaited<
        ReturnType<typeof books.prepare>
      > & { id: string };
      const view = await s.invoke<ActionView>(s.owner, 'declarations.authorize.request', {
        artifactId: artifact.id,
      });
      await s.invoke(s.reviewer, 'actions.approve', { id: view.id, previewHash: view.previewHash });
      await s.invoke(s.reviewer, 'actions.execute', { id: view.id });
      await books.post('vat.settle', {
        period: `2025-${mm}`,
        date: lastDay(Number(mm), 2025),
        authorityId: authority.id,
        evidenceId: books.evidenceId,
      });
      return summaryOf(artifact).balances.R41_2;
    };
    expect(await filed('11')).toBe(210);
    await payer({ ...books, authority }, 2025)(360, 12);
    expect(await filed('12')).toBe(210);
    await books.close2025({ bank: [{ account: '5121', currency: 'RON', balance: '49640.00' }] });
    expect(summaryOf(await books.prepare('D300', '2026-01')).rows.R35_2).toBe(60);
  });

  /** March's return filed and unsettled, then the quarterly period recorded from January. */
  const cut = async (books: RegularizationBooks, vat: number) => {
    const { s } = books;
    for (const mm of ['01', '02']) await books.accepted(`2026-${mm}`);
    await sale(books, '03', vat);
    await books.accepted('2026-03');
    await books.fact('vat.period', 'quarterly', '2026-01-01');
    const { details } = await only(books, '2026-Q2', 'D300_VAT_OUTSIDE');
    const { question } = details as unknown as { question: Record<string, unknown> };
    const { id } = await s.invoke<{ id: string }>(s.owner, 'questions.ask', question);
    await s.invoke(s.reviewer, 'questions.answer', {
      questionId: id,
      value: { value: 'separately' },
    });
  };

  test('a period the app cannot settle: what was paid of it is counted to the leu', async () => {
    for (const [vat, paid, left] of [
      [210, 210, undefined],
      [1000, 600, 400],
    ] as const) {
      const books = await start();
      await cut(books, vat);
      await payer(books)(paid, 4);
      const { rows, notices } = summaryOf(await books.prepare('D300', '2026-Q2'));
      expect(rows.R35_2).toBe(left);
      // The payment is in the books and the figure right: nothing to ask.
      expect(notices ?? []).toEqual([]);
    }
  });

  test('closed by hand and paid from the bank: the payment is counted', async () => {
    const books = await start();
    await cut(books, 1000);
    await books.post('ledger.general', {
      date: '2026-04-20',
      purpose: 'general',
      reference: 'NC-1',
      description: 'Închiderea TVA din martie',
      evidenceId: books.evidenceId,
      lines: [
        { account: '473', side: 'D', amount: '1000.00' },
        { account: '4423', side: 'C', amount: '1000.00', newItem: 'vat' },
      ],
      newItems: [{ ref: 'vat', partyId: books.authority.id, dueDate: '2026-04-27' }],
    });
    await payer(books)(600, 4);
    expect(await unpaid(books, '2026-Q2')).toBe(400);
  });

  test('paid in excess first, then closed by hand and settled with that excess: the payment is counted once', async () => {
    const books = await start();
    await cut(books, 1000);
    await payer(books)(600, 4);
    await books.post('ledger.general', {
      date: '2026-04-20',
      purpose: 'general',
      reference: 'NC-1',
      description: 'Închiderea TVA din martie',
      evidenceId: books.evidenceId,
      lines: [
        { account: '473', side: 'D', amount: '1000.00' },
        { account: '4423', side: 'C', amount: '1000.00', newItem: 'vat' },
      ],
      newItems: [{ ref: 'vat', partyId: books.authority.id, dueDate: '2026-04-27' }],
    });
    await books.post('tax.distribute', {
      authorityId: books.authority.id,
      date: '2026-04-30',
      excessOf: 'vat',
    });
    expect(await unpaid(books, '2026-Q2')).toBe(400);
  });

  test('paid by a note on 4482, a person says what is unpaid', async () => {
    const books = await start();
    await cut(books, 1000);
    await books.post('ledger.general', {
      date: '2026-04-27',
      purpose: 'general',
      reference: 'NC-1',
      description: 'Plată către bugetul statului',
      evidenceId: books.evidenceId,
      lines: [
        { account: '4482', side: 'D', amount: '600.00', newItem: 'state' },
        { account: '5121', side: 'C', amount: '600.00' },
      ],
      newItems: [{ ref: 'state', partyId: books.authority.id }],
    });
    await only(books, '2026-Q2', 'PREVIOUS_BY_HAND');
  });

  test('closed and extinguished by hand, only a person says what is unpaid of it', async () => {
    const books = await start();
    await cut(books, 1000);
    const note = (reference: string, lines: object[], extra = {}) =>
      books.post('ledger.general', {
        date: '2026-04-30',
        purpose: 'general',
        reference,
        description: 'Închiderea TVA din martie',
        evidenceId: books.evidenceId,
        lines,
        ...extra,
      });
    await note(
      'NC-1',
      [
        { account: '473', side: 'D', amount: '1000.00' },
        { account: '4423', side: 'C', amount: '1000.00', newItem: 'vat' },
      ],
      { newItems: [{ ref: 'vat', partyId: books.authority.id, dueDate: '2026-04-27' }] },
    );
    // Its debt opened, and nothing paid: rd. 45 whole.
    expect(await unpaid(books, '2026-Q2')).toBe(1000);
    const [item] = (
      await books.s.list<{ id: string; account: string }>(books.s.owner, 'openItems.list')
    ).filter(({ account }) => account === '4423');
    await note('NC-2', [
      { account: '4423', side: 'D', amount: '600.00', openItem: item!.id },
      { account: '7588', side: 'C', amount: '600.00' },
    ]);
    const { details } = await only(books, '2026-Q2', 'PREVIOUS_BY_HAND');
    expect(details as unknown).toEqual({ period: '2026-03', declared: 1000 });
    const reason = 'Fișa pe plătitor din 20 iulie 2026.';
    const stated = { period: '2026-03', unpaid: 400, reason };
    const refusal = async (statedUnpaid: object) =>
      (await books.problems('2026-Q2', { statedUnpaid })).map(({ code }) => code);
    expect(await refusal({ ...stated, unpaid: 1001 })).toEqual(['STATED_UNPAID_RANGE']);
    expect(await refusal({ ...stated, period: '2026-02' })).toEqual(['PREVIOUS_BY_HAND']);
    const summary = summaryOf(await books.accepted('2026-Q2', { statedUnpaid: stated }));
    expect(summary.rows.R35_2).toBe(400);
    expect(summary).toMatchObject({ statedUnpaid: stated });
    expect(summary.notices).toEqual([
      { code: 'PREVIOUS_UNPAID_STATED', message: expect.stringContaining(reason) },
      { code: 'VAT_BALANCE_EXPLAINED', message: expect.stringContaining('indicată de o persoană') },
    ]);
    // Sealed there: the next return starts from that one's rd. 45 and asks nothing.
    expect(await unpaid(books, '2026-Q3')).toBe(400);
    expect(
      (await books.problems('2026-Q3', { statedUnpaid: { ...stated, period: '2026-Q2' } })).map(
        ({ code }) => code,
      ),
    ).toEqual(['STATED_UNPAID_KNOWN']);
  });
});

describe('decisions, money paid ahead and openings', () => {
  const sale = (books: RegularizationBooks, mm: string, vat: number) => {
    const net = Math.round((vat * 100) / 0.21) / 100;
    return books.invoice('sale', `S${mm}`, `2026-${mm}-10`, {
      net: net.toFixed(2),
      tax: vat.toFixed(2),
      gross: (net + vat).toFixed(2),
    });
  };
  const month = async (books: RegularizationBooks, mm: string, vat: number) => {
    if (vat) await sale(books, mm, vat);
    const artifact = await books.accepted(`2026-${mm}`);
    if (vat) await settle(books, `2026-${mm}`, lastDay(Number(mm)));
    return artifact;
  };
  /** Rd. 38, 39 and 44. */
  const figures = (artifact: Parameters<typeof summaryOf>[0]) => {
    const { rows, balances } = summaryOf(artifact);
    return [rows.R35_2 ?? 0, rows.R36_2 ?? 0, balances.R41_2];
  };
  const prepared = async (books: RegularizationBooks, period: string, extra = {}) =>
    figures(await books.prepare('D300', period, extra));
  const refusal = async (books: RegularizationBooks, period: string, extra = {}) => {
    const [problem, ...others] = await books.problems(period, extra);
    expect(others).toEqual([]);
    return problem!;
  };

  test('a decision stays on rd. 39 while unpaid, never on rd. 38', async () => {
    const books = await start();
    await month(books, '01', 1000);
    await decide(books, 'principal', 500, '2026-02-05');
    for (const mm of ['02', '03', '04'])
      expect(figures(await month(books, mm, 0))).toEqual([1000, 500, 1500]);
  });

  test('a decision paid after the return that declared it is on neither row', async () => {
    const books = await start();
    const pay = payer(books);
    await month(books, '01', 1000);
    await pay(1000, 2);
    await decide(books, 'principal', 500, '2026-02-27');
    expect(figures(await month(books, '02', 0))).toEqual([0, 500, 500]);
    await pay(500, 3);
    expect(await prepared(books, '2026-03')).toEqual([0, 0, 0]);
  });

  test('money beside interest booked after it: a person says what it paid', async () => {
    const books = await start();
    const pay = payer(books);
    await month(books, '01', 1000);
    await pay(1040, 2);
    await month(books, '02', 200);
    expect(await prepared(books, '2026-03')).toEqual([160, 0, 160]);
    await decide(books, 'interest', 40, '2026-03-10');
    const { code, message, details } = await refusal(books, '2026-03');
    expect(code).toBe('VAT_PAYMENT_UNPLACED');
    expect(message).toContain('4481 = 4482');
    const { input } = details as unknown as {
      input: { lines: { account: string; side: string; amount: string }[] };
    };
    // The debt booked after the money first.
    expect(input.lines.map(({ account, side, amount }) => [account, side, amount])).toEqual([
      ['4481', 'D', '40.00'],
      ['4482', 'C', '40.00'],
    ]);
    // The statement of the account says it paid the interest.
    await written(books, input, '2026-03-12');
    expect(await prepared(books, '2026-03')).toEqual([200, 0, 200]);
  });

  test('an offset decision names the money it used where 4482 holds several, and rd. 38 follows it', async () => {
    const offset = async (from?: string) => {
      const books = await start();
      const pay = payer(books);
      await pay(300, 1, '27', undefined, 'single');
      await month(books, '01', 0);
      await pay(300, 2);
      const micro = {
        date: '2026-02-28',
        purpose: 'general',
        reference: 'MICRO',
        description: 'Impozit micro',
        evidenceId: books.evidenceId,
        lines: [
          { account: '698', side: 'D', amount: '300.00' },
          { account: '4418', side: 'C', amount: '300.00', newItem: 'micro' },
        ],
        newItems: [{ ref: 'micro', partyId: books.authority.id, dueDate: '2026-04-27' }],
      };
      await books.post('ledger.general', micro);
      const input = {
        documentId: await offsetDecision(books, 300, '2026-03-10'),
        authorityId: books.authority.id,
        ...(from ? { offsetFrom: [{ line: 0, from }] } : {}),
      };
      return { books, input, proposal: await books.s.propose('tax.decision', input) };
    };
    const asked = await offset();
    expect(asked.proposal.effect).toBeNull();
    const [issue] = asked.proposal.issues.filter(({ severity }) => severity === 'block');
    expect(issue!.code).toBe('TAX_OFFSET_CHOICE');
    expect(issue!.message).toContain('sumă plătită în plus în contul distinct: Taxa pe valoarea');
    expect(issue!.message).toContain('plăți în contul unic nedistribuite (300,00 lei)');
    expect(issue!.details).toEqual({
      line: 0,
      choices: [
        { from: 'single', amount: '300.00' },
        { from: 'vat', amount: '300.00' },
      ],
    });
    for (const [from, left] of [
      ['single', 200],
      ['vat', 500],
    ] as const) {
      const { books, proposal } = await offset(from);
      expect(proposal.issues.map(({ code }) => code)).toContain('TAX_OFFSET_STATED');
      await books.s.post(
        await books.s.approve(
          proposal,
          books.s.reviewer,
          proposal.issues.filter(({ severity }) => severity === 'ack').map(({ code }) => code),
        ),
      );
      await month(books, '02', 0);
      await month(books, '03', 500);
      expect((await prepared(books, '2026-04'))[0]).toBe(left);
    }
  });

  test('VAT paid in excess before an itemized opening is named where it is, on 4423', async () => {
    const books = await start({ opening: { account: '4423', amount: 100 } });
    await books.post('tax.opening', {
      date: '2026-01-01',
      evidenceId: books.evidenceId,
      openingEntryId: await openingEntry(books),
      round: 1,
      items: [
        {
          openItem: await openItem(books, '4423'),
          rows: [
            { kind: 'principal', type: 'vat', period: '2025-12', amount: '300.00' },
            { kind: 'overpaid', type: 'vat', period: '2025-11', amount: '200.00' },
          ],
        },
      ],
    });
    await sale(books, '01', 1000);
    const { code, message } = await refusal(books, '2026-01');
    expect(code).toBe('VAT_PAYMENT_UNPLACED');
    expect(message).toContain('200.00 lei stau pe 4423 ca plată în avans');
    expect(message).toContain('nota pe soldurile deschise: 4423 = 4423');
    expect(message).not.toContain('4482');
  });

  test('a decision paid before it was booked is never taken off the VAT of a month', async () => {
    const books = await start();
    await month(books, '01', 1000);
    await payer(books)(1500, 2);
    await decide(books, 'principal', 500, '2026-02-28');
    await sale(books, '02', 200);
    const { code, details } = await refusal(books, '2026-02');
    expect(code).toBe('VAT_PAYMENT_UNPLACED');
    await written(books, (details as unknown as { input: object }).input, '2026-02-28');
    expect(await prepared(books, '2026-02')).toEqual([0, 0, 200]);
  });

  test('the opening corrected to 500 of December: its payment leaves January’s 1,000', async () => {
    for (const again of [true, false])
      for (const itemized of [false, true]) {
        const books = await start();
        const { entryId, book } = await payer(books)(500, 1, '26');
        await month(books, '01', 1000);
        await missedDebt(books, 500);
        const { id } = (
          await books.s.db.write((tx) =>
            tx.all<{ id: string }>(sql`select o.id from acc_open_items o
              join acc_entries e on e.id = o.origin_entry_id
              where o.control_account = '4423' and e.date = '2026-01-01'`),
          )
        )[0]!;
        let debt = id;
        if (itemized) {
          const [last] = await books.s.db.write((tx) =>
            tx.all<{ id: string }>(
              sql`select id from acc_entries where date = '2026-01-01' order by seq desc limit 1`,
            ),
          );
          const { effect } = await books.post('tax.opening', {
            date: '2026-01-01',
            evidenceId: books.evidenceId,
            openingEntryId: last!.id,
            round: 1,
            items: [
              {
                openItem: id,
                rows: [{ kind: 'principal', type: 'vat', period: '2025-12', amount: '500.00' }],
              },
            ],
          });
          debt = effect!.openItems[0]!.id;
        }
        if (again) {
          await books.post('ledger.reverse', {
            entryId,
            date: '2026-01-26',
            method: 'red',
            reason: 'Plata era pentru TVA din decembrie',
            evidenceId: books.evidenceId,
          });
          await book();
        } else
          await written(
            books,
            {
              purpose: 'general',
              lines: [
                { account: '4423', side: 'D', amount: '500.00', openItem: debt },
                {
                  account: '4482',
                  side: 'C',
                  amount: '500.00',
                  openItem: await openItem(books, '4482'),
                },
              ],
            },
            '2026-02-03',
          );
        expect(await prepared(books, '2026-02')).toEqual([1000, 0, 1000]);
      }
  });

  test('150 paid to the state in the opening: asked for, then VAT paid ahead or not', async () => {
    for (const vat of [true, false]) {
      const books = await start({ opening: { account: '4482', amount: 150 } });
      await month(books, '01', 1000);
      const { code, message } = await refusal(books, '2026-02');
      expect(code).toBe('OPENING_PAID_UNKNOWN');
      expect(message).toContain('150.00 lei');
      await itemize(books, '4482', {
        kind: 'undistributed',
        amount: '150.00',
        ...(vat ? { type: 'vat' } : {}),
      });
      expect(await prepared(books, '2026-02')).toEqual(vat ? [850, 0, 850] : [1000, 0, 1000]);
    }
  });

  test('a sum left out of rd. 38 is what the later payments of old debts extinguish first', async () => {
    for (const paid of [100, 840, 900]) {
      const books = await start();
      const { s } = books;
      await month(books, '01', 840);
      await month(books, '02', 210);
      await payer(books)(paid, 3);
      const read = await s.db.write(async (tx) => {
        const [row] = await tx.all<{ id: string }>(sql`select id from acc_companies limit 1`);
        // February's return as it is with January's 840 left out of its rd. 38.
        const filedReturns = await standingVatReturns(tx, row!.id);
        const standing = filedReturns.map((filed) =>
          filed.period === '2026-02'
            ? {
                ...filed,
                summary: {
                  ...filed.summary,
                  rows: { ...filed.summary.rows, R35_2: 0 },
                  balances: { ...filed.summary.balances, R41_2: 210 },
                },
              }
            : filed,
        ) as typeof filedReturns;
        const leftOut = new Map([['2026-02', 84000n]]);
        const { loaded } = await loadState(tx, row!.id, { profile: true });
        const opening = await openingVat(tx, row!.id);
        const owed = await owedByReturns(tx, row!.id, {
          standing,
          company: loaded,
          last: standing.find(({ period }) => period === '2026-02')!,
          opened: opening.date,
          leftOut,
        });
        const accounts = await vatBalance(tx, row!.id, {
          period: '2026-03',
          standing,
          opening,
          leftOut,
        });
        // Without the map the accounts give a different balance, which refuses the return.
        const silent = await vatBalance(tx, row!.id, { period: '2026-03', standing, opening });
        expect(silent.total).toBe(BigInt(1050 - paid) * 100n);
        return [owed.unpaid, accounts.total, accounts.leftOut];
      });
      const due = BigInt(Math.min(210, 1050 - paid)) * 100n;
      expect(read).toEqual([due, due, BigInt(Math.max(840 - paid, 0)) * 100n]);
    }
  });
});

describe('the balance of a return beside the accounts', () => {
  const vat = { net: '1000.00', tax: '210.00', gross: '1210.00' };
  /** January's 210, filed and settled. */
  const filed = async () => {
    const books = await start();
    await books.invoice('sale', 'S1', '2026-01-10', vat);
    await books.accepted('2026-01');
    await settle(books, '2026-01', '2026-01-31');
    return books;
  };

  test('a declared figure the accounts do not hold refuses the next return, or is confirmed', async () => {
    const books = await filed();
    // Only a figure altered in the file of the books gets here: nothing in the accounts explains it.
    await books.s.db.client.execute('DROP TRIGGER inv_acc_artifact_events_no_update');
    await books.s.db.write((tx) =>
      tx.run(sql`update acc_artifact_events
        set detail = json_set(detail, '$.balances.R41_2', 710) where state = 'prepared'`),
    );
    const [problem, ...others] = await books.problems('2026-02');
    expect([problem?.code, others]).toEqual(['VAT_BALANCE_DIFFERS', []]);
    expect(problem!.message).toContain('710.00 lei TVA de plată');
    expect(problem!.message).toContain('210.00 lei TVA de plată din perioadele precedente (4423)');
    expect(problem!.details as unknown).toMatchObject({
      difference: '500.00',
      declared: '710.00',
      books: '210.00',
    });
    const reason = 'Fișa pe plătitor arată 710 lei.';
    const refused = async (difference: string) =>
      (await books.problems('2026-02', { confirmedBalance: { difference, reason } })).map(
        ({ code }) => code,
      );
    expect(await refused('499.00')).toEqual(['VAT_BALANCE_DIFFERS']);
    const february = summaryOf(
      await books.accepted('2026-02', { confirmedBalance: { difference: '500.00', reason } }),
    );
    expect(february).toMatchObject({ balanceDifference: { difference: '500.00', reason } });
    expect(february.notices).toEqual([
      { code: 'VAT_BALANCE_EXPLAINED', message: expect.stringContaining(reason) },
    ]);
    // Sealed there: the next return repeats it, and asks nothing.
    const { notices } = summaryOf(await books.prepare('D300', '2026-03'));
    expect(notices).toEqual([
      { code: 'VAT_BALANCE_EXPLAINED', message: expect.stringContaining(reason) },
    ]);
  });

  test('nothing to confirm when the two agree', async () => {
    const books = await filed();
    const confirmedBalance = { difference: '0.00', reason: 'Nimic de confirmat aici.' };
    expect((await books.problems('2026-02', { confirmedBalance })).map(({ code }) => code)).toEqual(
      ['BALANCE_AGREES'],
    );
  });
});

/** What an ordinary company does in a period (`n`, from 1) before its return, or only that. */
type Period = { n: number; name: string; day: (dd: string) => string; end: string };
describe('ordinary periods, monthly and quarterly: the return and the accounts agree', () => {
  const at = (quarterly: boolean, n: number): Period => {
    const month = quarterly ? n * 3 : n;
    const mm = String(month).padStart(2, '0');
    return {
      n,
      name: quarterly ? `2026-Q${n}` : `2026-${mm}`,
      day: (dd) => `2026-${mm}-${dd}`,
      end: lastDay(month),
    };
  };
  const balance = /^VAT_(?!DECISION_OUTSTANDING)|^PREVIOUS_NOT_IN_FORCE$/;
  const silent = (summary: ReturnType<typeof summaryOf>) =>
    expect((summary.notices ?? []).filter(({ code }) => balance.test(code))).toEqual([]);
  /** A period's return accepted, with nothing to say of the accounts, then settled. */
  const file = async (books: RegularizationBooks, { name, end }: Period, extra = {}) => {
    const summary = summaryOf(await books.accepted(name, extra));
    silent(summary);
    await settle(books, name, end, { offsetCarried: true });
    return summary;
  };
  /** 100 lei more or less in what the return before declared refuses the next one, which agrees
   * otherwise. */
  const caught = async (books: RegularizationBooks, before: string, next: string, extra = {}) => {
    const { db } = books.s;
    await db.client.execute('DROP TRIGGER IF EXISTS inv_acc_artifact_events_no_update');
    const [row] = await db.write((tx) =>
      tx.all<{ detail: string }>(sql`
        select v.detail from acc_artifact_events v
        join acc_artifacts a on a.id = v.artifact_id
        where a.kind = 'D300' and a.period = ${before} and v.state = 'prepared'`),
    );
    const write = (detail: string) =>
      db.write((tx) =>
        tx.run(sql`update acc_artifact_events set detail = ${detail}
          where state = 'prepared' and artifact_id in (
            select id from acc_artifacts where kind = 'D300' and period = ${before})`),
      );
    const seen: string[] = [];
    // Rd. 38, 39 and 41 of the next return follow the payable, the decisions and the balance to
    // recover of this one.
    for (const [part, element] of [
      ['balances', 'R41_2'],
      ['balances', 'R42_2'],
      ['rows', 'R36_2'],
    ] as const)
      for (const lei of [100, -100]) {
        const altered = JSON.parse(row!.detail) as Record<string, Record<string, number>>;
        const now = altered[part]![element] ?? 0;
        if (!now || now + lei < 0) continue;
        altered[part]![element] = now + lei;
        await write(JSON.stringify(altered));
        const codes = (await books.problems(next, extra)).map(({ code }) => code);
        expect([element, lei, codes]).toEqual([element, lei, ['VAT_BALANCE_DIFFERS']]);
        seen.push(element);
      }
    await write(row!.detail);
    silent(summaryOf(await books.prepare('D300', next, extra)));
    return [...new Set(seen)];
  };
  const sold = (books: RegularizationBooks, of: Period, vat = 420) =>
    books.invoice('sale', `S-${of.name}`, of.day('10'), {
      net: (vat / 0.21).toFixed(2),
      tax: vat.toFixed(2),
      gross: (vat / 0.21 + vat).toFixed(2),
    });
  const each = async (run: (quarterly: boolean) => Promise<void>) => {
    for (const quarterly of [false, true]) await run(quarterly);
  };

  test('a refund asked for, then paid by ANAF', () =>
    each(async (quarterly) => {
      const books = await start({ quarterly });
      const [first, second, third] = [1, 2, 3].map((n) => at(quarterly, n));
      await books.invoice('purchase', 'P1', first!.day('12'), {
        net: '40000.00',
        tax: '8400.00',
        gross: '48400.00',
      });
      await file(books, first!, { refundRequested: true });
      await sold(books, second!);
      expect((await file(books, second!)).balances.R41_2).toBe(420);
      await written(
        books,
        {
          purpose: 'general',
          lines: [
            { account: '5121', side: 'D', amount: '8400.00' },
            {
              account: '4424',
              side: 'C',
              amount: '8400.00',
              openItem: await openItem(books, '4424'),
            },
          ],
        },
        third!.day('05'),
      );
      expect(await caught(books, second!.name, third!.name)).toEqual(['R41_2']);
      expect(summaryOf(await books.prepare('D300', third!.name)).rows.R35_2).toBe(420);
    }));

  test('VAT on collection: due when the sale is collected', () =>
    each(async (quarterly) => {
      const books = await regularizationBooks(true, accepts, {
        quarterly,
        clock: () => Date.UTC(2026, 11, 20),
      });
      open.push(books);
      await books.fact('tax.facilities', 'none', '2026-01-01');
      await books.s.invoke(books.s.owner, 'treasury.createAccount', {
        kind: 'cash',
        name: 'Casierie',
        currency: 'RON',
        ledgerAccount: '5311',
        openedOn: '2026-01-01',
      });
      const [first, second, third] = [1, 2, 3].map((n) => at(quarterly, n));
      await books.cashEntry('receipt', 'V1', '605.00', first!.day('20'));
      expect((await file(books, first!)).balances.R41_2).toBe(105);
      await books.cashEntry('receipt', 'V1', '605.00', second!.day('20'));
      expect((await file(books, second!)).balances.R41_2).toBe(210);
      expect(await caught(books, second!.name, third!.name)).toEqual(['R41_2']);
    }));

  test('reverse charge without deduction, and a sale to a consumer under the Union scheme, in lei', () =>
    each(async (quarterly) => {
      const books = await start({ quarterly });
      await books.fact('vat.distance', 'destination', '2026-01-01');
      await books.fact('vat.oss', 'union', '2026-01-01');
      const [first, second] = [1, 2].map((n) => at(quarterly, n));
      const service = await books.document('purchase', 'US-1', first!.day('15'), {
        country: 'US',
        counterparty: 'US941234567',
        category: 'AE',
        rate: '0',
        net: '2000.00',
        tax: '0.00',
        gross: '2000.00',
      });
      await books.post('invoices.crossBorder', {
        documentId: service.id,
        account: '628',
        supply: 'services_general_rule',
        deduction: 'none',
      });
      const { id: evidenceId } = await books.s.invoke<{ id: string }>(
        books.s.owner,
        'evidence.record',
        {
          filename: 'DE-1.xml',
          mediaType: 'application/xml',
          base64: Buffer.from(
            invoiceXml({
              company: cui,
              direction: 'sale',
              number: 'DE-1',
              date: first!.day('16'),
              country: 'DE',
              counterparty: '0000000000000',
              rate: '19',
              net: '1000.00',
              tax: '190.00',
              gross: '1190.00',
            }),
          ).toString('base64'),
        },
      );
      const consumer = await books.s.invoke<{ id: string }>(books.s.owner, 'invoices.import', {
        evidenceId,
      });
      const { effect } = await books.post('invoices.euConsumer', {
        documentId: consumer.id,
        account: '704',
        supply: 'electronic',
        location: [
          { kind: 'billing_address', country: 'DE' },
          { kind: 'ip', country: 'DE' },
        ],
        authorityId: books.authority.id,
      });
      // German VAT, owed through the D398: on 4423 and on no row of the D300.
      expect(effect!.lines.at(-1)).toMatchObject({ account: '4423', amount: '190.00' });
      expect((await file(books, first!)).balances.R41_2).toBe(420);
      // Paid from its own movement, it is no payment of the D300's VAT.
      const owed = (
        await books.s.list<{ id: string; account: string; balance: string }>(
          books.s.owner,
          'openItems.list',
        )
      ).find(({ account, balance }) => account === '4423' && balance === '-190.00')!;
      await written(
        books,
        {
          purpose: 'general',
          lines: [
            { account: '4423', side: 'D', amount: '190.00', openItem: owed.id },
            { account: '5121', side: 'C', amount: '190.00' },
          ],
        },
        second!.day('20'),
      );
      expect(await caught(books, first!.name, second!.name)).toEqual(['R41_2']);
      expect(summaryOf(await books.prepare('D300', second!.name)).rows.R35_2).toBe(420);
    }));

  test('a decision unpaid beside the VAT, and a month reopened', async () => {
    const books = await start();
    const [first, second] = [at(false, 1), at(false, 2)];
    await sold(books, first);
    await decide(books, 'principal', 300, first.day('20'));
    await file(books, first);
    await close(books, '2026-01');
    const { s } = books;
    const view = await s.invoke<ActionView>(s.owner, 'periods.reopen.request', {
      month: '2026-01',
      reason: 'O factură lipsește din lună',
    });
    await s.invoke(s.reviewer, 'actions.approve', { id: view.id, previewHash: view.previewHash });
    await s.invoke(s.reviewer, 'actions.execute', { id: view.id });
    expect(await caught(books, first.name, second.name)).toEqual(['R41_2', 'R36_2']);
    const { rows } = summaryOf(await books.prepare('D300', second.name));
    expect([rows.R35_2, rows.R36_2]).toEqual([420, 300]);
  });

  test('from monthly to quarterly periods, and the other way', async () => {
    const monthly = await start();
    for (const n of [1, 2, 3]) {
      await sold(monthly, at(false, n), 210);
      await file(monthly, at(false, n));
    }
    await monthly.fact('vat.period', 'quarterly', '2026-04-01');
    expect(await caught(monthly, '2026-03', '2026-Q2')).toEqual(['R41_2']);
    expect(summaryOf(await monthly.prepare('D300', '2026-Q2')).rows.R35_2).toBe(630);

    const quarterly = await start({ quarterly: true });
    await sold(quarterly, at(true, 1));
    await file(quarterly, at(true, 1));
    await quarterly.fact('vat.period', 'monthly', '2026-04-01');
    expect(await caught(quarterly, '2026-Q1', '2026-04')).toEqual(['R41_2']);
    expect(summaryOf(await quarterly.prepare('D300', '2026-04')).rows.R35_2).toBe(420);
  });

  test('the first return after a takeover, and the one after it', () =>
    each(async (quarterly) => {
      for (const account of ['4423', '4424'] as const) {
        const books = await start({ quarterly, opening: { account, amount: 900 } });
        await itemize(
          books,
          account,
          account === '4423'
            ? { kind: 'principal', type: 'vat', period: '2025-12', amount: '900.00' }
            : { kind: 'carried_forward', type: 'vat', period: '2025-12', amount: '900.00' },
        );
        const { rows } = await file(books, at(quarterly, 1));
        expect([rows.R35_2, rows.R38_2]).toEqual(
          account === '4423' ? [900, undefined] : [undefined, 900],
        );
        expect(await caught(books, at(quarterly, 1).name, at(quarterly, 2).name)).toEqual([
          account === '4423' ? 'R41_2' : 'R42_2',
        ]);
      }
    }));

  test('a pro rata, and its adjustment at the end of the year', () =>
    each(async (quarterly) => {
      const books = await start({ quarterly });
      await books.fact('vat.prorata', '50', '2026-01-01');
      const last = quarterly ? 4 : 12;
      for (let n = 1; n <= last; n++) {
        const of = at(quarterly, n);
        await sold(books, of);
        if (n === 1) {
          const { id } = await books.document('purchase', 'P1', of.day('15'), {
            net: '10000.00',
            tax: '2100.00',
            gross: '12100.00',
          });
          await books.post('invoices.recognize', {
            documentId: id,
            account: '628',
            deduction: 'prorata',
          });
        }
        if (n < last) await file(books, of);
      }
      const { effect } = await books.post('vat.proRata', {
        year: 2026,
        date: '2026-12-31',
        evidenceId: books.evidenceId,
      });
      // No exempt sale in the year: the definitive is 100%, and the other half is deducted.
      expect(effect!.lines[0]).toMatchObject({ account: '4426', amount: '1050.00' });
      const [before, end] = [at(quarterly, last - 1).name, at(quarterly, last).name];
      expect(await caught(books, before, end)).not.toEqual([]);
      expect(summaryOf(await books.prepare('D300', end)).rows.R31_2).toBe(1050);
    }));

  test('without the return right before in force, this one can be read and not authorized', () =>
    each(async (quarterly) => {
      const books = await start({ quarterly });
      const [first, second] = [at(quarterly, 1), at(quarterly, 2)];
      await sold(books, first);
      await books.prepare('D300', first.name);
      await settle(books, first.name, first.end);
      const draft = await books.prepare('D300', second.name);
      expect(summaryOf(draft)).toMatchObject({
        uncarried: { period: first.name, amount: '420.00' },
        notices: [{ code: 'PREVIOUS_NOT_IN_FORCE' }],
      });
      const { preview } = await books.s.invoke<ActionView>(
        books.s.owner,
        'declarations.authorize.request',
        { artifactId: draft.id },
      );
      expect((preview as { findings: object[] }).findings).toMatchObject([
        { code: 'PREVIOUS_NOT_IN_FORCE' },
      ]);
      await books.accepted(first.name);
      const { rows, notices } = summaryOf(await books.prepare('D300', second.name));
      expect([rows.R35_2, notices]).toEqual([420, undefined]);
    }));
});

describe('what the guard says, and what a person can answer', () => {
  const period = async (books: RegularizationBooks, mm: string, vat: number, extra = {}) => {
    if (vat)
      await books.invoice(vat > 0 ? 'sale' : 'purchase', `S${mm}`, `2026-${mm}-10`, {
        net: (Math.abs(vat) / 0.21).toFixed(2),
        tax: Math.abs(vat).toFixed(2),
        gross: (Math.abs(vat) / 0.21 + Math.abs(vat)).toFixed(2),
      });
    return books.accepted(`2026-${mm}`, extra);
  };
  const month = async (books: RegularizationBooks, mm: string, vat: number, extra = {}) => {
    const artifact = await period(books, mm, vat, extra);
    if (vat) await settle(books, `2026-${mm}`, lastDay(Number(mm)), { offsetCarried: true });
    return artifact;
  };
  const rowsOf = async (books: RegularizationBooks, mm: string, extra = {}) => {
    const { rows, balances } = summaryOf(await books.prepare('D300', `2026-${mm}`, extra));
    return [rows.R35_2 ?? 0, rows.R36_2 ?? 0, rows.R38_2 ?? 0, balances.R41_2, balances.R42_2];
  };
  const only = async (books: RegularizationBooks, mm: string, extra = {}) => {
    const [problem, ...others] = await books.problems(`2026-${mm}`, extra);
    expect(others).toEqual([]);
    return problem!;
  };

  test('a month to recover not settled, after one paid before its settlement', async () => {
    for (const refund of [false, true]) {
      const books = await start();
      await period(books, '01', 1000);
      await payer(books)(1000, 2, '20');
      await settle(books, '2026-01', '2026-01-31');
      const recover = refund ? 7000 : 500;
      await period(books, '02', -recover, { refundRequested: refund });
      const carried = refund ? 0 : recover;
      expect(await rowsOf(books, '03')).toEqual([0, 0, carried, 0, carried]);
      await settle(books, '2026-02', '2026-02-28', { offsetCarried: true });
      expect(await rowsOf(books, '03')).toEqual([0, 0, carried, 0, carried]);
    }
  });

  test('interest paid with VAT a later return had recovered: its note, or money kept ahead', async () => {
    for (const [january, february, interest, after] of [
      [1000, -600, 40, 700],
      [5000, -4000, 600, 2000],
    ] as const)
      for (const kept of [false, true]) {
        const books = await start();
        await month(books, '01', january);
        await month(books, '02', february);
        await decide(books, 'interest', interest, '2026-03-05');
        await payer(books)(january + february + interest, 3);
        const { code, message, details } = await only(books, '03');
        expect(code).toBe('VAT_PAYMENT_UNPLACED');
        expect(message).toContain('4481 = 4423');
        const { amount, input } = details as unknown as { amount: string; input: object };
        const keptAhead = { amount, reason: 'Dobânda este contestată la ANAF.' };
        if (!kept) await written(books, input, '2026-03-28');
        await month(books, '03', after, kept ? { keptAhead } : {});
        expect((await rowsOf(books, '04'))[0]).toBe(kept ? after - interest : after);
      }
  });

  test('a decision the money did not pay: it stays paid ahead, and the approver reads why', async () => {
    const books = await start();
    await month(books, '01', 1000);
    await payer(books)(1500, 2, '20');
    await decide(books, 'principal', 500, '2026-02-21');
    const { code, message, details } = await only(books, '02');
    expect(code).toBe('VAT_PAYMENT_UNPLACED');
    expect(message).toContain('este neachitată o diferență');
    const reason = 'Decizia se plătește separat, din alt cont.';
    const { amount } = details as unknown as { amount: string };
    expect(amount).toBe('500.00');
    // For another sum the question stands.
    expect((await only(books, '02', { keptAhead: { amount: '400.00', reason } })).code).toBe(
      'VAT_PAYMENT_UNPLACED',
    );
    const february = summaryOf(await month(books, '02', 300, { keptAhead: { amount, reason } }));
    // The decision whole on rd. 39, and the 500 ahead of February's 300.
    expect([february.rows.R36_2, february.balances.R41_2]).toEqual([500, 800]);
    expect(february).toMatchObject({ statedAhead: { amount, reason } });
    expect(february.notices).toMatchObject([
      { code: 'VAT_KEPT_AHEAD', message: expect.stringContaining(reason) },
      { code: 'VAT_DECISION_OUTSTANDING' },
    ]);
    expect(await rowsOf(books, '03', { keptAhead: { amount, reason } })).toEqual([
      0, 500, 0, 500, 0,
    ]);
    const none = await start();
    await month(none, '01', 1000);
    expect((await only(none, '02', { keptAhead: { amount, reason } })).code).toBe(
      'KEPT_AHEAD_NOTHING',
    );
  });

  test('VAT of a D301 paid with the D300, booked only after the payment', async () => {
    const books = await start();
    await books.fact('vat.status', 'non_vat', '2026-01-01');
    await books.fact('vat.eu', 'special', '2026-01-01');
    await books.fact('vat.status', 'normal_vat', '2026-02-01');
    await month(books, '02', 1000);
    await payer(books)(1210, 3, '20');
    await special(books, 'DE-1', '2026-01-15', 210);
    const { code, message, details } = await only(books, '03');
    expect(code).toBe('VAT_PAYMENT_UNPLACED');
    expect(message).toContain('TVA din decontul special (D301)');
    const { amount, input } = details as unknown as { amount: string; input: object };
    expect(amount).toBe('210.00');
    await written(books, input, '2026-03-28');
    await month(books, '03', 500);
    expect((await rowsOf(books, '04'))[0]).toBe(500);
  });

  test('a decision not outstanding is on no return, with or without money ahead, until its state ends', async () => {
    for (const ahead of [0, 500]) {
      const books = await start();
      await month(books, '01', 1000);
      await payer(books)(1000 + ahead, 2, '20');
      const { documentId } = await decide(books, 'principal', 500, '2026-02-21');
      if (!ahead) {
        // On rd. 39 while nobody says otherwise, and the approver reads what to check.
        const { rows, notices } = summaryOf(await books.prepare('D300', '2026-02'));
        expect(rows.R36_2).toBe(500);
        expect(notices).toMatchObject([{ code: 'VAT_DECISION_OUTSTANDING' }]);
      }
      const suspended = {
        outstanding: false,
        ground: 'suspended',
        from: '2026-02-23',
        evidenceId: books.evidenceId,
        reason: 'Încheierea tribunalului din 23.02.2026.',
      };
      await standingOf(books, documentId, suspended);
      const february = summaryOf(await month(books, '02', 300));
      expect(february).toMatchObject({
        decisionsLeftOut: [{ documentId, amount: '500.00', ground: 'suspended' }],
      });
      expect(february.rows.R36_2).toBeUndefined();
      expect(february.balances.R41_2).toBe(300);
      expect(february.notices).toMatchObject([
        { code: 'VAT_DECISION_LEFT_OUT', message: expect.stringContaining(suspended.reason) },
      ]);
      // The money ahead pays the VAT of the month; the decision stays open in the books.
      expect(await rowsOf(books, '03')).toEqual([ahead ? 0 : 300, 0, 0, ahead ? 0 : 300, 0]);
      expect(await openDecisions(books)).toBe(500);
      expect(
        (await only(books, '03', { keptAhead: { amount: '500.00', reason: suspended.reason } }))
          .code,
      ).toBe('KEPT_AHEAD_NOTHING');
      await month(books, '03', 0);
      await standingOf(books, documentId, { ...suspended, until: '2026-04-10' });
      // Outstanding again in April: on its return, less what is still paid ahead.
      const asks = await books.problems('2026-04');
      expect(asks.map(({ code }) => code)).toEqual(ahead ? ['VAT_PAYMENT_UNPLACED'] : []);
      if (ahead) {
        const { input } = asks[0]!.details as unknown as { input: object };
        await written(books, input, '2026-04-28');
      }
      expect((await rowsOf(books, '04')).slice(0, 2)).toEqual(ahead ? [0, 300] : [300, 500]);
    }
  });

  test('the day of the filing says whether a decision is outstanding', async () => {
    const books = await start();
    await month(books, '01', 1000);
    const { documentId } = await decide(books, 'principal', 500, '2026-02-10');
    // Filed before the suspension: the return held the decision.
    await books.filedOutside('2026-02', {
      payable: 1500,
      negative: 0,
      refundRequested: false,
      booksComplete: true,
      submittedOn: '2026-03-20',
    });
    const suspended = {
      outstanding: false,
      ground: 'suspended',
      from: '2026-04-02',
      evidenceId: books.evidenceId,
      reason: 'Încheierea tribunalului din 02.04.2026.',
    };
    await standingOf(books, documentId, suspended);
    expect((await rowsOf(books, '03')).slice(0, 2)).toEqual([1000, 0]);
    // Ended before March's return is due, and after it.
    await standingOf(books, documentId, { ...suspended, until: '2026-04-20' });
    expect((await rowsOf(books, '03')).slice(0, 2)).toEqual([1000, 500]);
    await standingOf(books, documentId, { ...suspended, until: '2026-04-30' });
    expect((await rowsOf(books, '03')).slice(0, 2)).toEqual([1000, 0]);
  });

  test('a payment the books put on a decision not outstanding', async () => {
    const reason = 'Încheierea tribunalului din 23.02.2026.';
    const begun = async (cited = false) => {
      const books = await start();
      const { documentId } = await decide(books, 'principal', 500, '2026-02-10');
      const answer = await standingOf(books, documentId, {
        outstanding: false,
        ground: 'suspended',
        from: '2026-02-12',
        evidenceId: books.evidenceId,
        reason,
      });
      await month(books, '02', 1000);
      return {
        books,
        documentId,
        paid: await payer(books)(1000, 3, '25', cited ? [answer] : undefined),
      };
    };
    // Oldest first, the books put 500 on the decision and leave 500 of February's VAT.
    const { books, documentId } = await begun();
    const { code, message, details } = await only(books, '03');
    expect([code, details]).toMatchObject(['VAT_DECISION_PAID', { documentId, amount: '500.00' }]);
    expect(message).toContain('stornați plata');
    const said = {
      decisionPaid: [{ documentId, amount: '500.00', reason: 'Fișa pe plătitor din 27.03.2026.' }],
    };
    const march = summaryOf(await month(books, '03', 200, said));
    expect(march.rows.R35_2).toBe(500);
    expect(march.notices).toMatchObject([
      { code: 'VAT_DECISION_PAID', message: expect.stringContaining('27.03.2026') },
    ]);
    // Said once.
    expect((await rowsOf(books, '04')).slice(0, 2)).toEqual([700, 0]);
    // The answer cited by the payment, the books put all of it on the VAT.
    const cited = await begun(true);
    expect((await rowsOf(cited.books, '03')).slice(0, 2)).toEqual([0, 0]);
    expect(await openDecisions(cited.books)).toBe(500);
  });

  test('money a distribution put on a decision not outstanding: the distribution is taken back first', async () => {
    const books = await start();
    // Paid ahead, before the decision and the VAT.
    await payer(books)(500, 2, '20');
    const { documentId } = await decide(books, 'principal', 500, '2026-02-21');
    const answer = await standingOf(books, documentId, suspension(books, '2026-02-22'));
    await month(books, '02', 1000);
    const input = { authorityId: books.authority.id, date: '2026-03-31', excessOf: 'vat' };
    const { entry } = await books.post('tax.distribute', input);
    const { code, message, details } = await only(books, '03');
    expect([code, details]).toMatchObject(['VAT_DECISION_PAID', { documentId, amount: '500.00' }]);
    expect(message).toContain('stornați distribuirea (Distribuirea plății fiscale), nu și plata');
    // Followed, it leaves the decision open and puts the money on the VAT.
    await books.post('ledger.reverse', {
      entryId: entry!.id,
      date: '2026-03-31',
      method: 'red',
      reason: 'Decizia nu era restantă',
      evidenceId: books.evidenceId,
    });
    await citing(books, 'tax.distribute', { ...input, round: 2 }, [answer]);
    expect(await openDecisions(books)).toBe(500);
    expect((await rowsOf(books, '03')).slice(0, 2)).toEqual([500, 0]);
  });

  test('a payment on a decision not outstanding whose excess was distributed: that comes back before it', async () => {
    const books = await start();
    const { documentId } = await decide(books, 'principal', 500, '2026-02-10');
    await standingOf(books, documentId, suspension(books, '2026-02-12'));
    await month(books, '02', 1000);
    await payer(books)(1600, 3, '25');
    await decide(books, 'interest', 100, '2026-03-26');
    const { message: alone } = await only(books, '03');
    expect(alone).toContain('stornați plata și înregistrați-o din nou');
    await books.post('tax.distribute', {
      authorityId: books.authority.id,
      date: '2026-04-30',
      excessOf: 'vat',
    });
    const { code, message } = await only(books, '03');
    expect(code).toBe('VAT_DECISION_PAID');
    expect(message).toContain(
      'stornați întâi distribuirea (Distribuirea plății fiscale), apoi plata (Plată fiscală)',
    );
  });

  test('a decision taken by VAT to recover, then suspended: only another one is left', async () => {
    const books = await start();
    const taken = await decide(books, 'principal', 500, '2026-01-20');
    await month(books, '01', -800);
    await decide(books, 'principal', 300, '2026-02-10');
    await standingOf(books, taken.documentId, {
      outstanding: false,
      ground: 'guaranteed',
      from: '2026-02-12',
      evidenceId: books.evidenceId,
      reason: 'Contestație cu scrisoare de garanție.',
    });
    expect((await rowsOf(books, '02')).slice(0, 3)).toEqual([0, 300, 300]);
  });

  test('a suspended decision beside a return filed outside', async () => {
    const books = await start();
    await month(books, '01', 1000);
    const { documentId } = await decide(books, 'principal', 500, '2026-02-10');
    await standingOf(books, documentId, {
      outstanding: false,
      ground: 'suspended',
      from: '2026-02-12',
      evidenceId: books.evidenceId,
      reason: 'Încheierea tribunalului din 12.02.2026.',
    });
    await books.filedOutside('2026-02', {
      payable: 1000,
      negative: 0,
      refundRequested: false,
      booksComplete: true,
      submittedOn: '2026-03-20',
    });
    expect((await rowsOf(books, '03')).slice(0, 2)).toEqual([1000, 0]);
  });

  test('a return ANAF rejected is not in force', async () => {
    const books = await start();
    await books.invoice('sale', 'S01', '2026-01-10');
    const { id } = await books.prepare('D300', '2026-01');
    await books.authorize(id);
    await books.step(id, ...books.filing, 'rejected');
    await settle(books, '2026-01', '2026-01-31');
    const { rows, notices } = summaryOf(await books.prepare('D300', '2026-02'));
    expect(rows.R35_2).toBeUndefined();
    expect(notices).toMatchObject([
      { code: 'PREVIOUS_NOT_IN_FORCE', message: expect.stringContaining('respins de ANAF') },
    ]);
    await reopened(books, id);
    await books.accepted('2026-01');
    expect((await rowsOf(books, '02'))[0]).toBe(210);
  });

  /** Books a month's VAT, to pay or to recover, and files nothing. */
  const booked = (books: RegularizationBooks, mm: string, vat: number) => {
    const net = (Math.abs(vat) / 0.21).toFixed(2);
    const tax = Math.abs(vat).toFixed(2);
    return books.invoice(vat > 0 ? 'sale' : 'purchase', `N${mm}`, `2026-${mm}-10`, {
      net,
      tax,
      gross: (Number(net) + Number(tax)).toFixed(2),
    });
  };
  const notInForce = async (books: RegularizationBooks, mm: string, amount: string) => {
    const artifact = await books.prepare('D300', `2026-${mm}`);
    expect(summaryOf(artifact)).toMatchObject({
      uncarried: { amount },
      notices: [{ code: 'PREVIOUS_NOT_IN_FORCE' }],
    });
    expect((await books.s.refused(books.authorize(artifact.id)))?.code).toBe('BLOCKING_ISSUES');
  };

  test('a return rejected or never filed, its month not settled: the next one waits', async () => {
    for (const [vat, amount, rows] of [
      [1000, '1000.00', [1000, 0, 0, 1200, 0]],
      [-1000, '-1000.00', [0, 0, 1000, 0, 800]],
    ] as const)
      for (const filed of [true, false]) {
        const books = await start();
        await booked(books, '01', vat);
        const id = filed ? await rejected(books, '2026-01') : null;
        await booked(books, '02', 200);
        await notInForce(books, '02', amount);
        if (id) await reopened(books, id);
        await notInForce(books, '02', amount);
        await books.accepted('2026-01');
        await settle(books, '2026-01', '2026-01-31');
        expect(await rowsOf(books, '02')).toEqual([...rows]);
      }
  });

  test('VAT booked in a month without a return, after the next one was filed', async () => {
    const books = await start();
    await month(books, '02', 200);
    await booked(books, '01', 1000);
    await notInForce(books, '03', '1000.00');
    await books.accepted('2026-01');
    await settle(books, '2026-01', '2026-01-31');
    // February's return, filed, never carried January's VAT: a person looks at the difference.
    expect((await only(books, '03')).code).toBe('VAT_BALANCE_DIFFERS');
  });

  const onPaper = (books: RegularizationBooks, mm: string, payable: number, day: string) =>
    books.filedOutside(`2026-${mm}`, {
      payable,
      negative: 0,
      refundRequested: false,
      booksComplete: true,
      submittedOn: day,
    });
  const uncarriedOf = (artifact: Parameters<typeof summaryOf>[0]) =>
    (summaryOf(artifact) as VatReturnSummary).uncarried;

  test('a difference confirmed of a return filed outside covers the month before it only when it is its VAT', async () => {
    const reason = 'Decontul din ianuarie, depus pe hârtie, este cuprins.';
    const covered = await start();
    await booked(covered, '01', 1000);
    await booked(covered, '02', 200);
    await onPaper(covered, '02', 1200, '2026-03-20');
    await settle(covered, '2026-02', '2026-02-28');
    const confirmed = {
      confirmedOutside: [{ period: '2026-02', difference: '1000.00', reason }],
    };
    const march = await covered.prepare('D300', '2026-03', confirmed);
    expect(uncarriedOf(march)).toBeUndefined();
    expect(summaryOf(march).rows.R35_2).toBe(1200);
    await covered.authorize(march.id);
    const april = await covered.prepare('D300', '2026-04');
    expect([uncarriedOf(april), summaryOf(april).rows.R35_2]).toEqual([undefined, 1200]);

    const other = await start();
    await booked(other, '02', 200);
    await onPaper(other, '02', 250, '2026-03-20');
    await settle(other, '2026-02', '2026-02-28');
    await other.accepted('2026-03', {
      confirmedOutside: [{ period: '2026-02', difference: '50.00', reason }],
    });
    await booked(other, '01', 1000);
    expect(uncarriedOf(await other.prepare('D300', '2026-04'))).toEqual({
      period: '2026-01',
      amount: '1000.00',
    });
  });

  test('several months without a return: each is named with its own VAT', async () => {
    const books = await start();
    await booked(books, '01', 1000);
    await rejected(books, '2026-01');
    await booked(books, '02', -1000);
    const { notices } = summaryOf(await books.prepare('D300', '2026-04'));
    expect(uncarriedOf(await books.prepare('D300', '2026-04'))).toEqual({
      period: '2026-01',
      amount: '0.00',
      rejected: true,
      periods: [
        { period: '2026-01', amount: '1000.00', rejected: true },
        { period: '2026-02', amount: '-1000.00' },
      ],
    });
    const { message } = notices![0]!;
    expect(message).toContain(
      'ianuarie 2026 (TVA a perioadei: 1000.00 lei de plată; decont respins',
    );
    expect(message).toContain('februarie 2026 (TVA a perioadei: 1000.00 lei de recuperat)');
    expect(message).not.toContain(' 0.00 lei');
    // The month with the VAT, not the empty one after it, settled or not.
    for (const settled of [false, true]) {
      const one = await start();
      await booked(one, '01', 1000);
      if (settled) await settle(one, '2026-01', '2026-01-31');
      expect(uncarriedOf(await one.prepare('D300', '2026-03'))).toEqual({
        period: '2026-01',
        amount: '1000.00',
      });
    }
  });

  describe('VAT of a month before the opening, booked here', () => {
    const december = async () => {
      const books = await start({ opening: { account: '4423', amount: 500 } });
      await booked(books, '01', 1000);
      const sale = await books.invoice('sale', 'D1', '2026-01-08', { deliveryDate: '2025-12-20' });
      const artifact = await books.prepare('D300', '2026-01', { previous: { unpaid: 500 } });
      return { books, sale, artifact };
    };
    const recorded = (books: RegularizationBooks, booksComplete: boolean) =>
      books.filedOutside('2025-12', {
        payable: 500,
        negative: 0,
        refundRequested: false,
        booksComplete,
        submittedOn: '2026-01-23',
      });
    const storno = (entryId: string, date: string) => ({
      entryId,
      date,
      method: 'red',
      reason: 'TVA din decembrie nu era în decontul depus',
    });
    const complete = 'Toate operațiunile din decont sunt deja înregistrate în xFactura';
    const filing = {
      kind: 'obligation.filed',
      subject: { kind: 'obligation', id: 'D300/2025-12' },
      params: { kind: 'D300', period: '2025-12' },
    };
    /** The difference from the books, once the operations carried in are confirmed. */
    const differs = async (books: RegularizationBooks) => {
      const [carried] = await books.problems('2026-01');
      const { entries } = carried!.details as unknown as { entries: string[] };
      return (await books.problems('2026-01', { confirmedRegularizations: entries })).find(
        ({ code }) => code === 'VAT_BALANCE_DIFFERS',
      );
    };
    type Said = { message: string; details?: { question?: object } };
    /** The note that takes the doubled VAT out, against the opening's account. */
    const corrected = async (books: RegularizationBooks, vat: number, net: number) => {
      // The settlement's own debt, beside the opening's.
      const settled = (await openOn(books, '4423')).find(
        ({ balance }) => Math.abs(Number(balance)) !== 500,
      )!;
      return written(
        books,
        {
          purpose: 'general',
          lines: [
            {
              account: '4423',
              side: 'D',
              amount: vat.toFixed(2),
              openItem: settled.id,
            },
            { account: '704', side: 'D', amount: net.toFixed(2) },
            { account: '1012', side: 'C', amount: (vat + net).toFixed(2) },
          ],
        },
        '2026-01-25',
      );
    };
    /** The storno and the booking again, answering what the app asks. */
    const omitted = async (
      books: RegularizationBooks,
      sale: Awaited<ReturnType<RegularizationBooks['invoice']>>,
    ) => {
      const { s } = books;
      const input = { ...storno(sale.entry!.id, '2026-01-20'), evidenceId: books.evidenceId };
      const asking = await s.propose('ledger.reverse', input);
      const issue = asking.issues.find(({ code }) => code === 'VAT_FILED_CONTENT')!;
      const { id } = await s.invoke<{ id: string }>(
        s.owner,
        'questions.ask',
        (issue.details as { question: object }).question,
      );
      await s.invoke(s.reviewer, 'questions.answer', { questionId: id, value: { held: false } });
      const again = await s.revise('ledger.reverse', asking, input);
      expect(again.issues.filter(({ severity }) => severity === 'block')).toEqual([]);
      await s.post(
        await s.approve(
          again,
          s.reviewer,
          again.issues.filter(({ severity }) => severity === 'ack').map(({ code }) => code),
        ),
      );
      await books.post('invoices.recognize', { documentId: sale.documentId, account: '704' });
    };

    test('the first return waits, names the document and gives both ways, in order', async () => {
      const { artifact } = await december();
      expect(uncarriedOf(artifact)).toEqual({
        period: '2025-12',
        amount: '210.00',
        beforeOpening: [
          {
            period: '2025-12',
            amount: '210.00',
            documents: [
              { name: 'documentul nr. D1 din 08.01.2026', net: '1000.00', vat: '210.00' },
            ],
          },
        ],
      });
      const notice = summaryOf(artifact).notices![0]! as unknown as Said;
      expect(notice.details?.question).toEqual(filing);
      const { message } = notice;
      expect(message).toContain('jurnalul de vânzări din programul vechi');
      const [held, left] = message.split('\nDacă nu:\n');
      expect(held).toMatch(
        /decembrie 2025[^]*\n- documentul nr\. D1 din 08\.01\.2026: TVA 210\.00 lei\n[^]*\nDacă da:\n1\. .*mai jos.*„Da” la.*\n2\. .*„Regularizare TVA”.*\n3\. .*apare de două ori.*4423 în debit cu 210\.00 lei.*în debit cu 1000\.00 lei.*în credit cu 1210\.00 lei.*\n4\. /,
      );
      expect(left).toMatch(
        /^1\. .*mai jos.*„Nu” la.*\n2\. Stornați.*„Nu”.*\n3\. Înregistrați din nou.*\n4\. /,
      );
      expect(held).toContain(complete);
      expect(message).not.toMatch(/booksComplete|vat\.|confirmed|Întrebări/);
    });

    test('the return filed then held it: recorded, settled, the doubled VAT corrected or confirmed', async () => {
      for (const byNote of [true, false]) {
        const { books } = await december();
        await recorded(books, true);
        await settle(books, '2025-12', '2026-01-10', { offsetCarried: false });
        const problem = await only(books, '01');
        expect(problem.code).toBe('VAT_BALANCE_DIFFERS');
        expect(problem.message).toMatch(
          /documentul nr\. D1[^]*Dacă da:\n.*notă contabilă[^]*confirmați diferența.*pe 4423 rămân 210\.00 lei[^]*Dacă nu:\nNu confirmați[^]*Stornați regularizarea/,
        );
        const { difference, question } = problem.details as unknown as {
          difference: string;
          question: object;
        };
        expect(difference).toBe('-210.00');
        expect(question).toEqual(filing);
        if (byNote) await corrected(books, 210, 1000);
        const confirmed = { difference, reason: 'TVA din decembrie este în soldul preluat.' };
        const january = await rowsOf(books, '01', byNote ? {} : { confirmedBalance: confirmed });
        expect([january[0], january[3]]).toEqual([500, 1500]);
      }
    });

    test('the return filed then left it out: recorded, reversed, booked again in January', async () => {
      const { books, sale } = await december();
      await recorded(books, false);
      await omitted(books, sale);
      const january = summaryOf(await books.confirmed('2026-01'));
      expect([january.rows.R35_2, january.balances.R41_2]).toEqual([500, 1710]);
    });

    test('a storno waits until the return filed then is recorded, and asks for it', async () => {
      for (const booksComplete of [true, false]) {
        const { books, sale } = await december();
        const input = { ...storno(sale.entry!.id, '2026-01-20'), evidenceId: books.evidenceId };
        const asking = await books.s.propose('ledger.reverse', input);
        const issue = asking.issues.find(({ code }) => code === 'VAT_RETURN_UNSTATED')!;
        expect(issue.severity).toBe('block');
        expect(issue.message).toMatch(
          /decembrie 2025[^]*mai jos[^]*nu este încă depus, stornați operațiunea după depunere\.$/,
        );
        expect((issue.details as { question: object }).question).toEqual(filing);
        await recorded(books, booksComplete);
        const again = await books.s.revise('ledger.reverse', asking, input);
        const codes = again.issues.map(({ code }) => code);
        expect(codes).not.toContain('VAT_RETURN_UNSTATED');
        expect(codes).toContain(booksComplete ? 'VAT_REGULARIZED' : 'VAT_FILED_CONTENT');
      }
    });

    test('refused, answered beside the refusal, then the same proposal evaluated again: accepted', async () => {
      const { books, sale } = await december();
      const { s } = books;
      await recorded(books, false);
      const late = await books.document('sale', 'D2', '2026-01-09', { deliveryDate: '2025-12-21' });
      const cases = [
        ['invoices.recognize', { documentId: late.id, account: '704' }],
        [
          'ledger.reverse',
          { ...storno(sale.entry!.id, '2026-01-20'), evidenceId: books.evidenceId },
        ],
      ] as const;
      for (const [treatment, input] of cases) {
        const refused = await s.invoke<ProposalView>(s.owner, `${treatment}.propose`, input);
        expect(refused.status).toBe('blocked');
        const asked = refused.issues.find(({ code }) => code === 'VAT_FILED_CONTENT')!;
        const { id } = await s.invoke<{ id: string }>(
          s.owner,
          'questions.ask',
          (asked.details as { question: object }).question,
        );
        await s.invoke(s.owner, 'questions.answer', { questionId: id, value: { held: false } });
        // What the card shows and sends back: the stored version, its input as it was.
        const shown = await s.invoke<ProposalView>(s.owner, 'proposals.get', { id: refused.id });
        const again = await s.invoke<ProposalView>(s.owner, 'proposals.revise', {
          proposalId: shown.id,
          version: shown.version,
          input: shown.input,
        });
        expect(again.id).toBe(refused.id);
        expect(again.status).toBe('proposed');
        expect(again.issues.filter(({ severity }) => severity === 'block')).toEqual([]);
      }
    });

    /** Books where the storno came before the return filed then was recorded. */
    const reversedFirst = async () => {
      const { books, sale } = await december();
      await books.post('ledger.reverse', {
        ...storno(await openingEntry(books), '2026-01-01'),
        evidenceId: books.evidenceId,
      });
      await books.post('ledger.reverse', {
        ...storno(sale.entry!.id, '2026-01-20'),
        evidenceId: books.evidenceId,
      });
      await books.opening(
        [
          { account: '5121', side: 'D', amount: '50000.00' },
          { account: '4423', side: 'C', amount: '500.00', newItem: 'vat' },
          { account: '1012', side: 'C', amount: '49500.00' },
        ],
        { newItems: [{ ref: 'vat', partyId: books.authority.id, dueDate: '2026-01-26' }] },
      );
      return { books, sale };
    };

    const taken =
      'Un document a fost stornat, iar stornarea a scăzut TVA din decontul de față, nu din cel pentru decembrie 2025.';
    test('reversed after the return was recorded: the finding says the same of the storno', async () => {
      const { books, sale } = await december();
      await recorded(books, true);
      await settle(books, '2025-12', '2026-01-10', { offsetCarried: false });
      await books.post('ledger.reverse', {
        ...storno(sale.entry!.id, '2026-01-20'),
        evidenceId: books.evidenceId,
      });
      expect((await differs(books))!.message).toContain(taken);
    });

    test('reversed first: booked again and corrected where the return held it, never confirmed', async () => {
      const { books, sale } = await reversedFirst();
      const waiting = await books.prepare('D300', '2026-01', { previous: { unpaid: 500 } });
      const { message } = summaryOf(waiting).notices!.find(
        ({ code }) => code === 'PREVIOUS_NOT_IN_FORCE',
      )!;
      expect(message).toMatch(
        /D1.*stornat[^]*Dacă da:\n1\. .*„Da” la[^]*\n2\. Înregistrați din nou[^]*\nDacă nu:\nNu confirmați/,
      );
      expect(message).toContain(taken);
      await recorded(books, true);
      await settle(books, '2025-12', '2026-01-10', { offsetCarried: false });
      const stopped = await only(books, '01');
      expect(stopped.code).toBe('VAT_BALANCE_DIFFERS');
      expect(stopped.message).toMatch(
        /Dacă da:\n1\. Înregistrați din nou[^]*Dacă nu:\nNu confirmați/,
      );
      expect(stopped.message).toContain(taken);
      expect(stopped.message).not.toMatch(/este corect/);
      await books.post('invoices.recognize', { documentId: sale.documentId, account: '704' });
      const doubled = (await differs(books))!;
      expect(doubled.message).toMatch(/Dacă da:\n1\. TVA apare de două ori/);
      expect(doubled.message).toMatch(/Dacă nu:\nNu confirmați/);
      expect(doubled.message).not.toContain('Stornați înregistrarea');
      await corrected(books, 210, 1000);
      const january = summaryOf(await books.confirmed('2026-01'));
      expect([january.rows.R35_2, january.balances.R41_2]).toEqual([500, 1500]);
    });

    test('two documents, one in the return: only the other is reversed, only the first corrected', async () => {
      const { books } = await december();
      const missing = await books.invoice('sale', 'D2', '2026-01-09', {
        deliveryDate: '2025-12-21',
        net: '500.00',
        tax: '105.00',
        gross: '605.00',
      });
      const waiting = await books.prepare('D300', '2026-01', { previous: { unpaid: 500 } });
      expect(summaryOf(waiting).notices![0]!.message).toMatch(
        /- documentul nr\. D1 .*: TVA 210\.00 lei\n- documentul nr\. D2 .*: TVA 105\.00 lei\n[^]*Dacă numai unele:\n1\. .*„Nu” la.*\n2\. .*numai documentele care lipseau.*\n3\. .*„Regularizare TVA”.*\n4\. .*numai pentru documentele cuprinse/,
      );
      await recorded(books, false);
      await omitted(books, missing);
      await settle(books, '2025-12', '2026-01-21', { offsetCarried: false });
      const problem = (await differs(books))!;
      expect(problem.message).toContain('documentul nr. D1');
      expect(problem.message).not.toContain('D2');
      await corrected(books, 210, 1000);
      const january = summaryOf(await books.confirmed('2026-01'));
      expect([january.rows.R35_2, january.balances.R41_2]).toEqual([500, 1605]);
    });

    test('two documents in the return, one already corrected: the other alone is named', async () => {
      const { books } = await december();
      await books.invoice('sale', 'D2', '2026-01-09', {
        deliveryDate: '2025-12-21',
        net: '500.00',
        tax: '105.00',
        gross: '605.00',
      });
      await recorded(books, true);
      await settle(books, '2025-12', '2026-01-21', { offsetCarried: false });
      expect((await only(books, '01')).message).toContain('D2');
      await corrected(books, 210, 1000);
      const { message } = await only(books, '01');
      expect(message).toContain('documentul nr. D2');
      expect(message).not.toContain('D1');
    });

    test('an opening without VAT: the document is named the same way', async () => {
      const books = await start();
      await books.invoice('sale', 'D1', '2026-01-08', { deliveryDate: '2025-12-20' });
      const { message } = summaryOf(await books.prepare('D300', '2026-01')).notices![0]!;
      expect(message).toMatch(/documentul nr\. D1[^]*Dacă da:/);
    });

    test('two months before the opening: both documents, the steps once', async () => {
      const { books } = await december();
      await books.invoice('sale', 'D0', '2026-01-07', { deliveryDate: '2025-11-20' });
      const waiting = await books.prepare('D300', '2026-01', { previous: { unpaid: 500 } });
      const { message } = summaryOf(waiting).notices![0]!;
      expect(message).toMatch(/D0[^]*D1/);
      expect(message.match(/\nDacă da/g)).toHaveLength(1);
    });

    test('without the previous balance, as on the screen: the refusal asks for the return', async () => {
      const { books } = await december();
      const problem = (await books.problems('2026-01')).find(
        ({ code }) => code === 'OPENING_VAT_UNITEMIZED',
      )!;
      expect((problem as unknown as Said).details?.question).toEqual(filing);
      expect(problem.message).toMatch(/documentul nr\. D1[^]*Dacă da:/);
    });

    test('left out, and found only after the settlement', async () => {
      const { books, sale } = await december();
      await recorded(books, true);
      const settlement = await settle(books, '2025-12', '2026-01-10', { offsetCarried: false });
      expect((await only(books, '01')).code).toBe('VAT_BALANCE_DIFFERS');
      await recorded(books, false);
      await books.post('ledger.reverse', {
        ...storno(settlement.entry!.id, '2026-01-10'),
        evidenceId: books.evidenceId,
      });
      await omitted(books, sale);
      const january = summaryOf(await books.confirmed('2026-01'));
      expect([january.rows.R35_2, january.balances.R41_2]).toEqual([500, 1710]);
    });

    /** December's sale settled here beside an opening due on a day, as the return filed then had it. */
    const settledAgain = async (amount: number, due: string, results = 0) => {
      const books = await start({ opening: { account: '4423', amount, due, results } });
      await booked(books, '01', 1000);
      await books.invoice('sale', 'D1', '2026-01-08', { deliveryDate: '2025-12-20' });
      await books.filedOutside('2025-12', {
        payable: amount,
        negative: 0,
        refundRequested: false,
        booksComplete: true,
        submittedOn: '2026-01-23',
      });
      const before = new Set((await openOn(books, '4423')).map(({ id }) => id));
      await settle(books, '2025-12', '2026-01-10', { offsetCarried: false });
      const items = await openOn(books, '4423');
      const itemOf = (on: 'opening' | 'settlement') =>
        items.find(({ id }) => before.has(id) === (on === 'opening'))!.id;
      const note = (on: 'opening' | 'settlement') =>
        written(
          books,
          {
            purpose: 'general',
            lines: [
              {
                account: '4423',
                side: 'D',
                amount: '210.00',
                openItem: itemOf(on),
              },
              { account: '704', side: 'D', amount: '1000.00' },
              { account: '1012', side: 'C', amount: '1210.00' },
            ],
          },
          '2026-01-25',
        );
      return { books, note, itemOf };
    };

    test('the note names the debt it belongs to', async () => {
      const { books } = await settledAgain(500, '2026-01-26');
      expect((await differs(books))!.message).toContain(
        '4423 în debit cu 210.00 lei (pe poziția deschisă de „Regularizare TVA” pentru decembrie 2025, nu pe cea preluată la deschidere; dacă aceasta este deja închisă de o plată, pe cea rămasă), contul de venituri',
      );
    });

    /** January's difference from the books and, once confirmed, its rd. 38. */
    const stopped = async (books: RegularizationBooks) => {
      const said = (await differs(books))!;
      expect(said.message).toContain('documentul nr. D1');
      const { difference } = said.details as unknown as { difference: string };
      const confirmedBalance = { difference, reason: 'TVA din decembrie este în soldul preluat.' };
      const january = summaryOf(await books.confirmed('2026-01', { confirmedBalance }));
      return [difference, january.rows.R35_2 ?? 0];
    };

    test('an opening that carries expenses and revenue is no note', async () => {
      const plain = await start({ opening: { account: '4423', amount: 500, results: 300 } });
      await booked(plain, '01', 1000);
      await recorded(plain, true);
      expect((await rowsOf(plain, '01'))[3]).toBe(1500);
      const { books, note } = await settledAgain(500, '2026-01-26', 300);
      expect(await stopped(books)).toEqual(['-210.00', 500]);
      await note('settlement');
      expect(summaryOf(await books.confirmed('2026-01')).balances.R41_2).toBe(1500);
    });

    test('a debt cancelled to revenue on the opening is no note either', async () => {
      for (const cancelled of [200, 210, 500]) {
        const { books, itemOf } = await settledAgain(500, '2026-01-26');
        const amount = cancelled.toFixed(2);
        await written(
          books,
          {
            purpose: 'general',
            lines: [
              { account: '4423', side: 'D', amount, openItem: itemOf('opening') },
              { account: '7588', side: 'C', amount },
            ],
          },
          '2026-01-25',
        );
        expect([cancelled, ...(await stopped(books))]).toEqual([
          cancelled,
          '-210.00',
          500 - cancelled,
        ]);
      }
    });

    test('a note in red counts as the one in black', async () => {
      const { books, itemOf } = await settledAgain(500, '2026-01-26');
      await written(
        books,
        {
          purpose: 'general',
          lines: [
            { account: '4423', side: 'C', amount: '-210.00', openItem: itemOf('settlement') },
            { account: '704', side: 'C', amount: '-1000.00' },
            { account: '1012', side: 'C', amount: '1210.00' },
          ],
        },
        '2026-01-25',
      );
      expect(summaryOf(await books.confirmed('2026-01')).balances.R41_2).toBe(1500);
    });

    test('paid with the doubled VAT as well: January is right and says what was overpaid', async () => {
      for (const paid of [710, 500]) {
        const { books, note } = await settledAgain(500, '2026-01-26');
        if (paid === 500) await note('settlement');
        await payer(books)(paid, 1, '20');
        const { balances, notices } = summaryOf(await books.confirmed('2026-01'));
        expect([paid, balances.R41_2]).toEqual([paid, 1000]);
        const said = (notices ?? []).find(({ code }) => code === 'VAT_BEFORE_OPENING_PAID');
        if (paid === 500) expect(said).toBeUndefined();
        else
          expect(said!.message).toMatch(
            /depășesc cu 210\.00 lei[^]*decembrie 2025[^]*\n- documentul nr\. D1/,
          );
      }
    });

    test('the note put on either debt: the returns after are the same', async () => {
      for (const due of ['2026-01-25', '2026-05-25'])
        for (const on of ['settlement', 'opening'] as const) {
          const { books, note } = await settledAgain(500, due);
          await note(on);
          const january = await books.confirmed('2026-01');
          expect([due, on, summaryOf(january).balances.R41_2]).toEqual([due, on, 1500]);
          await books.authorize(january.id);
          await books.step(january.id, ...books.filing, 'accepted');
          await settle(books, '2026-01', '2026-01-31', { offsetCarried: true });
          await booked(books, '02', 100);
          const february = summaryOf(await books.confirmed('2026-02'));
          expect([due, on, february.balances.R41_2]).toEqual([due, on, 1600]);
        }
    });

    test('the opening paid and no note: the doubled VAT is named whatever the due dates', async () => {
      for (const due of ['2026-01-25', '2026-01-26', '2026-05-25']) {
        const { books, note } = await settledAgain(500, due);
        await payer(books)(500, 1, '20');
        const said = (await differs(books))!;
        expect(said.message).toMatch(/documentul nr\. D1[^]*Dacă da:\n1\. TVA apare de două ori/);
        const { difference } = said.details as unknown as { difference: string };
        expect([due, difference]).toEqual([due, '-210.00']);
        const agreed = await books.confirmed('2026-01', {
          confirmedBalance: { difference, reason: 'TVA din decembrie este în soldul preluat.' },
        });
        const january = summaryOf(agreed);
        expect([due, january.rows.R35_2 ?? 0, january.balances.R41_2]).toEqual([due, 0, 1000]);
        // The note closes what the payment left open, and nothing differs any more.
        if (due === '2026-01-25') {
          await note('settlement');
          expect(summaryOf(await books.confirmed('2026-01')).balances.R41_2).toBe(1000);
          continue;
        }
        await books.authorize(agreed.id);
        await books.step(agreed.id, ...books.filing, 'accepted');
        await settle(books, '2026-01', '2026-01-31', { offsetCarried: true });
        await booked(books, '02', 100);
        expect(summaryOf(await books.confirmed('2026-02')).balances.R41_2).toBe(1100);
      }
    });

    test('a January filed on paper below the books by as much as the opening: asked, never assumed', async () => {
      for (const carried of [true, false]) {
        const books = await start({ opening: { account: '4423', amount: 210 } });
        await booked(books, '01', 1000);
        const sale = await books.invoice('sale', 'D1', '2026-01-08', {
          deliveryDate: '2025-12-20',
        });
        const filed = { negative: 0, refundRequested: false };
        await books.filedOutside('2025-12', {
          ...filed,
          payable: 210,
          booksComplete: false,
          submittedOn: '2026-01-23',
        });
        await omitted(books, sale);
        await books.filedOutside('2026-01', { ...filed, payable: 1210, booksComplete: true });
        await settle(books, '2026-01', '2026-01-31', { offsetCarried: true });
        await booked(books, '02', 100);
        const differences = (await books.problems('2026-02')).find(
          ({ code }) => code === 'OUTSIDE_VAT_DIFFERS',
        )!.details as unknown as { differences: { period: string; difference: string }[] };
        const confirmedOutside = differences.differences.map(({ period, difference }) => ({
          period,
          difference,
          reason: 'Verificat pe decontul depus la ANAF',
        }));
        const asked = (await books.problems('2026-02', { confirmedOutside })).find(
          ({ code }) => code === 'VAT_FILED_CARRIED',
        )!;
        expect(asked.message).toContain('TVA din documente de dinaintea preluării');
        const { question } = asked.details as unknown as { question: object };
        const { id } = await books.s.invoke<{ id: string }>(
          books.s.owner,
          'questions.ask',
          question,
        );
        await books.s.invoke(books.s.reviewer, 'questions.answer', {
          questionId: id,
          value: { carried },
        });
        const february = await books.confirmed('2026-02', { confirmedOutside });
        expect(summaryOf(february).balances.R41_2).toBe(1310);
        await books.authorize(february.id);
        await books.step(february.id, ...books.filing, 'accepted');
        await settle(books, '2026-02', '2026-02-28', { offsetCarried: true });
        // Its payment lowers rd. 38 only where January carried it.
        await payer(books)(210, 3, '20');
        const march = summaryOf(await books.confirmed('2026-03'));
        expect([carried, march.rows.R35_2]).toEqual([carried, carried ? 1100 : 1310]);
      }
    });
  });

  test('one month without a return after an unpaid one: the message gives its own VAT', async () => {
    const books = await start();
    await month(books, '01', 1000);
    await booked(books, '02', -1000);
    const artifact = await books.prepare('D300', '2026-03');
    expect(uncarriedOf(artifact)).toMatchObject({ period: '2026-02', amount: '0.00' });
    const { message } = summaryOf(artifact).notices![0]!;
    expect(message).toContain('TVA a perioadei este de 1000.00 lei de recuperat');
    expect(message).not.toContain(' 0.00 lei');
  });

  test('registered in the middle of a quarter, or books open on their first day: the first returns do not wait', async () => {
    for (const [registeredOn, first, next, quarterly] of [
      ['2026-04-01', '2026-04', '2026-05', false],
      ['2026-05-01', '2026-05', '2026-06', false],
      ['2026-04-01', '2026-Q2', '2026-Q3', true],
      ['2026-05-01', '2026-Q2', '2026-Q3', true],
      ['2026-01-01', '2026-Q1', '2026-Q2', true],
    ] as const) {
      const books = await start({ quarterly });
      await books.fact('vat.status', 'non_vat', '2026-01-01');
      if (registeredOn !== '2026-01-01') {
        await books.fact('vat.eu', 'special', '2026-01-01');
        await special(books, 'DE-1', '2026-03-15', 210);
      }
      await books.fact('vat.status', 'normal_vat', registeredOn);
      const month = first.includes('Q') ? Number(first.at(-1)) * 3 : Number(first.slice(5));
      const mm = String(month).padStart(2, '0');
      await books.invoice('sale', 'M1', `2026-${mm}-10`);
      const one = await books.accepted(first);
      expect(uncarriedOf(one)).toBeUndefined();
      expect(summaryOf(one).balances.R41_2).toBe(210);
      await settle(books, first, lastDay(month));
      const two = await books.prepare('D300', next);
      expect(uncarriedOf(two)).toBeUndefined();
      expect(summaryOf(two).rows.R35_2).toBe(210);
    }
  });

  test('a month without a return says nothing where it holds no VAT, or its return was filed on paper', async () => {
    const empty = await start();
    await booked(empty, '03', 200);
    const none = summaryOf(await empty.prepare('D300', '2026-03'));
    expect([none.notices ?? [], none.balances.R41_2]).toEqual([[], 200]);

    const small = await start();
    await booked(small, '01', 0.6);
    await booked(small, '02', 200);
    expect(summaryOf(await small.prepare('D300', '2026-02')).notices ?? []).toEqual([]);

    const paper = await start();
    await booked(paper, '01', 1000);
    await rejected(paper, '2026-01');
    await booked(paper, '02', 200);
    await paper.filedOutside('2026-01', {
      payable: 1000,
      negative: 0,
      refundRequested: false,
      booksComplete: true,
    });
    await settle(paper, '2026-01', '2026-01-31');
    expect(await rowsOf(paper, '02')).toEqual([1000, 0, 0, 1200, 0]);
  });

  test('a note a return has counted explains nothing in the next ones', async () => {
    const books = await start();
    await month(books, '01', 1000);
    await written(
      books,
      {
        purpose: 'general',
        lines: [
          {
            account: '4423',
            side: 'D',
            amount: '1000.00',
            openItem: await openItem(books, '4423'),
          },
          { account: '5121', side: 'C', amount: '1000.00' },
        ],
      },
      '2026-02-20',
    );
    await month(books, '02', 200);
    expect((await rowsOf(books, '03'))[0]).toBe(200);
    await books.s.db.client.execute('DROP TRIGGER inv_acc_artifact_events_no_update');
    await books.s.db.write((tx) =>
      tx.run(sql`update acc_artifact_events
        set detail = json_set(detail, '$.balances.R41_2', 1200)
        where state = 'prepared' and json_extract(detail, '$.period') = '2026-02'`),
    );
    expect((await only(books, '03')).code).toBe('VAT_BALANCE_DIFFERS');
  });

  test('a difference confirmed, then paid as declared, stops no later return', async () => {
    const books = await start();
    await month(books, '01', 210);
    await books.s.db.client.execute('DROP TRIGGER inv_acc_artifact_events_no_update');
    await books.s.db.write((tx) =>
      tx.run(sql`update acc_artifact_events
        set detail = json_set(detail, '$.balances.R41_2', 710) where state = 'prepared'`),
    );
    const reason = 'Fișa pe plătitor arată 710 lei.';
    await month(books, '02', 0, { confirmedBalance: { difference: '500.00', reason } });
    await payer(books)(710, 3);
    expect((await month(books, '03', 300)).id).toBeString();
    for (const mm of ['04', '05']) {
      const { rows, notices } = summaryOf(await month(books, mm, 0));
      expect(rows.R35_2).toBe(300);
      // The reason as first given, however many returns repeat it.
      expect(notices![0]!.message.split('decontul precedent').length).toBe(2);
      expect(notices![0]!.message).toContain(reason);
    }
  });

  test('a decision set off before the month’s return: the note waits for it', async () => {
    const books = await start();
    await month(books, '01', -800);
    await decide(books, 'principal', 500, '2026-02-10');
    const lines = [
      { account: '4423', side: 'D', amount: '500.00', openItem: await openItem(books, '4423') },
      { account: '4424', side: 'C', amount: '500.00', openItem: await openItem(books, '4424') },
    ];
    const { entry } = await written(books, { purpose: 'general', lines }, '2026-02-27');
    const confirmedBalance = { difference: '-500.00', reason: 'Compensare făcută de ANAF.' };
    for (const extra of [{}, { confirmedBalance }])
      expect((await only(books, '02', extra)).code).toBe('VAT_OFFSET_EARLY');
    await books.post('ledger.reverse', {
      entryId: entry!.id,
      date: '2026-02-27',
      method: 'red',
      reason: 'Se înregistrează după decont',
      evidenceId: books.evidenceId,
    });
    await month(books, '02', 0);
    await written(books, { purpose: 'general', lines }, '2026-03-02', 'NC-ANAF');
    expect(await rowsOf(books, '03')).toEqual([0, 0, 300, 0, 300]);
  });

  test('a decision taken by VAT to recover, then annulled: nobody paid it', async () => {
    const books = await start();
    const { entry } = await decide(books, 'principal', 500, '2026-01-20');
    await month(books, '01', -800);
    await books.post('ledger.reverse', {
      entryId: entry!.id,
      date: '2026-02-05',
      method: 'red',
      reason: 'Decizie anulată de ANAF',
      evidenceId: books.evidenceId,
    });
    const { balances, notices } = summaryOf(await month(books, '02', 0));
    expect(balances.R42_2).toBe(300);
    expect(notices![0]!.message).toContain('apoi anulată');
    expect(notices![0]!.message).not.toContain('plătită');
    await month(books, '03', 1000);
    expect((await rowsOf(books, '04'))[0]).toBe(200);
  });
});

describe('what a facility left out beside the money and the notes of the books', () => {
  type Asked = { code: string; details?: { question?: unknown } };
  const answer = async (books: RegularizationBooks, problem: Asked | undefined, value: object) => {
    const { id } = await books.s.invoke<{ id: string }>(
      books.s.owner,
      'questions.ask',
      problem!.details!.question,
    );
    await books.s.invoke(books.s.reviewer, 'questions.answer', { questionId: id, value });
  };
  const reason = 'Conform deciziei de eșalonare.';
  const booked = (books: RegularizationBooks, mm: string, vat: number) =>
    books.invoice(vat > 0 ? 'sale' : 'purchase', `S${mm}`, `2026-${mm}-10`, {
      net: (Math.abs(vat) / 0.21).toFixed(2),
      tax: Math.abs(vat).toFixed(2),
      gross: (Math.abs(vat) / 0.21 + Math.abs(vat)).toFixed(2),
    });
  /** A month's VAT declared and settled; `stated`: the answer its return waits for. */
  const month = async (
    books: RegularizationBooks,
    mm: string,
    vat: number,
    { stated, ...extra }: Record<string, unknown> & { stated?: object } = {},
  ) => {
    if (vat) await booked(books, mm, vat);
    if (stated) {
      const [problem, ...others] = await books.problems(`2026-${mm}`, extra);
      expect([problem!.code, others]).toEqual(['VAT_CARRIED_FACILITY', []]);
      await answer(books, problem as Asked, { ...stated, reason });
    }
    const artifact = await books.accepted(`2026-${mm}`, extra);
    if (vat) await settle(books, `2026-${mm}`, lastDay(Number(mm)));
    return artifact;
  };
  const rowsOf = async (books: RegularizationBooks, mm: string, extra = {}) => {
    const { rows } = summaryOf(await books.prepare('D300', `2026-${mm}`, extra));
    return [rows.R35_2 ?? 0, rows.R36_2 ?? 0, rows.R38_2 ?? 0];
  };
  const codes = async (books: RegularizationBooks, mm: string, extra = {}) =>
    (await books.problems(`2026-${mm}`, extra)).map(({ code }) => code);
  /** Pays by a note the VAT of the month due on the 25th of `due`. */
  const byHand = async (
    books: RegularizationBooks,
    due: string,
    amount: number,
    date: string,
    reference: string,
  ) => {
    const items = await books.s.list<{ id: string; account: string; dueDate: string }>(
      books.s.owner,
      'openItems.list',
    );
    const { id } = items.find(
      (item) => item.account === '4423' && item.dueDate.startsWith(`2026-${due}`),
    )!;
    const lines = [
      { account: '4423', side: 'D', amount: amount.toFixed(2), openItem: id },
      { account: '473', side: 'C', amount: amount.toFixed(2) },
    ];
    return written(books, { purpose: 'general', lines }, date, reference);
  };

  /** Files a month's return on paper, never prepared here. */
  const onPaper = async (
    books: RegularizationBooks,
    mm: string,
    vat: number,
    balance: number,
    day: string,
  ) => {
    if (vat) await booked(books, mm, vat);
    await books.filedOutside(`2026-${mm}`, {
      payable: Math.max(balance, 0),
      negative: Math.max(-balance, 0),
      refundRequested: false,
      booksComplete: true,
      submittedOn: day,
    });
    if (vat) await settle(books, `2026-${mm}`, lastDay(Number(mm)));
  };

  test('money paid ahead that a return had counted pays nothing of the sum it left out', async () => {
    for (const kept of [false, true]) {
      const books = await start();
      await booked(books, '01', 840);
      await books.accepted('2026-01');
      await payer(books)(300, 2, '05');
      await settle(books, '2026-01', '2026-01-31');
      await books.fact('tax.facilities', 'rescheduling', '2026-02-10');
      const february = summaryOf(await month(books, '02', 210, { stated: { unpaid: '0' } }));
      expect(february).toMatchObject({ facility: { leftOut: '540' } });
      await books.fact('tax.facilities', 'none', '2026-03-01');
      await decide(books, 'principal', 200, '2026-03-05');
      const [problem, ...others] = await books.problems('2026-03');
      expect([problem!.code, others]).toEqual(['VAT_PAYMENT_UNPLACED', []]);
      const { amount, input } = problem!.details as unknown as { amount: string; input: object };
      const keptAhead = { amount, reason: 'Decizia este contestată la ANAF.' };
      if (!kept) await written(books, input, '2026-03-20');
      const extra = kept ? { keptAhead } : {};
      expect([kept, await rowsOf(books, '03', extra)]).toEqual([kept, [210, 200, 0]]);
      await month(books, '03', 42, extra);
      expect([kept, await rowsOf(books, '04', extra)]).toEqual([kept, [252, 200, 0]]);
    }
  });

  test('a payment the return had read, taken back, is owed on rd. 38 again', async () => {
    const books = await start();
    await month(books, '01', 840);
    const { entry } = await byHand(books, '02', 100, '2026-02-05', 'OP-1');
    await books.fact('tax.facilities', 'rescheduling', '2026-02-10');
    const february = summaryOf(await month(books, '02', 210, { stated: { unpaid: '0' } }));
    expect(february).toMatchObject({ facility: { leftOut: '740' } });
    await books.fact('tax.facilities', 'none', '2026-03-01');
    await byHand(books, '02', 50, '2026-03-10', 'OP-2');
    await books.post('ledger.reverse', {
      entryId: entry!.id,
      date: '2026-03-15',
      method: 'red',
      reason: 'Plata a fost returnată de bancă',
      evidenceId: books.evidenceId,
    });
    expect(await rowsOf(books, '03')).toEqual([310, 0, 0]);
  });

  test('one question at a time of a payment that is above the balance and on a debt carried in part', async () => {
    for (const [ofLeftOut, ahead] of [
      ['500.00', 0],
      ['260.00', 240],
    ] as const) {
      const books = await start();
      await month(books, '01', 840);
      await books.fact('tax.facilities', 'rescheduling', '2026-02-10');
      // 340 carried, which February's own VAT to recover extinguishes; 500 left out.
      await month(books, '02', -340, { stated: { unpaid: '340' } });
      await decide(books, 'interest', 100, '2026-03-05');
      await byHand(books, '02', 600, '2026-03-20', 'OP-1');
      const [asked, ...others] = await books.problems('2026-03');
      expect([asked!.code, others]).toEqual(['VAT_LEFT_OUT_PAID', []]);
      await answer(books, asked as Asked, { ofLeftOut });
      const [unplaced, ...more] = await books.problems('2026-03');
      expect([unplaced!.code, more]).toEqual(['VAT_PAYMENT_UNPLACED', []]);
      const { input } = unplaced!.details as unknown as { input: object };
      await written(books, input, '2026-03-28', 'NC-1');
      await month(books, '03', 700);
      expect([ofLeftOut, await rowsOf(books, '04')]).toEqual([ofLeftOut, [700 - ahead, 0, 0]]);
    }
  });

  test('the note of the interest leaves a payment of the sum left out where it is', async () => {
    const books = await start();
    await month(books, '01', 840);
    await books.fact('tax.facilities', 'rescheduling', '2026-02-10');
    await month(books, '02', 1000, { stated: { unpaid: '0' } });
    await month(books, '03', -600);
    await decide(books, 'interest', 40, '2026-04-05');
    await byHand(books, '03', 440, '2026-04-10', 'OP-1');
    await byHand(books, '02', 300, '2026-04-20', 'OP-2');
    const [problem, ...others] = await books.problems('2026-04');
    expect([problem!.code, others]).toEqual(['VAT_PAYMENT_UNPLACED', []]);
    const { input } = problem!.details as unknown as { input: { lines: object[] } };
    await written(books, input, '2026-04-28', 'NC-1');
    const april = summaryOf(await month(books, '04', 700));
    expect([april.rows.R35_2 ?? 0, april.balances.R41_2, april.notices]).toEqual([
      0,
      700,
      undefined,
    ]);
    expect(await rowsOf(books, '05')).toEqual([700, 0, 0]);
    // 540 of January's 840 are still outside rd. 38.
    expect(await heldOn(books, '4423')).toBe(840 - 300 + 1000 - 440 + 40 + 700);
  });

  test('VAT to recover left out of rd. 41 that ANAF sets against a decision, or pays back', async () => {
    for (const refunded of [false, true]) {
      const books = await start();
      await month(books, '01', -630);
      await books.fact('tax.facilities', 'insolvency', '2026-02-05');
      await month(books, '02', 250, { stated: { negative: '0' } });
      await books.fact('tax.facilities', 'none', '2026-03-01');
      if (!refunded) await decide(books, 'principal', 200, '2026-03-05');
      const credit = { side: 'C', account: '4424', openItem: await openItem(books, '4424') };
      const decision = (await openOn(books, '4423')).find((item) => item.balance === '-200.00');
      const amount = refunded ? '630.00' : '200.00';
      const debit = refunded
        ? { side: 'D', account: '5121' }
        : { side: 'D', account: '4423', openItem: decision!.id };
      await written(
        books,
        {
          purpose: 'general',
          lines: [
            { ...debit, amount },
            { ...credit, amount },
          ],
        },
        '2026-03-20',
      );
      const march = summaryOf(await month(books, '03', 42));
      // Neither an offset made too early nor a note that explains anything.
      expect([refunded, march.rows.R35_2, march.rows.R36_2 ?? 0, march.rows.R38_2 ?? 0]).toEqual([
        refunded,
        250,
        0,
        0,
      ]);
      expect([march.balances.R41_2, march.notices]).toEqual([292, undefined]);
      // Nor is it named as the cause of another difference of the same sum.
      if (refunded) continue;
      await books.s.db.client.execute('DROP TRIGGER inv_acc_artifact_events_no_update');
      await books.s.db.write((tx) =>
        tx.run(sql`update acc_artifact_events
          set detail = json_set(detail, '$.balances.R41_2', 50)
          where state = 'prepared' and json_extract(detail, '$.period') = '2026-02'`),
      );
      expect(await codes(books, '03')).toEqual(['VAT_BALANCE_DIFFERS']);
    }
  });

  /** Sets VAT to recover against a debt by a note of both items, or takes that back by one. */
  const setOff = (
    books: RegularizationBooks,
    [debt, recover]: readonly [string, string],
    amount: number,
    date: string,
    back = false,
  ) => {
    const [debit, credit] = back ? ['C', 'D'] : ['D', 'C'];
    const lines = [
      { account: '4423', side: debit, amount: amount.toFixed(2), openItem: debt },
      { account: '4424', side: credit, amount: amount.toFixed(2), openItem: recover },
    ];
    return written(books, { purpose: 'general', lines }, date, `NC-${date}-${amount}-${back}`);
  };
  const undo = (books: RegularizationBooks, entryId: string, date: string) =>
    books.post('ledger.reverse', {
      entryId,
      date,
      method: 'red',
      reason: 'Compensarea a fost înregistrată greșit',
      evidenceId: books.evidenceId,
    });
  /** January's 630 left out of February's rd. 41, February's own 700 owed. */
  const leftOutOf41 = async () => {
    const books = await start();
    await month(books, '01', -630);
    await books.fact('tax.facilities', 'insolvency', '2026-02-05');
    await month(books, '02', 700, { stated: { negative: '0' } });
    await books.fact('tax.facilities', 'none', '2026-03-01');
    const debt = (await openOn(books, '4423'))[0]!.id;
    const recover = await openItem(books, '4424');
    return { books, debt, recover, both: [debt, recover] as const };
  };

  test('a set-off of the balance left out, taken back and made again, pays its debt once', async () => {
    for (const byNote of [false, true]) {
      const { books, both } = await leftOutOf41();
      const back = async (entryId: string, amount: number, date: string) => {
        if (byNote) await setOff(books, both, amount, date, true);
        else await undo(books, entryId, date);
      };
      const first = await setOff(books, both, 630, '2026-03-10');
      expect([byNote, await rowsOf(books, '03')]).toEqual([byNote, [70, 0, 0]]);
      await back(first.entry!.id, 630, '2026-03-15');
      expect([byNote, await rowsOf(books, '03')]).toEqual([byNote, [700, 0, 0]]);
      const second = await setOff(books, both, 400, '2026-03-20');
      expect([byNote, await rowsOf(books, '03')]).toEqual([byNote, [300, 0, 0]]);
      await month(books, '03', 42);
      // Taken back after March's return read it.
      await back(second.entry!.id, 400, '2026-04-05');
      expect([byNote, await rowsOf(books, '04')]).toEqual([byNote, [742, 0, 0]]);
      await setOff(books, both, 300, '2026-04-10');
      expect([byNote, await rowsOf(books, '04')]).toEqual([byNote, [442, 0, 0]]);
    }
  });

  test('a set-off on a decision taken back leaves the other set-offs where they are', async () => {
    const { books, both, recover } = await leftOutOf41();
    await decide(books, 'principal', 500, '2026-03-05');
    const decision = (await openOn(books, '4423')).find((item) => item.balance === '-500.00')!.id;
    const first = await setOff(books, [decision, recover], 300, '2026-03-10');
    await month(books, '03', 42);
    expect(await rowsOf(books, '04')).toEqual([742, 200, 0]);
    const amount = (bani: number) => bani.toFixed(2);
    await written(
      books,
      {
        purpose: 'general',
        lines: [
          { account: '4423', side: 'D', amount: amount(150), openItem: both[0] },
          { account: '4423', side: 'D', amount: amount(100), openItem: decision },
          { account: '4424', side: 'C', amount: amount(250), openItem: recover },
        ],
      },
      '2026-04-10',
    );
    expect(await rowsOf(books, '04')).toEqual([592, 100, 0]);
    await undo(books, first.entry!.id, '2026-04-15');
    expect(await rowsOf(books, '04')).toEqual([592, 400, 0]);
  });

  test('an ordinary set-off the returns made themselves changes nothing when it is taken back', async () => {
    for (const byNote of [false, true]) {
      const books = await start();
      await month(books, '01', 2100);
      await month(books, '02', -210);
      const both = [await openItem(books, '4423'), await openItem(books, '4424')] as const;
      const { entry } = await setOff(books, both, 210, '2026-03-10');
      expect([byNote, await rowsOf(books, '03')]).toEqual([byNote, [1890, 0, 0]]);
      if (byNote) await setOff(books, both, 210, '2026-03-15', true);
      else await undo(books, entry!.id, '2026-03-15');
      expect([byNote, await rowsOf(books, '03')]).toEqual([byNote, [1890, 0, 0]]);
    }
  });

  test('a note that puts back what was never taken gives nothing back', async () => {
    const { books, both } = await leftOutOf41();
    await setOff(books, both, 50, '2026-03-10', true);
    expect(await rowsOf(books, '03')).toEqual([700, 0, 0]);
  });

  test('an ordinary set-off put back leaves a payment of the sum left out where it is', async () => {
    const books = await start();
    await month(books, '01', 840);
    await books.fact('tax.facilities', 'rescheduling', '2026-02-10');
    await month(books, '02', 1000, { stated: { unpaid: '0' } });
    await books.fact('tax.facilities', 'none', '2026-03-01');
    await month(books, '03', -210);
    const both = [(await openOn(books, '4423'))[0]!.id, await openItem(books, '4424')] as const;
    await byHand(books, '02', 300, '2026-04-05', 'OP-1');
    await setOff(books, both, 210, '2026-04-10');
    expect(await rowsOf(books, '04')).toEqual([790, 0, 0]);
    await setOff(books, both, 210, '2026-04-15', true);
    expect(await rowsOf(books, '04')).toEqual([790, 0, 0]);
  });

  test('a set-off taken back explains no other difference of the same sum', async () => {
    const books = await start();
    await month(books, '01', 2100);
    await month(books, '02', -210);
    const both = [await openItem(books, '4423'), await openItem(books, '4424')] as const;
    const { entry } = await setOff(books, both, 210, '2026-03-10');
    await undo(books, entry!.id, '2026-03-15');
    // The return says 210 more or less than the accounts.
    await books.s.db.client.execute('DROP TRIGGER inv_acc_artifact_events_no_update');
    for (const balance of [1680, 2100]) {
      await books.s.db.write((tx) =>
        tx.run(sql`update acc_artifact_events
          set detail = json_set(detail, '$.balances.R41_2', ${balance})
          where state = 'prepared' and json_extract(detail, '$.period') = '2026-02'`),
      );
      expect([balance, await codes(books, '03')]).toEqual([balance, ['VAT_BALANCE_DIFFERS']]);
    }
  });

  test('a return that leaves a balance out waits while a later settlement has offset it', async () => {
    const books = await start();
    const { s } = books;
    await month(books, '01', -630);
    await books.fact('tax.facilities', 'insolvency', '2026-02-05');
    await booked(books, '02', 250);
    const [problem] = await books.problems('2026-02');
    await answer(books, problem as Asked, { negative: '0', reason });
    const first = await books.prepare('D300', '2026-02');
    await books.authorize(first.id);
    await settle(books, '2026-02', '2026-02-28');
    const reopened = await s.invoke<ActionView>(s.owner, 'declarations.reopen.request', {
      artifactId: first.id,
      reason: 'Se corectează decontul',
    });
    const { id, previewHash } = reopened;
    await s.invoke(s.reviewer, 'actions.approve', { id, previewHash });
    await s.invoke(s.reviewer, 'actions.execute', { id });
    const second = await s.invoke<{ id: string }>(s.owner, 'declarations.prepare', {
      kind: 'D300',
      period: '2026-02',
      supersedesId: first.id,
      options: {
        declarant: { lastName: 'Popescu', firstName: 'Ana', role: 'Administrator' },
        caen: '6201',
        bank: 'Banca Exemplu',
        account: iban,
        refundRequested: false,
      },
    });
    await booked(books, '03', 100);
    const offset = await settle(books, '2026-03', '2026-03-31', { offsetCarried: true });
    const findings = async () =>
      (
        (
          await s.invoke<ActionView>(s.owner, 'declarations.authorize.request', {
            artifactId: second.id,
          })
        ).preview as { findings: { code: string; message: string }[] }
      ).findings;
    const [finding, ...others] = await findings();
    expect([finding?.code, others]).toEqual(['VAT_OFFSET_NOT_CARRIED', []]);
    for (const part of [`Nota nr. ${offset.entry!.number} `, '31.03.2026', '100.00 lei'])
      expect(finding!.message).toContain(part);
    await undo(books, offset.entry!.id, '2026-03-31');
    await books.authorize(second.id);
    await settle(books, '2026-03', '2026-03-31', { offsetCarried: true, round: 2 });
    await books.fact('tax.facilities', 'none', '2026-03-01');
    expect(await rowsOf(books, '03')).toEqual([250, 0, 0]);
    expect([await heldOn(books, '4423'), await heldOn(books, '4424')]).toEqual([350, -630]);
  });

  test('notes with their sides swapped, corrected or not, count what the item has taken in all', async () => {
    // Each note's sum, negative where it puts back, and rd. 38 after it.
    for (const notes of [
      [
        [-300, 700],
        [600, 400],
      ],
      [
        [-50, 700],
        [50, 700],
      ],
      [
        [100, 600],
        [-150, 700],
        [630, 120],
      ],
    ]) {
      const { books, both } = await leftOutOf41();
      for (const [n, [amount, owed]] of notes.entries()) {
        await setOff(books, both, Math.abs(amount!), `2026-03-1${n}`, amount! < 0);
        expect([notes, n, await rowsOf(books, '03')]).toEqual([notes, n, [owed, 0, 0]]);
      }
    }
    const { books, both } = await leftOutOf41();
    const { entry } = await setOff(books, both, 200, '2026-03-10');
    await setOff(books, both, 200, '2026-03-11', true);
    await undo(books, entry!.id, '2026-03-12');
    expect(await rowsOf(books, '03')).toEqual([700, 0, 0]);
  });

  test('the same on a debt left out of rd. 38: a swapped note, then the one that corrects it', async () => {
    const books = await start();
    await month(books, '01', 840);
    await books.fact('tax.facilities', 'rescheduling', '2026-02-10');
    await month(books, '02', 700, { stated: { unpaid: '0' } });
    await books.fact('tax.facilities', 'none', '2026-03-01');
    const debt = (await openOn(books, '4423'))[0]!.id;
    const note = (debit: string, credit: string, amount: string, date: string) =>
      written(
        books,
        {
          purpose: 'general',
          lines: [
            { account: '4423', side: debit, amount, openItem: debt },
            { account: '473', side: credit, amount },
          ],
        },
        date,
        `NC-${date}`,
      );
    await note('C', 'D', '300.00', '2026-03-10');
    // The note adds a debt no return left out.
    expect(await rowsOf(books, '03')).toEqual([1000, 0, 0]);
    await note('D', 'C', '600.00', '2026-03-12');
    expect(await rowsOf(books, '03')).toEqual([700, 0, 0]);
  });

  test('payments of a debt left out, put back, reversed and made again, count what is left in all', async () => {
    // Payments, below zero put back by a note; `undo`: the one reversed at the end.
    for (const { notes, reversed, owed } of [
      { notes: [557, -456], reversed: 0, owed: 700 + 456 },
      { notes: [-277, 291, 400], reversed: 1, owed: 700 },
    ]) {
      const books = await start();
      await month(books, '01', 840);
      await books.fact('tax.facilities', 'rescheduling', '2026-02-10');
      await month(books, '02', 700, { stated: { unpaid: '0' } });
      await books.fact('tax.facilities', 'none', '2026-03-01');
      const debt = (await openOn(books, '4423'))[0]!.id;
      const made: string[] = [];
      for (const [n, sum] of notes.entries()) {
        const [side, other] = sum > 0 ? ['D', 'C'] : ['C', 'D'];
        const amount = Math.abs(sum).toFixed(2);
        const lines = [
          { account: '4423', side, amount, openItem: debt },
          { account: '473', side: other, amount },
        ];
        const input = { purpose: 'general', lines };
        const { entry } = await written(books, input, `2026-03-1${n}`, `NC-${n}`);
        made.push(entry!.id);
      }
      await undo(books, made[reversed]!, '2026-03-20');
      expect([notes, await rowsOf(books, '03')]).toEqual([notes, [owed, 0, 0]]);
    }
  });

  test('a storno of a note the return had read gives nothing of the balance it left out', async () => {
    const books = await start();
    await month(books, '01', -630);
    const recover = await openItem(books, '4424');
    const lines = [
      { account: '473', side: 'D', amount: '100.00' },
      { account: '4424', side: 'C', amount: '100.00', openItem: recover },
    ];
    const { entry } = await written(books, { purpose: 'general', lines }, '2026-02-03');
    await books.fact('tax.facilities', 'insolvency', '2026-02-05');
    await month(books, '02', 700, { stated: { negative: '0' } });
    await books.fact('tax.facilities', 'none', '2026-03-01');
    const debt = (await openOn(books, '4423'))[0]!.id;
    await undo(books, entry!.id, '2026-03-05');
    await setOff(books, [debt, recover], 630, '2026-03-10');
    expect((await rowsOf(books, '03'))[0]).toBe(70);
  });

  test('VAT to recover the return took off the VAT payable, set against a decision instead', async () => {
    const books = await start();
    await month(books, '01', 500);
    await decide(books, 'principal', 195, '2026-02-05');
    await month(books, '02', -48);
    const decision = (await openOn(books, '4423')).find((item) => item.balance === '-195.00')!.id;
    expect(await rowsOf(books, '03')).toEqual([452, 195, 0]);
    await setOff(books, [decision, await openItem(books, '4424')], 48, '2026-03-10');
    expect(await rowsOf(books, '03')).toEqual([500, 147, 0]);
    await month(books, '03', 10);
    expect(await rowsOf(books, '04')).toEqual([510, 147, 0]);
  });

  test('VAT to recover set against a decision the returns had offset, then taken back', async () => {
    for (const byNote of [false, true]) {
      const books = await start();
      await month(books, '01', 0);
      const { documentId } = await decide(books, 'principal', 500, '2026-02-05');
      expect(documentId).toBeTruthy();
      await month(books, '02', -210);
      expect(await rowsOf(books, '03')).toEqual([0, 290, 0]);
      const both = [await openItem(books, '4423'), await openItem(books, '4424')] as const;
      const { entry } = await setOff(books, both, 210, '2026-03-10');
      expect([byNote, await rowsOf(books, '03')]).toEqual([byNote, [0, 290, 0]]);
      if (byNote) await setOff(books, both, 200, '2026-03-12', true);
      else await undo(books, entry!.id, '2026-03-12');
      expect([byNote, await rowsOf(books, '03')]).toEqual([byNote, [0, 290, 0]]);
    }
  });

  test('money on a decision that is not outstanding is the decision’s, never the VAT’s', async () => {
    const pays = (books: RegularizationBooks, item: string, amount: number, date: string) =>
      written(
        books,
        {
          purpose: 'general',
          lines: [
            { account: '4423', side: 'D', amount: amount.toFixed(2), openItem: item },
            { account: '473', side: 'C', amount: amount.toFixed(2) },
          ],
        },
        date,
        `OP-${date}-${amount}`,
      );
    /** A decision of 500, of which February's VAT to recover took 200, and March's own 700. */
    const suspended = async (until?: string, before = 0) => {
      const books = await start();
      await month(books, '01', 0);
      const { documentId } = await decide(books, 'principal', 500, '2026-02-05');
      const item = await openItem(books, '4423');
      await month(books, '02', -200);
      if (before) await pays(books, item, before, '2026-03-03');
      await standingOf(books, documentId, suspension(books, '2026-03-06', until));
      await month(books, '03', 700);
      return { books, item, documentId };
    };
    for (const [name, until, decision] of [
      ['suspended', undefined, 0],
      ['ended', '2026-05-08', 1],
    ] as const) {
      for (const amount of [100, 300, 400, 500]) {
        const { books, item } = await suspended(until);
        await pays(books, item, amount, '2026-04-12');
        // Above the 300 the decision still held, the VAT it was set against is paid.
        expect([name, amount, await rowsOf(books, '04')]).toEqual([
          name,
          amount,
          [700 - Math.max(amount - 300, 0), decision * Math.max(300 - amount, 0), 0],
        ]);
      }
      // Paid before the suspension.
      const early = await suspended(until, 100);
      expect([name, await rowsOf(early.books, '04')]).toEqual([name, [700, decision * 200, 0]]);
      await pays(early.books, early.item, 250, '2026-04-12');
      expect([name, await rowsOf(early.books, '04')]).toEqual([name, [650, 0, 0]]);
      // Reversed, before and after a return read it.
      for (const read of [false, true]) {
        const { books, item } = await suspended(until);
        const { entry } = await pays(books, item, 400, '2026-04-12');
        if (read) await month(books, '04', 42);
        await undo(books, entry!.id, read ? '2026-05-12' : '2026-04-14');
        expect([name, read, await rowsOf(books, read ? '05' : '04')]).toEqual([
          name,
          read,
          [read ? 742 : 700, decision * 300, 0],
        ]);
      }
    }
    // A payment the books distribute: a person says whether it went to the decision.
    const { books, documentId } = await suspended();
    await payer(books)(100, 4, '12');
    expect(await codes(books, '04')).toEqual(['VAT_DECISION_PAID']);
    const said = { documentId, amount: '100.00', reason: 'Fișa pe plătitor din 12.05.2026.' };
    expect(await rowsOf(books, '04', { decisionPaid: [said] })).toEqual([700, 0, 0]);
  });

  test('a return filed on paper beside a decision not outstanding that VAT to recover had reduced', async () => {
    const books = await start();
    await month(books, '01', 0);
    const { documentId } = await decide(books, 'principal', 500, '2026-02-05');
    await month(books, '02', -200);
    await decide(books, 'principal', 300, '2026-03-02');
    await standingOf(books, documentId, suspension(books, '2026-03-06'));
    // March's own 700 and the second decision whole.
    await onPaper(books, '03', 700, 1000, '2026-04-20');
    expect(await rowsOf(books, '04')).toEqual([700, 300, 0]);
  });

  test('of two decisions, what the returns took of one is not paid by money on the other', async () => {
    for (const suspends of [false, true]) {
      const books = await start();
      await month(books, '01', 0);
      await decide(books, 'principal', 200, '2026-02-05');
      const taken = await openItem(books, '4423');
      await month(books, '02', -200);
      const { documentId } = await decide(books, 'principal', 300, '2026-03-02');
      const other = (await openOn(books, '4423')).find(({ id }) => id !== taken)!.id;
      const pays = (item: string, amount: string, date: string) =>
        written(
          books,
          {
            purpose: 'general',
            lines: [
              { account: '4423', side: 'D', amount, openItem: item },
              { account: '473', side: 'C', amount },
            ],
          },
          date,
          `OP-${date}`,
        );
      // Before any return read the second one.
      await pays(other, '50.00', '2026-03-03');
      if (suspends) await standingOf(books, documentId, suspension(books, '2026-03-06'));
      expect([suspends, await rowsOf(books, '03')]).toEqual([suspends, [0, suspends ? 0 : 250, 0]]);
      await month(books, '03', 700);
      await pays(other, '100.00', '2026-04-10');
      expect([suspends, await rowsOf(books, '04')]).toEqual([
        suspends,
        [700, suspends ? 0 : 150, 0],
      ]);
      // On the one the returns had taken: that VAT is paid.
      await pays(taken, '80.00', '2026-04-12');
      expect([suspends, await rowsOf(books, '04')]).toEqual([
        suspends,
        [620, suspends ? 0 : 150, 0],
      ]);
    }
  });

  test('a payment on a decision taken back: rd. 38 and rd. 39 keep their own', async () => {
    const books = await start();
    await month(books, '01', 0);
    await decide(books, 'principal', 500, '2026-02-05');
    await month(books, '02', -200);
    const decision = await openItem(books, '4423');
    const pays = (amount: string, date: string) =>
      written(
        books,
        {
          purpose: 'general',
          lines: [
            { account: '4423', side: 'D', amount, openItem: decision },
            { account: '473', side: 'C', amount },
          ],
        },
        date,
        `OP-${date}`,
      );
    const { entry } = await pays('290.00', '2026-03-10');
    await month(books, '03', 700);
    await undo(books, entry!.id, '2026-04-10');
    await pays('100.00', '2026-04-12');
    expect(await rowsOf(books, '04')).toEqual([700, 200, 0]);
  });

  /** Companies whose January balance a facility left out, with set-offs, payments and what takes
   * them back: `VAT_FACILITIES=1-100` runs more. The figures expected are kept here from the
   * operations alone: what each is worth on rd. 38 less rd. 41, and on rd. 39. */
  const [least, most] = (process.env.VAT_FACILITIES ?? '1-8').split('-').map(Number) as [
    number,
    number,
  ];
  for (let seed = least; seed <= most; seed++)
    test(`random company ${seed} with a facility`, async () => {
      const roll = random(seed * 4637);
      const upTo = (top: number) => 1 + Math.floor(roll() * top);
      const recovers = seed % 3 !== 0;
      const decided = seed % 2 === 0;
      const books = await start();
      let january = 200 + upTo(900);
      const recovered = january;
      await month(books, '01', recovers ? -january : january);
      const facility = recovers ? 'insolvency' : 'rescheduling';
      await books.fact('tax.facilities', facility, '2026-02-10');
      let carried = 300 + upTo(900);
      // The decision not outstanding for the returns of some months.
      const state = random(seed * 7177);
      const from = 3 + Math.floor(state() * 4);
      const until = from + 1 + Math.floor(state() * 4);
      const suspends = decided && state() < 0.6;
      // February's return prepared here, or filed on paper and never prepared.
      const paper = Math.floor(seed / 6) % 2 === 1;
      if (paper) {
        // It may have carried a part of VAT to recover, which a person states.
        const part = recovers && seed % 5 < 3 ? 20 + upTo(Math.min(january, carried) - 40) : 0;
        await onPaper(books, '02', carried, carried - part, '2026-03-04');
        if (part) {
          const [asked, ...others] = await books.problems('2026-03');
          expect([asked!.code, others]).toEqual(['VAT_FILED_CARRIED', []]);
          await answer(books, asked as Asked, { carried: true, negative: String(part) });
          january -= part;
          carried -= part;
        }
      } else
        await month(books, '02', carried, {
          stated: recovers ? { negative: '0' } : { unpaid: '0' },
        });
      await books.fact('tax.facilities', 'none', '2026-03-01');
      const [old] = await openOn(books, recovers ? '4424' : '4423');
      const leftOut = old!.id;
      let pool = january;
      // What the item left out took in all, below zero where notes put back more than that.
      let net = 0;
      let lowest = 0;
      let decision = 0;
      let decisionItem = '';
      let documentId = '';
      interface Made {
        entryId: string;
        item: string;
        recover: string | null;
        amount: number;
        kind: 'ordinary' | 'leftOut' | 'paid';
      }
      const made: Made[] = [];
      /** What an operation, or taking part of it back, is worth. */
      const count = ({ item, kind }: Pick<Made, 'item' | 'kind'>, amount: number) => {
        if (kind === 'ordinary') return;
        let worth = amount;
        if (kind === 'leftOut' || item === leftOut) {
          net += amount;
          lowest = Math.min(lowest, net);
          const before = pool;
          pool = january - Math.min(Math.max(net, 0), january);
          // A set-off is worth what it took of the balance left out; a payment, what is above it.
          worth = kind === 'leftOut' ? before - pool : amount - (before - pool);
        }
        if (item === decisionItem) decision -= worth;
        else carried -= worth;
      };
      const log: unknown[] = [];
      let closedNegative = false;
      // VAT to recover took a part of the decision: only the sum of the rows is known here.
      let taken = false;
      for (let n = 3; n <= 7; n++) {
        const mm = String(n).padStart(2, '0');
        if (decided && n === 3) {
          decision = 100 + upTo(500);
          const before = (await openOn(books, '4423')).map(({ id }) => id);
          ({ documentId } = await decide(books, 'principal', decision, '2026-03-05'));
          decisionItem = (await openOn(books, '4423')).find(({ id }) => !before.includes(id))!.id;
        }
        if (suspends && (n === from || n === until)) {
          const since = `2026-${String(from).padStart(2, '0')}-06`;
          await standingOf(books, documentId, {
            ...suspension(books, since, n === until ? `2026-${mm}-08` : undefined),
            ground: recovers ? 'reorganization' : 'facility',
          });
        }
        const aside = suspends && n >= from && n < until;
        /** A note on a debt, of a balance to recover or of money; `back`: with its sides swapped. */
        const note = async (
          item: string,
          recover: string | null,
          amount: number,
          date: string,
          back: boolean,
        ) => {
          if (recover) return setOff(books, [item, recover], amount, date, back);
          const [debit, credit] = back ? ['C', 'D'] : ['D', 'C'];
          const lines = [
            { account: '4423', side: debit, amount: amount.toFixed(2), openItem: item },
            { account: '473', side: credit, amount: amount.toFixed(2) },
          ];
          return written(books, { purpose: 'general', lines }, date, `OP-${date}-${back}`);
        };
        for (let step = 0; step < 3; step++) {
          const date = `2026-${mm}-${12 + step * 4}`;
          const next = `2026-${mm}-${13 + step * 4}`;
          const act = roll();
          const last = made.length ? made.splice(Math.floor(roll() * made.length), 1)[0]! : null;
          // A debt owed again beside a balance to recover is refused by the form's own rule
          // (`D300_BALANCES`): no figure to compare.
          const owedAgain = closedNegative || carried + decision < 0;
          const owes = last && (last.item !== leftOut || net < last.amount);
          const both = last?.kind !== 'ordinary' && owes && owedAgain;
          if (last && act < 0.45 && !both) {
            const byNote = act < 0.2;
            const part = byNote ? upTo(last.amount) : last.amount;
            if (byNote) await note(last.item, last.recover, part, date, true);
            else await undo(books, last.entryId, date);
            count(last, -part);
            log.push([date, 'back', last.kind, last.item === leftOut, part, byNote]);
            // The note put back, and the first one reversed as well.
            if (byNote && !decided && !owedAgain && roll() < 0.3) {
              await undo(books, last.entryId, next);
              count(last, -last.amount);
              log.push([next, 'reversed too', last.kind, last.amount]);
            }
            continue;
          }
          if (last) made.push(last);
          const debts = await openOn(books, '4423');
          const debt = debts[Math.floor(roll() * debts.length)];
          if (!debt) continue;
          const ordinary = (await openOn(books, '4424')).find(({ id }) => id !== leftOut);
          const isDecision = debt.id === decisionItem;
          const kind = recovers
            ? ordinary && !(isDecision && suspends) && roll() < 0.5
              ? 'ordinary'
              : 'leftOut'
            : 'paid';
          const recover = kind === 'paid' ? null : kind === 'ordinary' ? ordinary!.id : leftOut;
          // Its sides swapped; corrected by the opposite note, of more than it.
          const swapped = roll() < 0.25 && !owedAgain ? upTo(300) : 0;
          if (swapped) {
            await note(debt.id, recover, swapped, date, true);
            count({ item: debt.id, kind }, -swapped);
            log.push([date, 'swapped', kind, debt.id === leftOut, swapped]);
            if (!decided && roll() < 0.3) continue;
          }
          // No more than the returns still count of the debt.
          const total = Math.max(carried + decision, 0);
          let room = taken ? total : isDecision ? decision : carried;
          if (kind === 'ordinary') room = 1e9;
          else if (debt.id === leftOut) {
            // What swapped notes added is paid first; a negative balance may have taken it already.
            const added = Math.max(-net, 0);
            room = carried >= added ? pool + added : Math.max(carried, 0);
          }
          const held =
            kind === 'paid'
              ? 1e9
              : kind === 'ordinary'
                ? Number(ordinary!.balance) + swapped
                : Number(
                    (await openOn(books, '4424')).find(({ id }) => id === leftOut)?.balance ?? 0,
                  );
          // On a decision, no more than the balance left out: what a return carried of it came off
          // the VAT payable, which would be owed again.
          const spare = kind === 'leftOut' && isDecision && january < recovered ? pool : 1e9;
          const top = Math.floor(Math.min(swapped - Number(debt.balance), room, held, spare));
          if (top < Math.max(swapped, 1)) {
            // Only taken back.
            if (swapped) {
              await note(debt.id, recover, swapped, next, false);
              count({ item: debt.id, kind }, swapped);
              log.push([next, 'corrected', swapped]);
            }
            continue;
          }
          const amount =
            swapped + (roll() < 0.3 ? top - swapped : Math.floor(roll() * (top - swapped + 1)));
          if (amount < 1) continue;
          const { entry } = await note(debt.id, recover, amount, next, false);
          const operation = { entryId: entry!.id, item: debt.id, recover, amount, kind } as const;
          if (!swapped || !decided) made.push(operation);
          count(operation, amount);
          log.push([next, kind, debt.id === leftOut, amount]);
        }
        const vat = !suspends && roll() < 0.3 ? -upTo(400) : upTo(600);
        await booked(books, mm, vat);
        const { rows, notices, balances, balanceDifference } = summaryOf(
          await books.accepted(`2026-${mm}`),
        ) as ReturnType<typeof summaryOf> & VatReturnSummary;
        const due = (rows.R35_2 ?? 0) - (rows.R38_2 ?? 0);
        const assessed = rows.R36_2 ?? 0;
        const said = 'OUTSIDE_VAT_LEFT_OUT';
        // What was paid of a return filed on paper is said whenever something was.
        const onlyPaper = paper && n === 3 ? [said, 'PREVIOUS_PAID'] : [];
        expect([
          mm,
          log,
          ...(taken ? [due + assessed] : [due, assessed]),
          notices?.map(({ code }) => code).filter((code) => !onlyPaper.includes(code)) ?? [],
          notices?.some(({ code }) => code === said) ?? false,
          balanceDifference,
        ]).toEqual([
          mm,
          log,
          ...(taken ? [carried + decision] : [carried, aside ? 0 : decision]),
          aside && decision > 0
            ? ['VAT_DECISION_LEFT_OUT']
            : assessed === 0 || (suspends && n >= from)
              ? []
              : ['VAT_DECISION_OUTSTANDING'],
          paper && n === 3,
          undefined,
        ]);
        carried += vat;
        closedNegative = (balances.R42_2 ?? 0) > 0;
        taken ||= decided && vat < 0;
        await settle(books, `2026-${mm}`, lastDay(n), roll() < 0.5 ? { offsetCarried: true } : {});
      }
      // What the facility left out is in the books, less what was set off or paid of it.
      const now = (await openOn(books, recovers ? '4424' : '4423')).find(
        ({ id }) => id === leftOut,
      );
      // Above it, what notes put on the item is carried like any other, and a settlement may take it.
      const rest = Math.abs(Number(now?.balance ?? 0));
      if (lowest === 0 && january === recovered) expect(rest).toBe(pool);
    });

  const outOf = (books: RegularizationBooks, ground: string, from: string) => ({
    outstanding: false,
    ground,
    from,
    evidenceId: books.evidenceId,
    reason,
  });
  const noticesOf = (artifact: Parameters<typeof summaryOf>[0]) =>
    (summaryOf(artifact).notices ?? []).map(({ code }) => code);

  test('a facility covers the unpaid VAT and a decision: each is left out once, and asked once', async () => {
    for (const [facility, ground] of [
      ['rescheduling', 'facility'],
      ['insolvency', 'reorganization'],
    ] as const) {
      const books = await start();
      await month(books, '01', 840);
      const { documentId } = await decide(books, 'principal', 500, '2026-02-05');
      await books.fact('tax.facilities', facility, '2026-02-10');
      await standingOf(books, documentId, outOf(books, ground, '2026-02-10'));
      const entered = facility === 'insolvency' ? { enteredOn: '2026-02-20' } : {};
      const february = await month(books, '02', 210, { stated: { unpaid: '0', ...entered } });
      expect(summaryOf(february)).toMatchObject({
        facility: { leftOut: '840' },
        decisionsLeftOut: [{ documentId, amount: '500.00' }],
        balances: { R41_2: 210 },
      });
      expect(noticesOf(february)).toEqual(['VAT_DECISION_LEFT_OUT', 'VAT_CARRIED_STATED']);
      expect(await rowsOf(books, '03')).toEqual([210, 0, 0]);
      await byHand(books, '02', 300, '2026-03-20', 'OP-1');
      const march = await month(books, '03', 42);
      expect([noticesOf(march), summaryOf(march).balances.R41_2]).toEqual([
        ['VAT_DECISION_LEFT_OUT'],
        252,
      ]);
      expect(await rowsOf(books, '04')).toEqual([252, 0, 0]);
      expect(await heldOn(books, '4423')).toBe(840 - 300 + 500 + 252);
      // Outstanding again, it is on rd. 39 whole; January's rest stays out.
      const ended = { ...outOf(books, ground, '2026-02-10'), until: '2026-04-20' };
      await standingOf(books, documentId, ended);
      expect(await rowsOf(books, '04')).toEqual([252, 500, 0]);
    }
  });

  test('the decisions set aside are the same when the return is authorized, or it is stale', async () => {
    const books = await start();
    await month(books, '01', 840);
    const { documentId } = await decide(books, 'principal', 500, '2026-02-05');
    const state = outOf(books, 'suspended', '2026-02-10');
    await standingOf(books, documentId, state);
    const draft = await books.prepare('D300', '2026-02');
    expect(await rowsOf(books, '02')).toEqual([840, 0, 0]);
    await standingOf(books, documentId, { ...state, until: '2026-03-10' });
    expect(await books.s.refused(books.authorize(draft.id))).toBeTruthy();
    expect(await rowsOf(books, '02')).toEqual([840, 500, 0]);
    // Ended only after the return is due: nothing changes for it.
    await standingOf(books, documentId, { ...state, until: '2026-03-28' });
    const again = await books.prepare('D300', '2026-02');
    await books.authorize(again.id);
    expect(summaryOf(again).balances.R41_2).toBe(840);
  });

  test('one payment on a decision set aside and on a debt carried in part: one question at a time', async () => {
    for (const settled of [false, true]) {
      const books = await start();
      const { documentId } = await decide(books, 'principal', 100, '2026-01-05');
      const answered = await standingOf(books, documentId, outOf(books, 'suspended', '2026-01-10'));
      await month(books, '01', 840);
      await books.fact('tax.facilities', 'rescheduling', '2026-02-10');
      await month(books, '02', -340, { stated: { unpaid: '340' } });
      await books.fact('tax.facilities', 'none', '2026-03-01');
      const paid = await payer(books)(600, 3, '20');
      const [first, ...others] = await books.problems('2026-03');
      expect([first!.code, others]).toEqual(['VAT_DECISION_PAID', []]);
      let extra = {};
      if (settled) {
        const said = { documentId, amount: '100.00', reason: 'Fișa pe plătitor din 27.03.2026.' };
        extra = { decisionPaid: [said] };
      } else {
        await undo(books, paid.entryId, '2026-03-20');
        await citing(
          books,
          'tax.pay',
          {
            movementId: (
              await books.s.list<{ id: string; bookingDate: string }>(
                books.s.owner,
                'bank.movements',
              )
            ).find((item) => item.bookingDate === '2026-03-20')!.id,
            authorityId: books.authority.id,
            to: 'vat',
          },
          [answered],
        );
      }
      const [second, ...more] = await books.problems('2026-03', extra);
      expect([settled, second?.code, more]).toEqual([settled, 'VAT_LEFT_OUT_PAID', []]);
      const { question } = second!.details as unknown as {
        question: { params: { paid: string } };
      };
      expect(question.params.paid).toBe(settled ? '500.00' : '600.00');
      await answer(books, second as Asked, { ofLeftOut: settled ? '500.00' : '400.00' });
      const march = summaryOf(await month(books, '03', 700, extra));
      expect([march.rows.R35_2 ?? 0, march.balances.R41_2]).toEqual([0, 700]);
      // 200 of the payment is above what the returns count.
      expect([settled, await rowsOf(books, '04')]).toEqual([settled, [settled ? 700 : 500, 0, 0]]);
    }
  });

  test('a set-off on a decision set aside, and its storno, move no row', async () => {
    const { books, recover } = await leftOutOf41();
    const { documentId } = await decide(books, 'principal', 500, '2026-03-05');
    await standingOf(books, documentId, outOf(books, 'suspended', '2026-03-06'));
    const decision = (await openOn(books, '4423')).find((item) => item.balance === '-500.00')!.id;
    const clean = async (mm: string, rows: number[]) => {
      expect(await rowsOf(books, mm)).toEqual(rows);
      expect(noticesOf(await books.prepare('D300', `2026-${mm}`))).toEqual([
        'VAT_DECISION_LEFT_OUT',
      ]);
    };
    const { entry } = await setOff(books, [decision, recover], 300, '2026-03-10');
    await clean('03', [700, 0, 0]);
    await undo(books, entry!.id, '2026-03-15');
    await clean('03', [700, 0, 0]);
    await setOff(books, [decision, recover], 200, '2026-03-20');
    await month(books, '03', 42);
    await setOff(books, [decision, recover], 200, '2026-04-10', true);
    await clean('04', [742, 0, 0]);
    // Outstanding again, what is left of it is on rd. 39.
    await standingOf(books, documentId, {
      ...outOf(books, 'suspended', '2026-03-06'),
      until: '2026-04-20',
    });
    expect(await rowsOf(books, '04')).toEqual([742, 500, 0]);
  });

  test('VAT to recover a return carries, set against a decision set aside: a person confirms it', async () => {
    const books = await start();
    await month(books, '01', -630);
    const { documentId } = await decide(books, 'principal', 500, '2026-02-05');
    await standingOf(books, documentId, outOf(books, 'suspended', '2026-02-06'));
    const both = [await openItem(books, '4423'), await openItem(books, '4424')] as const;
    const { entry } = await setOff(books, both, 210, '2026-02-10');
    // No return would deduct the decision, so the note is not one made too early.
    expect(await codes(books, '02')).toEqual(['VAT_BALANCE_DIFFERS']);
    const confirmedBalance = { difference: '-210.00', reason: 'Fișa pe plătitor din 27.02.2026.' };
    expect(await rowsOf(books, '02', { confirmedBalance })).toEqual([0, 0, 630]);
    await undo(books, entry!.id, '2026-02-15');
    expect(await rowsOf(books, '02')).toEqual([0, 0, 630]);
  });

  test('a return ANAF rejected keeps what it left out for the ones made after it', async () => {
    for (const recovers of [true, false]) {
      const books = await start();
      await month(books, '01', recovers ? -630 : 840);
      await books.fact('tax.facilities', recovers ? 'insolvency' : 'rescheduling', '2026-02-05');
      await booked(books, '02', 700);
      const [problem] = await books.problems('2026-02');
      const stated = recovers ? { negative: '0' } : { unpaid: '0' };
      await answer(books, problem as Asked, { ...stated, reason });
      const { id } = await books.prepare('D300', '2026-02');
      await books.authorize(id);
      await books.step(id, ...books.filing);
      await settle(books, '2026-02', '2026-02-28');
      if (recovers) await books.fact('tax.facilities', 'none', '2026-03-01');
      await booked(books, '03', 42);
      const march = await books.prepare('D300', '2026-03');
      expect(summaryOf(march).balances.R41_2).toBe(742);
      await books.authorize(march.id);
      await books.step(id, 'rejected');
      // Until February is opened again, no settlement takes the balance it left out.
      await settle(books, '2026-03', '2026-03-31', { offsetCarried: true });
      if (!recovers) await byHand(books, '02', 300, '2026-04-10', 'OP-1');
      expect([recovers, await rowsOf(books, '04')]).toEqual([recovers, [742, 0, 0]]);
      expect(await heldOn(books, '4424')).toBe(recovers ? -630 : 0);
    }
  });

  test('a period with two authorized returns, neither replaced by the other: the last one counts, once', async () => {
    for (const recovers of [true, false])
      for (const refused of [true, false]) {
        const books = await start();
        await month(books, '01', recovers ? -630 : 840);
        await books.fact('tax.facilities', recovers ? 'insolvency' : 'rescheduling', '2026-02-05');
        await booked(books, '02', 700);
        const [problem] = await books.problems('2026-02');
        const stated = recovers ? { negative: '0' } : { unpaid: '0' };
        await answer(books, problem as Asked, { ...stated, reason });
        const first = await books.prepare('D300', '2026-02');
        await books.authorize(first.id);
        if (refused) await books.step(first.id, ...books.filing, 'rejected');
        await reopened(books, first.id);
        await settle(books, '2026-02', '2026-02-28');
        if (recovers) await books.fact('tax.facilities', 'none', '2026-03-01');
        const second = await books.prepare('D300', '2026-02');
        // Only drafted, the second replaces nothing.
        const drafted = summaryOf(await books.prepare('D300', '2026-03')) as VatReturnSummary;
        expect([refused, drafted.uncarried?.rejected]).toEqual([refused, refused || undefined]);
        await books.authorize(second.id);
        expect([recovers, refused, await rowsOf(books, '03')]).toEqual([
          recovers,
          refused,
          [700, 0, 0],
        ]);
      }
  });

  test('of two returns of a period the one ANAF holds counts, else the last; none once that is rejected', async () => {
    for (const held of [true, false]) {
      const books = await start();
      await booked(books, '01', 840);
      await settle(books, '2026-01', '2026-01-31');
      const first = await books.prepare('D300', '2026-01');
      await books.authorize(first.id);
      await reopened(books, first.id);
      const second = await books.prepare('D300', '2026-01');
      await books.authorize(second.id);
      if (held) await books.step(first.id, ...books.filing, 'accepted');
      await books.step(second.id, ...books.filing, 'rejected');
      const february = summaryOf(await books.prepare('D300', '2026-02')) as VatReturnSummary;
      expect([held, february.rows?.R35_2 ?? 0, february.uncarried?.rejected]).toEqual(
        held ? [held, 840, undefined] : [held, 0, true],
      );
    }
  });

  test('VAT of a rejected return is declared by none, though money paid ahead or a payment covers it', async () => {
    for (const ahead of [true, false]) {
      const books = await start(ahead ? { opening: { account: '4482', amount: 500 } } : {});
      if (ahead)
        await itemize(books, '4482', { kind: 'undistributed', type: 'vat', amount: '500.00' });
      await booked(books, '01', 300);
      const id = await rejected(books, '2026-01');
      await settle(books, '2026-01', '2026-01-31');
      if (!ahead) await payer(books)(300, 2);
      const february = await books.prepare('D300', '2026-02');
      const { rows, notices } = summaryOf(february);
      expect([ahead, rows.R35_2, notices?.map(({ code }) => code)]).toEqual([
        ahead,
        undefined,
        ['PREVIOUS_NOT_IN_FORCE'],
      ]);
      expect(notices![0]!.message).toContain(
        'TVA a perioadei, de 300.00 lei, este plătită sau compensată, dar nu este declarată',
      );
      await expect(books.authorize(february.id)).rejects.toThrow();
      // Filed again, it declares them: nothing is left to say, or to carry.
      await reopened(books, id);
      await books.accepted('2026-01');
      const after = summaryOf(await books.prepare('D300', '2026-02'));
      expect([ahead, after.rows.R35_2, after.notices]).toEqual([ahead, undefined, undefined]);
    }
  });

  test('undeclared VAT is named whatever became of it: to recover, set off, nil, drafted', async () => {
    const said = async (books: RegularizationBooks, period = '2026-02') => {
      const { uncarried, notices } = summaryOf(
        await books.prepare('D300', period),
      ) as VatReturnSummary & ReturnType<typeof summaryOf>;
      return uncarried
        ? [uncarried.amount, uncarried.covered ?? false, notices![0]!.message]
        : [notices];
    };
    const refused = async (books: RegularizationBooks, vat: number) => {
      if (vat) await booked(books, '01', vat);
      await rejected(books, '2026-01');
      if (vat) await settle(books, '2026-01', '2026-01-31', { offsetCarried: true });
      return said(books);
    };
    const toRecover = await start();
    expect(await refused(toRecover, -300)).toEqual([
      '-300.00',
      false,
      expect.stringContaining('300.00 lei de recuperat'),
    ]);
    // February's 300 to pay, rejected, against January's 300 to recover, declared.
    const setAgainst = await start();
    await booked(setAgainst, '01', -300);
    await setAgainst.accepted('2026-01');
    await settle(setAgainst, '2026-01', '2026-01-31');
    await booked(setAgainst, '02', 300);
    await rejected(setAgainst, '2026-02');
    await settle(setAgainst, '2026-02', '2026-02-28', { offsetCarried: true });
    expect(await said(setAgainst, '2026-03')).toEqual([
      '0.00',
      true,
      expect.stringContaining('de 300.00 lei, este plătită sau compensată, dar nu este declarată'),
    ]);
    // January's 300 to pay and February's 300 to recover, neither declared.
    const both = await start();
    for (const [mm, vat] of [
      ['01', 300],
      ['02', -300],
    ] as const) {
      await booked(both, mm, vat);
      await settle(both, `2026-${mm}`, lastDay(Number(mm)), { offsetCarried: true });
    }
    expect(await said(both, '2026-03')).toEqual([
      '0.00',
      true,
      expect.stringContaining('Sumele sunt plătite sau compensate, dar nu sunt declarate.'),
    ]);
    // Nothing was in the period: nothing is undeclared.
    expect(await refused(await start(), 0)).toEqual([undefined]);
    // Paid in part.
    const part = await start();
    await booked(part, '01', 300);
    await settle(part, '2026-01', '2026-01-31');
    await payer(part)(200, 2);
    expect(await said(part)).toEqual([
      '100.00',
      false,
      expect.stringContaining(
        'este de 300.00 lei, iar conturile de TVA mai au în total 100.00 lei de plată',
      ),
    ]);
    // Prepared, not authorized, paid before the return is due.
    const drafted = await start();
    await booked(drafted, '01', 300);
    await drafted.prepare('D300', '2026-01');
    await settle(drafted, '2026-01', '2026-01-31');
    await payer(drafted)(300, 2);
    expect((await said(drafted)).slice(0, 2)).toEqual(['0.00', true]);
  });

  const uncarriedOf = async (books: RegularizationBooks, period: string, extra = {}) => {
    const artifact = await books.prepare('D300', period, extra);
    const { uncarried, notices, rows } = summaryOf(artifact) as VatReturnSummary &
      ReturnType<typeof summaryOf>;
    return { id: artifact.id, uncarried, message: notices?.[0]?.message ?? '', rows };
  };
  /** January submitted, February accepted after it; then ANAF rejects January. */
  const rejectedLate = async (paid: boolean) => {
    const books = await start();
    await booked(books, '01', 300);
    const { id } = await books.confirmed('2026-01');
    await books.authorize(id);
    await books.step(id, ...books.filing);
    await settle(books, '2026-01', '2026-01-31');
    if (paid) await payer(books)(300, 2);
    await booked(books, '02', 200);
    await books.accepted('2026-02');
    await settle(books, '2026-02', '2026-02-28');
    const before = await uncarriedOf(books, '2026-03');
    expect([before.uncarried, before.rows.R35_2]).toEqual([undefined, paid ? 200 : 500]);
    await books.step(id, 'rejected');
    return { books, id };
  };

  test('a return rejected after the next one was accepted: its VAT is named until it is filed again', async () => {
    for (const paid of [true, false]) {
      const { books, id } = await rejectedLate(paid);
      const march = await uncarriedOf(books, '2026-03');
      expect([march.rows.R35_2, march.uncarried]).toMatchObject([
        paid ? 200 : 500,
        { period: '2026-01', rejected: true, undeclared: true },
      ]);
      expect(march.message).toContain(
        'a fost respins de ANAF și nu s-a depus altul. TVA a perioadei, de 300.00 lei, nu este declarată în niciun decont în vigoare',
      );
      expect((await books.s.refused(books.authorize(march.id)))?.code).toBe('BLOCKING_ISSUES');
      if (paid) {
        // Filed again, with February in force in between.
        await reopened(books, id);
        expect((await uncarriedOf(books, '2026-03')).uncarried).toMatchObject({ rejected: true });
        await books.accepted('2026-01');
      } else
        await books.filedOutside('2026-01', {
          payable: 300,
          negative: 0,
          refundRequested: false,
          booksComplete: true,
        });
      const after = await uncarriedOf(books, '2026-03');
      expect([after.uncarried, after.rows.R35_2]).toEqual([undefined, paid ? 200 : 500]);
      await books.authorize(after.id);
    }
  });

  test('a company taken over with only its latest return recorded is not asked about the older ones', async () => {
    const books = await start();
    for (const [mm, due] of [
      ['01', '02'],
      ['02', '03'],
    ] as const) {
      await booked(books, mm, 300);
      await settle(books, `2026-${mm}`, lastDay(Number(mm)));
      await byHand(books, due, 300, `2026-${due}-24`, `OP-${mm}`);
    }
    await onPaper(books, '03', 500, 500, '2026-04-20');
    const april = await uncarriedOf(books, '2026-04');
    expect([april.uncarried, april.rows.R35_2]).toEqual([undefined, 500]);
    // April settled and never filed: May names it alone.
    await booked(books, '04', 100);
    await settle(books, '2026-04', '2026-04-30');
    const may = (await uncarriedOf(books, '2026-05')).uncarried;
    expect([may!.period, may!.periods?.map(({ period }) => period)]).toEqual([
      '2026-04',
      ['2026-04'],
    ]);
  });

  test('a return reopened before it was filed is not in force; one ANAF holds is', async () => {
    for (const later of [false, true]) {
      const books = await start();
      await booked(books, '01', 300);
      const january = await books.confirmed('2026-01');
      await books.authorize(january.id);
      await settle(books, '2026-01', '2026-01-31');
      if (later) {
        await booked(books, '02', 200);
        await books.accepted('2026-02');
        await settle(books, '2026-02', '2026-02-28');
      }
      const next = later ? '2026-03' : '2026-02';
      expect((await uncarriedOf(books, next)).uncarried).toBeUndefined();
      await reopened(books, january.id);
      const draft = await uncarriedOf(books, next);
      expect(draft.uncarried).toMatchObject({ period: '2026-01', reopened: true });
      expect(draft.message).toContain('a fost redeschis și nu s-a autorizat din nou');
      expect((await books.s.refused(books.authorize(draft.id)))?.code).toBe('BLOCKING_ISSUES');
      // Filed all the same, or another in its place.
      if (later) await books.step(january.id, ...books.filing, 'accepted');
      else await books.accepted('2026-01');
      const after = await uncarriedOf(books, next);
      expect([after.uncarried, after.rows.R35_2]).toEqual([undefined, later ? 500 : 300]);
      await books.authorize(after.id);
    }
  });

  test('a month without VAT reopened before it was filed stops the next one too', async () => {
    const books = await start();
    await month(books, '01', 300);
    const february = await books.confirmed('2026-02');
    await books.authorize(february.id);
    expect((await uncarriedOf(books, '2026-03')).uncarried).toBeUndefined();
    await reopened(books, february.id);
    const march = await uncarriedOf(books, '2026-03');
    expect(march.uncarried).toMatchObject({ period: '2026-02', reopened: true });
    expect(march.message).toContain('Decontul pentru februarie 2026 a fost redeschis');
    expect((await books.s.refused(books.authorize(march.id)))?.code).toBe('BLOCKING_ISSUES');
    // One paid leaves nothing to carry: only the reopening is said.
    await byHand(books, '02', 300, '2026-03-10', 'OP-1');
    expect((await uncarriedOf(books, '2026-03')).message).toContain(
      'a fost redeschis și nu s-a autorizat din nou: decontul de față pornește de la el',
    );
  });

  test('a forgotten invoice in a reopened month: only what is not settled is out of the next return', async () => {
    const books = await start();
    await booked(books, '01', 300);
    const { id } = await books.confirmed('2026-01');
    await books.authorize(id);
    await settle(books, '2026-01', '2026-01-31');
    await booked(books, '02', 200);
    await books.accepted('2026-02');
    await settle(books, '2026-02', '2026-02-28');
    await reopened(books, id);
    await books.invoice('sale', 'S-LATE', '2026-01-12', {
      net: '100.00',
      tax: '21.00',
      gross: '121.00',
    });
    const march = await uncarriedOf(books, '2026-03');
    expect([march.rows.R35_2, march.uncarried?.amount]).toEqual([500, '21.00']);
    expect(march.message).toContain(
      'TVA a perioadei este de 321.00 lei de plată, din care 21.00 lei nu sunt încă regularizați: decontul de față nu cuprinde acești 21.00 lei și nu se poate autoriza așa.',
    );
  });

  test('a D301 of the same month locks and opens the period for itself, not for the D300', async () => {
    for (const which of ['the D301 reopened', 'the D300 reopened, the D301 authorized']) {
      const books = await start();
      await books.fact('vat.status', 'non_vat', '2026-01-01');
      await books.fact('vat.eu', 'special', '2026-01-01');
      await books.fact('vat.status', 'normal_vat', '2026-01-16');
      await special(books, 'DE-1', '2026-01-10', 21);
      await books.invoice('sale', 'S-20', '2026-01-20', {
        net: '1000.00',
        tax: '210.00',
        gross: '1210.00',
      });
      const d301 = await books.s.invoke<{ id: string }>(books.s.owner, 'declarations.prepare', {
        kind: 'D301',
        period: '2026-01',
        options: {
          declarant: { lastName: 'Popescu', firstName: 'Ana', role: 'Administrator' },
          bank: 'Banca Exemplu',
          account: iban,
        },
      });
      const d300 = await books.confirmed('2026-01');
      if (which === 'the D301 reopened') {
        await books.authorize(d301.id);
        await books.authorize(d300.id);
        await settle(books, '2026-01', '2026-01-31');
        await reopened(books, d301.id);
        const { uncarried, rows } = await uncarriedOf(books, '2026-02');
        expect([which, uncarried, rows.R35_2]).toEqual([which, undefined, 210]);
      } else {
        await books.authorize(d300.id);
        await books.authorize(d301.id);
        await reopened(books, d300.id);
        await settle(books, '2026-01', '2026-01-31');
        const { uncarried } = await uncarriedOf(books, '2026-02');
        expect([which, uncarried]).toMatchObject([which, { period: '2026-01', reopened: true }]);
      }
    }
  });

  test('what the accounts hold is of every period, not of the undeclared one', async () => {
    const books = await start();
    await month(books, '01', 100);
    await booked(books, '02', 300);
    await settle(books, '2026-02', '2026-02-28');
    await byHand(books, '03', 200, '2026-03-24', 'OP-1');
    expect((await uncarriedOf(books, '2026-03')).message).toContain(
      'TVA a perioadei este de 300.00 lei, iar conturile de TVA mai au în total 200.00 lei de plată',
    );
  });

  test('a stated balance says what is unpaid, not what is declared', async () => {
    for (const paid of [true, false]) {
      const books = await start();
      await booked(books, '01', 300);
      await settle(books, '2026-01', '2026-01-31');
      if (paid) await payer(books)(300, 2);
      const extra = { previous: { unpaid: paid ? 0 : 300 } };
      const february = await uncarriedOf(books, '2026-02', extra);
      expect(february.uncarried).toMatchObject({ period: '2026-01', undeclared: true });
      expect((await books.s.refused(books.authorize(february.id)))?.code).toBe('BLOCKING_ISSUES');
      await books.filedOutside('2026-01', {
        payable: 300,
        negative: 0,
        refundRequested: false,
        booksComplete: true,
      });
      const after = await uncarriedOf(books, '2026-02');
      expect([after.uncarried, after.rows.R35_2]).toEqual([undefined, paid ? undefined : 300]);
    }
  });

  test('VAT paid that a return declares, or that is none of the books’, is not named', async () => {
    const silent = async (books: RegularizationBooks, period: string, extra = {}) => {
      const summary = summaryOf(await books.prepare('D300', period, extra)) as VatReturnSummary;
      expect([period, summary.uncarried]).toEqual([period, undefined]);
    };
    // December's, in the opening and paid.
    const opened = await start({ opening: { account: '4423', amount: 300 } });
    await payer(opened)(300, 1);
    await silent(opened, '2026-01', { previous: { unpaid: 0 } });
    // Filed outside and recorded.
    const paper = await start();
    await onPaper(paper, '01', 300, 300, '2026-02-20');
    await byHand(paper, '02', 300, '2026-02-24', 'OP-1');
    await silent(paper, '2026-02');
    // Registered from March.
    const registered = await start();
    await registered.fact('vat.status', 'non_vat', '2026-01-01');
    await registered.fact('vat.status', 'normal_vat', '2026-03-01');
    await booked(registered, '03', 300);
    await silent(registered, '2026-03');
  });

  test('a return filed on paper that fits the books only without the debt a facility covers left it out', async () => {
    const books = await start();
    await month(books, '01', 840);
    await books.fact('tax.facilities', 'rescheduling', '2026-02-05');
    await onPaper(books, '02', 700, 700, '2026-03-20');
    const march = summaryOf(await books.prepare('D300', '2026-03'));
    expect([march.rows.R35_2, march.notices!.map(({ code }) => code)]).toEqual([
      700,
      ['OUTSIDE_VAT_LEFT_OUT'],
    ]);
    expect(march.notices![0]!.message).toContain('eșalonarea la plată la 05.02.2026');
    expect(march.notices![0]!.message).toContain(
      'Eșalonarea nu acoperă o datorie mai nouă decât aprobarea ei.',
    );
    // What was compared, for the person to see.
    expect(march.notices![0]!.message).toContain('700.00 lei de plată fără această sumă');
    expect(march.notices![0]!.message).toContain('1540.00 lei de plată cu ea');
    await byHand(books, '02', 300, '2026-03-22', 'OP-1');
    expect(await rowsOf(books, '03')).toEqual([700, 0, 0]);
    await month(books, '03', 42);
    await byHand(books, '02', 540, '2026-04-22', 'OP-2');
    await byHand(books, '03', 100, '2026-04-23', 'OP-3');
    expect(await rowsOf(books, '04')).toEqual([642, 0, 0]);
  });

  test('the same for the debt of the opening, and for VAT to recover from before the insolvency', async () => {
    const opened = await start({ opening: { account: '4423', amount: 840 } });
    await itemize(opened, '4423', {
      kind: 'principal',
      type: 'vat',
      period: '2025-12',
      amount: '840.00',
      dueDate: '2026-01-25',
    });
    await opened.fact('tax.facilities', 'rescheduling', '2026-01-28');
    await onPaper(opened, '01', 700, 700, '2026-02-20');
    await opened.fact('tax.facilities', 'none', '2026-02-21');
    await payer(opened)(300, 2, '22');
    expect(await rowsOf(opened, '02')).toEqual([700, 0, 0]);

    const books = await start();
    await month(books, '01', -630);
    await books.fact('tax.facilities', 'insolvency', '2026-02-05');
    await onPaper(books, '02', 700, 700, '2026-03-20');
    await books.fact('tax.facilities', 'none', '2026-03-01');
    expect(await rowsOf(books, '03')).toEqual([700, 0, 0]);
    const both = [await openItem(books, '4423'), await openItem(books, '4424')] as const;
    await setOff(books, both, 630, '2026-03-25');
    expect(await rowsOf(books, '03')).toEqual([70, 0, 0]);
  });

  test('a return filed on paper that fits neither way: a person says whether it carried the debt', async () => {
    for (const carried of [true, false]) {
      const books = await start();
      await month(books, '01', 840);
      await books.fact('tax.facilities', 'rescheduling', '2026-02-05');
      await onPaper(books, '02', 700, carried ? 1640 : 800, '2026-03-20');
      const [asked, ...others] = await books.problems('2026-03');
      expect([asked!.code, others]).toEqual(['VAT_FILED_CARRIED', []]);
      expect(asked!.message).toContain('eșalonarea la plată la 05.02.2026');
      expect(asked!.message).not.toContain('pregătit în xFactura');
      await answer(books, asked as Asked, { carried });
      const differs = (await books.problems('2026-03')).find(
        ({ code }) => code === 'OUTSIDE_VAT_DIFFERS',
      )!;
      expect(differs.message).toContain('eșalonarea la plată la 05.02.2026');
      expect(differs.message).toContain(`${carried ? 'a' : 'nu a'} preluat cei 840 de lei`);
      expect(differs.details).toMatchObject({ differences: [{ difference: '100.00' }] });
      // A debt the return carried is still to be left out by the one after it.
      const verified = { period: '2026-02', difference: '100.00', reason: 'Verificată.' };
      expect([carried, await codes(books, '03', { confirmedOutside: [verified] })]).toEqual([
        carried,
        carried ? ['VAT_CARRIED_FACILITY'] : [],
      ]);
    }
  });

  test('a return filed on paper leaves out under a facility only once, and only a debt older than it', async () => {
    // Approved before January ended: February's return is not the first one filed after it.
    const later = await start();
    await later.fact('tax.facilities', 'rescheduling', '2026-01-10');
    await month(later, '01', 210);
    await onPaper(later, '02', 700, 700, '2026-03-20');
    expect(await codes(later, '03')).toContain('OUTSIDE_VAT_DIFFERS');

    // January's return, on paper too, was filed after the approval.
    const after = await start();
    await onPaper(after, '01', 210, 210, '2026-02-20');
    await after.fact('tax.facilities', 'rescheduling', '2026-02-05');
    await onPaper(after, '02', 700, 700, '2026-03-20');
    expect(await codes(after, '03')).toContain('OUTSIDE_VAT_DIFFERS');

    // January's return already left out what the facility covers.
    const settled = await start({ opening: { account: '4423', amount: 840 } });
    await itemize(settled, '4423', {
      kind: 'principal',
      type: 'vat',
      period: '2025-12',
      amount: '840.00',
      dueDate: '2026-01-25',
    });
    await settled.fact('tax.facilities', 'rescheduling', '2026-02-05');
    const january = await month(settled, '01', 210, { stated: { unpaid: '0' } });
    expect(summaryOf(january)).toMatchObject({ facility: { leftOut: '840' } });
    await onPaper(settled, '02', 700, 700, '2026-03-20');
    expect(await codes(settled, '03')).toContain('OUTSIDE_VAT_DIFFERS');

    // February left the debt out; March drops February's own VAT, which nothing covers.
    const twice = await start();
    await month(twice, '01', 840);
    await twice.fact('tax.facilities', 'rescheduling', '2026-02-05');
    await onPaper(twice, '02', 700, 700, '2026-03-20');
    await onPaper(twice, '03', 42, 42, '2026-04-20');
    const [differs] = await twice.problems('2026-04');
    expect(differs).toMatchObject({
      code: 'OUTSIDE_VAT_DIFFERS',
      details: { differences: [{ period: '2026-03', difference: '-700.00' }] },
    });
  });

  test('a return filed on paper that carried a part of the debt: the person states it', async () => {
    const carriedPart = async (paid: number[]) => {
      const books = await start();
      await month(books, '01', 840);
      await books.fact('tax.facilities', 'rescheduling', '2026-02-05');
      await onPaper(books, '02', 700, 1040, '2026-03-20');
      const [asked] = await books.problems('2026-03');
      expect(asked!.message).toContain('Dacă a preluat doar o parte');
      await answer(books, asked as Asked, { carried: true, unpaid: '340' });
      expect(await rowsOf(books, '03')).toEqual([1040, 0, 0]);
      for (const [n, amount] of paid.entries())
        await byHand(books, '02', amount, `2026-03-2${n + 2}`, `OP-${n}`);
      return books;
    };
    expect(await rowsOf(await carriedPart([840]), '03')).toEqual([700, 0, 0]);
    // Which part a payment of less extinguished, a person says as well.
    for (const [ofLeftOut, owed] of [
      ['300.00', 1040],
      ['0.00', 740],
    ] as const) {
      const books = await carriedPart([300]);
      const [asked, ...others] = await books.problems('2026-03');
      expect([asked!.code, others]).toEqual(['VAT_LEFT_OUT_PAID', []]);
      await answer(books, asked as Asked, { ofLeftOut });
      expect([ofLeftOut, await rowsOf(books, '03')]).toEqual([ofLeftOut, [owed, 0, 0]]);
    }
    // The same for VAT to recover: 200 of 630 taken to rd. 41.
    const books = await start();
    await month(books, '01', -630);
    await books.fact('tax.facilities', 'insolvency', '2026-02-05');
    await onPaper(books, '02', 700, 500, '2026-03-20');
    await books.fact('tax.facilities', 'none', '2026-03-01');
    const [asked] = await books.problems('2026-03');
    await answer(books, asked as Asked, { carried: true, negative: '200' });
    expect(await rowsOf(books, '03')).toEqual([500, 0, 0]);
  });

  test('a part of the debt left out here that the return filed otherwise carried', async () => {
    const books = await start();
    await month(books, '01', 840);
    await books.fact('tax.facilities', 'rescheduling', '2026-02-05');
    await booked(books, '02', 700);
    const [problem] = await books.problems('2026-02');
    await answer(books, problem as Asked, { unpaid: '100', reason });
    await books.authorize((await books.prepare('D300', '2026-02')).id);
    await onPaper(books, '02', 0, 1140, '2026-03-20');
    await settle(books, '2026-02', '2026-02-28');
    const [asked] = await books.problems('2026-03');
    expect(asked).toMatchObject({ details: { question: { params: { unpaid: '740' } } } });
    // 100 carried as prepared here, and 340 of the 740 it had left out.
    await answer(books, asked as Asked, { carried: true, unpaid: '340' });
    expect(await rowsOf(books, '03')).toEqual([1140, 0, 0]);
    await byHand(books, '02', 840, '2026-03-22', 'OP-1');
    expect(await rowsOf(books, '03')).toEqual([700, 0, 0]);
  });

  // Companies whose return on paper carried a part of a debt, paid in several times, some of the
  // payments taken back: `VAT_PARTS=1-100` runs more.
  const [earliest, latest] = (process.env.VAT_PARTS ?? '1-6').split('-').map(Number) as [
    number,
    number,
  ];
  for (let seed = earliest; seed <= latest; seed++)
    test(`random company ${seed} with a part of the debt carried on paper`, async () => {
      const roll = random(seed * 5309);
      const upTo = (top: number) => 1 + Math.floor(roll() * top);
      const books = await start();
      const january = 200 + upTo(900);
      await month(books, '01', january);
      // Left out for a facility, or forgotten: the difference is confirmed then.
      const forgotten = seed % 2 === 0;
      if (!forgotten) await books.fact('tax.facilities', 'rescheduling', '2026-02-05');
      const february = 100 + upTo(900);
      const part = forgotten && seed % 4 === 0 ? 0 : 20 + upTo(january - 40);
      const confirmed = {
        confirmedOutside: [
          {
            period: '2026-02',
            difference: `-${(january - part).toFixed(2)}`,
            reason: 'Decontul a uitat soldul.',
          },
        ],
      };
      let extra = forgotten ? confirmed : {};
      await onPaper(books, '02', february, february + part, '2026-03-04');
      if (part) {
        const [asked, ...others] = await books.problems('2026-03', extra);
        expect([asked!.code, others]).toEqual(['VAT_FILED_CARRIED', []]);
        await answer(books, asked as Asked, { carried: true, unpaid: String(part) });
        extra = {};
      }
      // What is owed of the part left out, of the part carried, and of the months after January.
      let left = january - part;
      let kept = part;
      let owed = february;
      const made: { entryId: string; ofLeft: number; ofKept: number }[] = [];
      const log: unknown[] = [];
      for (let n = 3; n <= 5; n++) {
        const mm = `0${n}`;
        for (let step = 0; step < 2; step++) {
          const date = `2026-${mm}-${10 + step * 5}`;
          const last = made.length && roll() < 0.35 ? made.pop()! : null;
          if (last) {
            await undo(books, last.entryId, date);
            left += last.ofLeft;
            kept += last.ofKept;
            log.push([date, 'undo', last.ofLeft, last.ofKept]);
            continue;
          }
          if (left + kept < 1) continue;
          const amount = roll() < 0.3 ? left + kept : upTo(left + kept);
          const { entry } = await byHand(books, '02', amount, date, `OP-${date}`);
          // Of the whole debt, or of one with a single part left, nothing is asked.
          let ofLeft = Math.min(left, amount);
          if (left > 0 && kept > 0 && amount + 1 < left + kept) {
            const [paid, ...more] = await books.problems(`2026-${mm}`, extra);
            expect([log, paid!.code, more]).toEqual([log, 'VAT_LEFT_OUT_PAID', []]);
            const lowest = Math.max(amount - kept, 0);
            ofLeft = lowest + Math.floor(roll() * (ofLeft - lowest + 1));
            await answer(books, paid as Asked, { ofLeftOut: ofLeft.toFixed(2) });
          }
          left -= ofLeft;
          kept -= amount - ofLeft;
          made.push({ entryId: entry!.id, ofLeft, ofKept: amount - ofLeft });
          log.push([date, 'paid', ofLeft, amount - ofLeft]);
        }
        const vat = upTo(400);
        await booked(books, mm, vat);
        const { rows, balanceDifference } = summaryOf(
          await books.accepted(`2026-${mm}`, extra),
        ) as ReturnType<typeof summaryOf> & VatReturnSummary;
        expect([mm, log, rows.R35_2 ?? 0, balanceDifference]).toEqual([
          mm,
          log,
          kept + owed,
          undefined,
        ]);
        // The return that confirmed the difference seals it.
        extra = {};
        owed += vat;
        await settle(books, `2026-${mm}`, lastDay(n));
      }
    });

  test('a part a person says the return carried is named beside the whole', async () => {
    const books = await start();
    await month(books, '01', 840);
    await books.fact('tax.facilities', 'rescheduling', '2026-02-05');
    await onPaper(books, '02', 700, 1040, '2026-03-20');
    const [asked] = await books.problems('2026-03');
    await answer(books, asked as Asked, { carried: true, unpaid: '340' });
    const { rows, notices } = summaryOf(await books.prepare('D300', '2026-03'));
    expect(rows.R35_2).toBe(1040);
    expect(notices![0]!.message).toContain(
      'a preluat numai 340 din cei 840 de lei de TVA neachitată; 500 de lei au rămas în afara lui, potrivit răspunsului dat de o persoană.',
    );
  });

  test('a confirmed difference that is the older debt: the return left it out, and its payment is no other’s', async () => {
    const differs = (difference: string) => ({
      confirmedOutside: [{ period: '2026-02', difference, reason: 'Decontul a uitat soldul.' }],
    });
    {
      const books = await start();
      await month(books, '01', 210);
      await onPaper(books, '02', 700, 700, '2026-03-20');
      const extra = differs('-210.00');
      expect(await rowsOf(books, '03', extra)).toEqual([700, 0, 0]);
      await byHand(books, '02', 60, '2026-03-24', 'OP-0');
      expect(await rowsOf(books, '03', extra)).toEqual([700, 0, 0]);
      await byHand(books, '02', 150, '2026-03-26', 'OP-1');
      const march = await books.prepare('D300', '2026-03', extra);
      const { rows, notices } = summaryOf(march);
      expect([rows.R35_2, notices!.map(({ code }) => code)]).toEqual([
        700,
        ['OUTSIDE_VAT_CONFIRMED'],
      ]);
      expect(notices![0]!.message).toContain(
        'se consideră că decontul depus nu a preluat cei 210 lei, iar plata lor nu scade rândul 38. Verificați rândul 38 din decontul depus: dacă i-a preluat',
      );
      // Authorized, it seals the difference: the next ones read it there.
      await books.authorize(march.id);
      await books.step(march.id, ...books.filing, 'accepted');
      await byHand(books, '03', 300, '2026-04-20', 'OP-2');
      expect(await rowsOf(books, '04')).toEqual([400, 0, 0]);
    }
  });

  test('a confirmed difference a few lei from the older debt needs no second confirmation', async () => {
    for (const apart of [-1, 1, 2, -2, -3]) {
      const books = await start();
      await month(books, '01', 210);
      await onPaper(books, '02', 700, 700 + apart, '2026-03-20');
      const extra = {
        confirmedOutside: [
          { period: '2026-02', difference: `${apart - 210}.00`, reason: 'A uitat soldul.' },
        ],
      };
      for (const paid of [false, true]) {
        if (paid) await byHand(books, '02', 210, '2026-03-26', 'OP-1');
        const { rows, notices } = summaryOf(await books.prepare('D300', '2026-03', extra));
        expect([apart, paid, rows.R35_2]).toEqual([apart, paid, 700 + apart]);
        expect(notices!.map(({ code }) => code).slice(0, 2)).toEqual([
          'OUTSIDE_VAT_CONFIRMED',
          'OUTSIDE_VAT_ROUNDING',
        ]);
        expect(notices![0]!.message).toContain(
          `este mai mic decât registrele cu ${210 - apart}.00 lei`,
        );
        // The guard names the month in words, and no sum below zero.
        const explained = notices!.find(({ code }) => code === 'VAT_BALANCE_EXPLAINED');
        if (explained) {
          expect(explained.message).toContain('decontul pentru februarie 2026, depus în afara');
          expect(explained.message).not.toMatch(/-\d/);
        }
        expect([apart, explained !== undefined]).toEqual([apart, Math.abs(apart) > 0]);
        expect(notices![1]!.message).toContain(
          `este mai ${apart < 0 ? 'mic' : 'mare'} decât registrele cu ${Math.abs(apart)}.00 lei`,
        );
      }
    }
  });

  test('a debt a person said was carried stays carried when the difference becomes the whole of it', async () => {
    const books = await start();
    await month(books, '01', 840);
    await onPaper(books, '02', 700, 1330, '2026-03-20');
    const extra = (difference: string) => ({
      confirmedOutside: [{ period: '2026-02', difference, reason: 'Verificat.' }],
    });
    const [asked] = await books.problems('2026-03', extra('-210.00'));
    await answer(books, asked as Asked, { carried: true });
    const filed = {
      payable: 1330,
      negative: 0,
      refundRequested: false,
      submittedOn: '2026-03-20',
    };
    await books.filedOutside('2026-02', { ...filed, booksComplete: false });
    const late = await books.document('sale', 'S-LATE', '2026-02-12', {
      net: '3000.00',
      tax: '630.00',
      gross: '3630.00',
    });
    await books.content(late.id, '2026-02', true);
    await books.post('invoices.recognize', { documentId: late.id, account: '704' });
    await books.filedOutside('2026-02', { ...filed, booksComplete: true });
    await settle(books, '2026-02', '2026-02-28', { round: 2 });
    expect(await rowsOf(books, '03', extra('-840.00'))).toEqual([1330, 0, 0]);
    await byHand(books, '02', 840, '2026-03-26', 'OP-1');
    expect(await rowsOf(books, '03', extra('-840.00'))).toEqual([490, 0, 0]);
  });

  test('a confirmed difference that is only a part of the older debt: a person says what it carried', async () => {
    const books = await start();
    await month(books, '01', 840);
    await onPaper(books, '02', 700, 1330, '2026-03-20');
    const extra = {
      confirmedOutside: [
        { period: '2026-02', difference: '-210.00', reason: 'Decontul a uitat o parte.' },
      ],
    };
    expect(await codes(books, '03')).toEqual(['OUTSIDE_VAT_DIFFERS']);
    const [asked, ...others] = await books.problems('2026-03', extra);
    expect([asked!.code, others]).toEqual(['VAT_FILED_CARRIED', []]);
    expect(asked!.message).not.toContain('pregătit în xFactura');
    await answer(books, asked as Asked, { carried: true, unpaid: '630' });
    expect(await rowsOf(books, '03')).toEqual([1330, 0, 0]);
    // Which part a payment extinguished, the books do not say either.
    await byHand(books, '02', 210, '2026-03-26', 'OP-1');
    const [part, ...more] = await books.problems('2026-03');
    expect([part!.code, more]).toEqual(['VAT_LEFT_OUT_PAID', []]);
    expect(part!.message).not.toContain('înlesnire');
    await answer(books, part as Asked, { ofLeftOut: '210.00' });
    expect(await rowsOf(books, '03')).toEqual([1330, 0, 0]);

    // The difference has another cause: the debt was carried, and its payment comes off.
    const other = await start();
    await month(other, '01', 840);
    await onPaper(other, '02', 700, 1330, '2026-03-20');
    const [again] = await other.problems('2026-03', extra);
    await answer(other, again as Asked, { carried: true });
    expect(await codes(other, '03')).toEqual(['OUTSIDE_VAT_DIFFERS']);
    await byHand(other, '02', 210, '2026-03-26', 'OP-1');
    expect(await rowsOf(other, '03', extra)).toEqual([1120, 0, 0]);
  });

  test('a debt within the rounding: the question says that the balance fits both ways', async () => {
    const books = await start();
    await month(books, '01', 5);
    await books.fact('tax.facilities', 'rescheduling', '2026-02-05');
    await onPaper(books, '02', 700, 700, '2026-03-20');
    const [asked, ...others] = await books.problems('2026-03');
    expect([asked!.code, others]).toEqual(['VAT_FILED_CARRIED', []]);
    expect(asked!.message).toContain('atât cu această sumă, cât și fără ea');
    expect(asked!.message).not.toContain('nici fără ea');
    await answer(books, asked as Asked, { carried: false });
    await byHand(books, '02', 5, '2026-03-22', 'OP-1');
    expect(await rowsOf(books, '03')).toEqual([700, 0, 0]);
  });

  test('the opening’s VAT nobody itemized explains the difference to the leu beside a balance left out', async () => {
    const books = await start({ opening: { account: '4424', amount: 900 } });
    await books.fact('tax.facilities', 'insolvency', '2026-01-15');
    const january = summaryOf(
      await month(books, '01', 21, {
        previous: { unpaid: 0, negative: 700 },
        stated: { negative: '0' },
      }),
    );
    expect(january.rows.R38_2).toBe(0);
    const explained = january.notices!.find(({ code }) => code === 'VAT_BALANCE_EXPLAINED');
    expect(explained?.message).toContain('200.00 lei din TVA de recuperat preluată la deschidere');
  });

  test('without the return that leaves the balance out in force, the next one can only be read', async () => {
    const books = await start();
    await month(books, '01', -630);
    await books.fact('tax.facilities', 'insolvency', '2026-02-05');
    await booked(books, '02', 21);
    const [problem] = await books.problems('2026-02');
    await answer(books, problem as Asked, { negative: '0', reason });
    await books.prepare('D300', '2026-02');
    await settle(books, '2026-02', '2026-02-28');
    const draft = await books.prepare('D300', '2026-03');
    expect(summaryOf(draft)).toMatchObject({ uncarried: { period: '2026-02' } });
    const { preview } = await books.s.invoke<ActionView>(
      books.s.owner,
      'declarations.authorize.request',
      { artifactId: draft.id },
    );
    expect((preview as { findings: object[] }).findings).toMatchObject([
      { code: 'PREVIOUS_NOT_IN_FORCE' },
    ]);
    await books.accepted('2026-02');
    await books.fact('tax.facilities', 'none', '2026-03-01');
    expect(await rowsOf(books, '03')).toEqual([21, 0, 0]);
  });

  test('a month filed outside over books kept on the quarter: its days say what it left out', async () => {
    for (const payable of [210, 1050]) {
      const books = await start({ quarterly: true });
      await booked(books, '01', 840);
      await booked(books, '02', 210);
      await books.fact('vat.period', 'monthly', '2026-01-01');
      const filed = { negative: 0, refundRequested: false, booksComplete: true };
      await books.filedOutside('2026-01', { ...filed, payable: 840, submittedOn: '2026-02-24' });
      await books.fact('tax.facilities', 'rescheduling', '2026-02-10');
      const [quarter] = await books.problems('2026-02');
      expect(quarter!.code).toBe('D300_VAT_OUTSIDE');
      await answer(books, quarter as Asked, { value: 'separately' });
      const [covered] = await books.problems('2026-02');
      expect(covered!.code).toBe('VAT_CARRIED_FACILITY');
      await answer(books, covered as Asked, { unpaid: '0', reason });
      const february = await books.prepare('D300', '2026-02');
      await books.authorize(february.id);
      await books.filedOutside('2026-02', { ...filed, payable, submittedOn: '2026-03-24' });
      await books.fact('tax.facilities', 'none', '2026-03-01');
      expect([payable, await rowsOf(books, '03')]).toEqual([payable, [payable, 0, 0]]);
    }
  });
});

describe('a return filed outside, named by the rows of its own form', () => {
  test('December 2025 has its balances on rd. 45 and 46, read by January on rd. 38 and 41', async () => {
    for (const [account, figures, row] of [
      ['4423', { payable: 500, negative: 0 }, 'R35_2'],
      ['4424', { payable: 0, negative: 500 }, 'R38_2'],
    ] as const) {
      const books = await start({ opening: { account, amount: 500 } });
      const filed = { ...figures, refundRequested: false, booksComplete: true };
      await books.filedOutside('2025-12', filed);
      const { rows } = summaryOf(await books.prepare('D300', '2026-01'));
      expect([rows.R35_2, rows.R38_2]).toEqual(
        row === 'R35_2' ? [500, undefined] : [undefined, 500],
      );
    }
  });

  test('its figures are asked for by the form of its period, 2025 or 2026', async () => {
    const asked = async (period: string) => {
      const books = await start();
      const { id } = await books.s.invoke<{ id: string }>(books.s.owner, 'questions.ask', {
        kind: 'obligation.filed',
        subject: { kind: 'obligation', id: `D300/${period}` },
        params: { kind: 'D300', period },
      });
      const list = await books.s.list<{ id: string; prompt: string }>(
        books.s.owner,
        'questions.list',
      );
      return list.find((item) => item.id === id)!.prompt;
    };
    expect(await asked('2025-12')).toContain('TVA de plată (rd. 45) și suma negativă (rd. 46)');
    expect(await asked('2026-03')).toContain('TVA de plată (rd. 44) și suma negativă (rd. 45)');
  });
});
