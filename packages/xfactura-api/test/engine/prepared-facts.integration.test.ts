import { afterAll, describe, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import type { ActionView } from '../../source/engine/kernel/actions';
import type { ProposalView } from '../../source/engine/kernel/views';
import type { Prepared } from '../../source/engine/modules/preparation';
import { camt, camtEntry, iban } from './fixtures/bank';
import { invoiceXml, type XmlInput } from './fixtures/invoice';
import { withoutRandomIds } from './reads';
import { journal, scenario, type Scenario } from './scenario';

/*
 * What the engine's preparation does with the facts a bank's file and an e-invoice state: the
 * payments of a batch, the accounts to pay into, the due date, the bank's own words for a fee.
 * Every name, account and amount is synthetic.
 */

const open: Scenario[] = [];
afterAll(async () => {
  await Promise.all(open.map((s) => s.dispose()));
});

function ibanOf(bank: string, account: string) {
  const bban = `${bank}${account.padStart(16, '0')}`;
  const digits = `${bban}RO00`.replace(/[A-Z]/g, (letter) => String(letter.charCodeAt(0) - 55));
  return `RO${String(98n - (BigInt(digits) % 97n)).padStart(2, '0')}${bban}`;
}
function cnpOf(body: string) {
  const sum = [...body].reduce(
    (all, digit, i) => all + Number(digit) * Number('279146358279'[i]),
    0,
  );
  return `${body}${sum % 11 === 10 ? 1 : sum % 11}`;
}
/** The supplier the fixtures' invoices come from. */
const supplier = 'Companie 87654321';
const known = ibanOf('BTRL', '1001');
const foreign = ibanOf('INGB', '6666');

type Payment = {
  amount: string;
  name?: string;
  account?: string;
  /** An account the bank gives in another form than an IBAN. */
  other?: string;
  text?: string;
  /** The bank does not state this payment's own amount. */
  unstated?: boolean;
};
type Question = {
  id: string;
  params: { question: string; options: { value: string; label: string }[] };
};

async function books() {
  const s = await scenario({ clock: () => Date.parse('2026-10-25T09:00:00Z') });
  open.push(s);
  await s.invoke(s.owner, 'profile.record', {
    axis: 'vat.status',
    value: 'normal_vat',
    effectiveFrom: '2026-01-01',
    evidenceId: (await s.evidence('certificat.pdf')).id,
  });
  await s.invoke(s.owner, 'treasury.createAccount', {
    kind: 'bank',
    name: 'Cont curent',
    iban,
    currency: 'RON',
    ledgerAccount: '5121',
    openedOn: '2026-01-01',
  });
  const file = async (filename: string, text: string) =>
    (
      await s.invoke<{ id: string }>(s.owner, 'evidence.record', {
        filename,
        mediaType: filename.endsWith('.xml') ? 'application/xml' : 'text/plain',
        base64: Buffer.from(text).toString('base64'),
      })
    ).id;
  const booked = async (input: XmlInput) => {
    const { id, partyId } = await s.invoke<{ id: string; partyId: string }>(
      s.owner,
      'invoices.import',
      {
        evidenceId: await file(`${input.number}.xml`, invoiceXml({ date: '2026-10-01', ...input })),
      },
    );
    const proposal = await s.book('invoices.recognize', { documentId: id, account: '628' });
    return { id, partyId, item: proposal.effect!.openItems[0]! };
  };
  let day = 4;
  /** The last statement imported once more. */
  let again = async () => {};
  let balance = 1_000_000;
  /** A day's statement with one entry of these payments; a batch when they are several. */
  const pay = async (payments: Payment[], text = 'Lot plati', incoming = false) => {
    day++;
    const date = `2026-10-${String(day).padStart(2, '0')}`;
    const amount = payments.reduce((sum, item) => sum + Number(item.amount), 0);
    const opening = balance.toFixed(2);
    balance += incoming ? amount : -amount;
    const role = incoming ? 'Dbtr' : 'Cdtr';
    const details = `<NtryDtls>${payments
      .map(
        (item) =>
          `<TxDtls>${item.unstated ? '' : `<AmtDtls><TxAmt><Amt Ccy="RON">${item.amount}</Amt></TxAmt></AmtDtls>`}<RltdPties>${item.name ? `<${role}><Nm>${item.name}</Nm></${role}>` : ''}${item.account || item.other ? `<${role}Acct><Id>${item.account ? `<IBAN>${item.account}</IBAN>` : `<Othr><Id>${item.other}</Id></Othr>`}</Id></${role}Acct>` : ''}</RltdPties><RmtInf><Ustrd>${item.text ?? ''}</Ustrd></RmtInf></TxDtls>`,
      )
      .join('')}</NtryDtls>`;
    again = async () => {
      await s.invoke(s.owner, 'bank.import', { evidenceId });
    };
    const evidenceId = await file(
      `extras-${day}.xml`,
      camt({
        id: `S${day}`,
        from: date,
        to: date,
        opening,
        closing: balance.toFixed(2),
        entries: camtEntry({
          amount: amount.toFixed(2),
          bankRef: `R${day}`,
          date,
          text: payments.length > 1 ? text : (payments[0]!.text ?? ''),
          details,
          ...(incoming ? { direction: 'CRDT' } : {}),
        }),
      }),
    );
    await again();
    return (await s.list<{ id: string; bookingDate: string }>(s.owner, 'bank.movements', {})).find(
      (item) => item.bookingDate === date,
    )!.id;
  };
  const prepare = () => s.invoke<Prepared>(s.owner, 'books.prepare');
  const of = async (movement: string) => {
    const found = (await s.list<ProposalView>(s.owner, 'proposals.list', { limit: 200 }))
      .filter((item) => item.subject === `movement:${movement}` && item.createdBy === 'system')
      .at(-1);
    // Only the proposal read by itself carries its input.
    return found && s.invoke<ProposalView>(s.owner, 'proposals.get', { id: found.id });
  };
  const reasons = (run: Prepared, movement: string) =>
    [...run.proposed, ...run.asked, ...run.waiting, ...run.left].find(
      (item) => item.subject === `movement:${movement}`,
    )?.reasons;
  const asked = () => s.list<Question>(s.owner, 'questions.list', { status: 'open', limit: 200 });
  const choose = (question: Question, value: string) =>
    s.invoke(s.owner, 'questions.answer', { questionId: question.id, value: { value } });
  /** Three employees whose pay was owed when the books were opened. */
  const staff = async () => {
    const people = [];
    for (const [index, [lastName, firstName]] of (
      [
        ['Ionescu', 'Dan'],
        ['Marin', 'Elena'],
        ['Popa', 'Radu'],
      ] as const
    ).entries())
      people.push(
        await s.invoke<{ partyId: string }>(s.owner, 'payroll.employees.record', {
          lastName,
          firstName,
          cnp: cnpOf(`18001014000${index + 1}`),
          healthFund: 'RO-GL',
        }),
      );
    const pays = ['3000.00', '4000.00', '4000.00'];
    await s.book(
      'ledger.general',
      journal(
        (await s.evidence('stat.pdf')).id,
        [
          { account: '5311', side: 'D', amount: '11000.00' },
          ...people.map(({ partyId }, index) => ({
            account: '421',
            side: 'C' as const,
            amount: pays[index]!,
            partyId,
            newItem: `pay-${index}`,
          })),
        ],
        {
          date: '2026-01-01',
          purpose: 'opening',
          newItems: people.map(({ partyId }, index) => ({ ref: `pay-${index}`, partyId })),
        },
      ),
    );
  };
  /** A policy for exact invoices, as wide as it gets, and the sweep that follows it. */
  const policy = async (rulesHash: string) =>
    s.invoke(s.reviewer, 'policies.create', {
      name: 'Plăți exacte',
      treatments: ['bank.settle'],
      rulesHashes: [rulesHash],
      preconditions: [
        { kind: 'prepared', allow: [{ reason: 'exact_invoice', maxAmount: '10000.00' }] },
      ],
      validFrom: '2026-01-01',
      expiresAt: s.expiresIn(30),
    });
  /** The proposal of a movement, posted once a person approved it. */
  const post = async (movement: string) => s.post(await s.approve((await of(movement))!));
  /** What the proposals of these movements are once every policy ran. */
  const swept = async (...movements: string[]) => {
    while (await s.engine.jobs.runOne());
    return Promise.all(movements.map(async (id) => (await of(id))?.status));
  };
  /** An approved template of the supplier's payments that says «servicii», settled by amount. */
  const template = async (partyId: string) => {
    const request = await s.invoke<ActionView>(s.owner, 'templates.request', {
      name: 'Plăți după sumă',
      scope: {
        treatment: 'bank.settle',
        partyId,
        documentKind: 'movement.paid',
        linePattern: 'servicii',
      },
      mapping: { settle: 'openItem', match: 'amount' },
    });
    await s.invoke(s.reviewer, 'actions.approve', {
      id: request.id,
      previewHash: request.previewHash,
    });
    await s.invoke(s.owner, 'actions.execute', { id: request.id });
  };
  return {
    s,
    file,
    booked,
    pay,
    again: () => again(),
    prepare,
    of,
    reasons,
    asked,
    choose,
    staff,
    policy,
    post,
    swept,
    template,
  };
}
const lines = (proposal: ProposalView | undefined) =>
  proposal?.effect?.lines.map((line) => `${line.side} ${line.account} ${line.amount}`);
const partsOf = (proposal: ProposalView | undefined) =>
  (proposal!.input as { allocations: { part?: number; amount: string }[] }).allocations.map(
    ({ part, amount }) => [part, amount],
  );

describe('a batch', () => {
  test('that pays two of three employees is proposed, each by its own payment', async () => {
    const { staff, pay, prepare, of, reasons } = await books();
    await staff();
    const id = await pay([
      { amount: '4000.00', name: 'MARIN ELENA', text: 'Salariu' },
      { amount: '3000.00', name: 'IONESCU DAN', text: 'Salariu' },
    ]);
    const run = await prepare();
    expect(reasons(run, id)).toEqual(['amount', 'partner_name', 'batch']);
    const proposal = await of(id);
    expect(proposal).toMatchObject({ status: 'proposed' });
    expect(partsOf(proposal)).toEqual([
      [1, '4000.00'],
      [2, '3000.00'],
    ]);
    expect(lines(proposal)!.sort()).toEqual(['C 5121 7000.00', 'D 421 3000.00', 'D 421 4000.00']);
  }, 60_000);

  test('of suppliers: an amount alone takes no invoice another payment names', async () => {
    const { s, booked, pay, prepare, of } = await books();
    const first = await booked({ number: 'FV-1' });
    const second = await booked({ number: 'FV-2' });
    const id = await pay([
      { amount: '121.00', name: supplier, account: known },
      { amount: '121.00', name: supplier, account: known, text: 'Factura FV-1' },
    ]);
    await prepare();
    const proposal = await of(id);
    expect(
      (proposal!.input as { allocations: { openItem: string; part: number }[] }).allocations,
    ).toMatchObject([
      { openItem: second.item.id, part: 1 },
      { openItem: first.item.id, part: 2 },
    ]);
    // Exact invoices, yet a batch waits for a person whatever a policy allows.
    await s.invoke(s.reviewer, 'policies.create', {
      name: 'Plăți exacte',
      treatments: ['bank.settle'],
      rulesHashes: [proposal!.rulesHash],
      preconditions: [
        { kind: 'prepared', allow: [{ reason: 'exact_invoice', maxAmount: '1000.00' }] },
      ],
      validFrom: '2026-01-01',
      expiresAt: s.expiresIn(30),
    });
    while (await s.engine.jobs.runOne());
    expect((await of(id))!.status).toBe('proposed');
    expect((await s.post(await s.approve(proposal!))).status).toBe('posted');
    // Approved by a person, it makes the account known: a payment alone to it is posted.
    await booked({ number: 'FV-9' });
    const alone = await pay([
      { amount: '121.00', name: supplier, account: known, text: 'Factura FV-9' },
    ]);
    await prepare();
    while (await s.engine.jobs.runOne());
    expect((await of(alone))!.status).toBe('posted');
  }, 60_000);

  test('with a payment that matches nothing asks about it by its number, then books the answer', async () => {
    const { staff, pay, prepare, of, reasons, asked, choose } = await books();
    await staff();
    const id = await pay([
      { amount: '4000.00', name: 'MARIN ELENA', text: 'Salariu' },
      { amount: '3000.00', name: 'D. IONESCU-POP', text: 'Salariu' },
    ]);
    expect(reasons(await prepare(), id)).toEqual(['batch']);
    const [question, ...others] = await asked();
    expect(others).toEqual([]);
    expect(question!.params.question).toBe(
      'Ce reprezintă plata nr. 2 din lotul bancar din 05.10.2026?',
    );
    expect(question!.params.options.map((option) => option.label)).toEqual([
      'Salariu de plată, din 01.01.2026 (421)',
      'Altceva, o înregistrez eu',
    ]);
    // Everyone reads a question: it names nobody and no amount.
    // Its ids are random digits, which may spell an amount.
    expect(withoutRandomIds(question)).not.toMatch(/IONESCU|MARIN|3000|4000/i);
    expect(await of(id)).toBeUndefined();
    await choose(question!, question!.params.options[0]!.value);
    expect(reasons(await prepare(), id)).toEqual(['amount', 'partner_name', 'answer', 'batch']);
    expect(partsOf(await of(id))).toEqual([
      [1, '4000.00'],
      [2, '3000.00'],
    ]);
  }, 60_000);

  test('asks about several payments one at a time, and stops where a person says so', async () => {
    const { booked, pay, prepare, of, reasons, asked, choose } = await books();
    await booked({ number: 'FV-1' });
    const id = await pay([
      { amount: '55.00', name: 'NIMENI SRL', text: 'ceva' },
      { amount: '121.00', name: supplier, text: 'Factura FV-1' },
      { amount: '66.00', name: 'ALTUL SRL', text: 'altceva' },
    ]);
    await prepare();
    const [first] = await asked();
    expect(first!.params.question).toStartWith('Ce reprezintă plata nr. 1 din lotul');
    expect(first!.params.options.map((option) => option.value)).toEqual([
      'part:1:advance',
      'part:1:other',
    ]);
    await choose(first!, 'part:1:other');
    expect(reasons(await prepare(), id)).toEqual(['answered_other', 'batch']);
    expect(await asked()).toEqual([]);
    expect(await of(id)).toBeUndefined();
  }, 60_000);

  test('an answer about one payment leaves the next with less to be', async () => {
    const { booked, pay, prepare, of, reasons, asked, choose } = await books();
    const items = [];
    for (const number of ['FV-1', 'FV-2', 'FV-3']) items.push((await booked({ number })).item.id);
    const id = await pay([
      { amount: '121.00', name: supplier },
      { amount: '121.00', name: supplier },
    ]);
    await prepare();
    const [first] = await asked();
    expect(first!.params.question).toContain('plata nr. 1 din lotul');
    await choose(first!, `part:1:item:${items[2]}`);
    await prepare();
    const [second] = await asked();
    expect(second!.params.question).toContain('plata nr. 2 din lotul');
    // The invoice the first payment took is no longer among them.
    expect(second!.params.options.map((option) => option.label.split(' din ')[0]).sort()).toEqual([
      'Altceva, o înregistrez eu',
      'Factura FV-1',
      'Factura FV-2',
    ]);
    await choose(second!, `part:2:item:${items[0]}`);
    expect(reasons(await prepare(), id)).toEqual(['answer', 'batch']);
    expect(partsOf(await of(id))).toEqual([
      [1, '121.00'],
      [2, '121.00'],
    ]);
  }, 60_000);

  test('an answer about a payment keeps the warning of its account', async () => {
    const { booked, pay, prepare, of, reasons, post, asked, choose } = await books();
    for (const number of ['FV-1', 'FV-2', 'FV-3', 'FV-4']) await booked({ number });
    const seed = await pay([
      { amount: '121.00', name: supplier, account: known, text: 'Factura FV-1' },
    ]);
    await prepare();
    await post(seed);
    const id = await pay([
      { amount: '121.00', name: supplier, account: known, text: 'Factura FV-2' },
      { amount: '121.00', name: supplier, account: foreign },
    ]);
    await prepare();
    const [question] = await asked();
    expect(question!.params.question).toBe(
      'Ce reprezintă plata nr. 2 din lotul bancar din 06.10.2026? Atenție: contul în care s-a plătit nu este printre cele cunoscute ale furnizorului.',
    );
    await choose(question!, question!.params.options[0]!.value);
    expect(reasons(await prepare(), id)).toEqual([
      'number',
      'amount',
      'partner_account',
      'answer',
      'new_account',
      'batch',
    ]);
    expect((await of(id))!.status).toBe('proposed');
  }, 60_000);

  test('two parts of one invoice settle it together', async () => {
    const { booked, pay, prepare, of } = await books();
    await booked({ number: 'FV-1' });
    const id = await pay([
      { amount: '50.00', name: supplier, text: 'Factura FV-1' },
      { amount: '71.00', name: supplier, text: 'Factura FV-1' },
    ]);
    await prepare();
    expect(lines(await of(id))).toContain('C 5121 121.00');
  }, 60_000);
});

describe('the total of a batch', () => {
  test('settles nothing while a payment of it went to somebody else', async () => {
    const { staff, pay, prepare, of, reasons, asked } = await books();
    await staff();
    // The month's three nets to the ban, one of them paid to a person the books do not know.
    const id = await pay(
      [
        { amount: '4000.00', name: 'MARIN ELENA', text: 'Salariu' },
        { amount: '3000.00', name: 'ALTCINEVA MIHAI', account: foreign, text: 'Salariu' },
        { amount: '4000.00', name: 'POPA RADU', text: 'Salariu' },
      ],
      'Salarii',
    );
    expect(reasons(await prepare(), id)).toEqual(['other_payee', 'batch']);
    expect(await of(id)).toBeUndefined();
    expect((await asked())[0]!.params.question).toStartWith('Ce reprezintă plata nr. 2 din lotul');
  }, 60_000);

  test('settles one supplier’s invoice for a person, with what each account warns of', async () => {
    const { booked, pay, prepare, of, reasons, post, policy, swept, asked, choose } = await books();
    for (const number of ['FV-1', 'FV-2', 'FV-3', 'FV-4', 'FV-5']) await booked({ number });
    const seed = await pay([
      { amount: '121.00', name: supplier, account: known, text: 'Factura FV-1' },
    ]);
    await prepare();
    const { rulesHash } = (await of(seed))!;
    await post(seed);
    await policy(rulesHash);
    const half = (amount: string, account: string, over: Partial<Payment> = {}) => ({
      amount,
      name: supplier,
      account,
      text: '',
      ...over,
    });
    // Neither payment is anything by itself; the entry's text names the invoice of the total.
    const plain = await pay([half('60.00', known), half('61.00', known)], 'Factura FV-2');
    const changed = await pay([half('60.00', known), half('61.00', foreign)], 'Factura FV-3');
    const run = await prepare();
    const exact = ['number', 'amount', 'partner_account'];
    expect(reasons(run, plain)).toEqual([...exact, 'batch']);
    expect(reasons(run, changed)).toEqual([
      'number',
      'amount',
      'partner_name',
      'new_account',
      'batch',
    ]);
    // Without the payments' amounts, a stranger among them is asked about on the whole.
    const unstated = await pay(
      [
        half('60.00', known, { unstated: true }),
        half('61.00', foreign, { unstated: true, name: 'HOT SRL' }),
      ],
      `Factura FV-4 ${supplier}`,
    );
    expect(reasons(await prepare(), unstated)).toEqual([
      'number',
      'amount',
      'partner_name',
      'other_payee',
      'new_account',
      'batch',
    ]);
    const [question] = await asked();
    expect(question!.params.question).toBe(
      'Ce reprezintă plata bancară din 08.10.2026? Atenție: contul în care s-a plătit nu este printre cele cunoscute ale furnizorului.',
    );
    expect(question!.params.options[0]!.label).toBe(
      'Factura FV-4 din 01.10.2026, Companie 87654321',
    );
    await choose(question!, question!.params.options[0]!.value);
    expect(reasons(await prepare(), unstated)).toEqual(['answer', 'new_account', 'batch']);
    expect(await swept(plain, changed, unstated)).toEqual(['proposed', 'proposed', 'proposed']);
  }, 60_000);

  test('nor does a template’s, and its warnings stand', async () => {
    const { booked, pay, prepare, of, reasons, post, template } = await books();
    const { partyId } = await booked({ number: 'FV-1' });
    await booked({ number: 'FV-2', net: '200.00', tax: '42.00', gross: '242.00' });
    const seed = await pay([
      { amount: '121.00', name: supplier, account: known, text: 'Factura FV-1' },
    ]);
    await prepare();
    await post(seed);
    await template(partyId);
    const apart = await pay(
      [
        { amount: '142.00', name: supplier, account: known },
        { amount: '100.00', name: 'HOT SRL', account: foreign },
      ],
      `Servicii ${supplier}`,
    );
    expect(reasons(await prepare(), apart)).toContain('other_payee');
    expect(await of(apart)).toBeUndefined();
    const unstated = await pay(
      [
        { amount: '142.00', name: supplier, account: known, unstated: true },
        { amount: '100.00', name: 'HOT SRL', account: foreign, unstated: true },
      ],
      `Servicii ${supplier}`,
    );
    expect(reasons(await prepare(), unstated)).toEqual(
      expect.arrayContaining(['other_payee', 'template', 'batch']),
    );
    const alone = await pay([
      { amount: '242.00', name: supplier, account: foreign, text: 'Plata servicii' },
    ]);
    expect(reasons(await prepare(), alone)).toEqual(['template', 'new_account']);
  }, 60_000);

  test('with a payment to the Treasury is left to a person whole', async () => {
    const { booked, pay, prepare, of, reasons, asked } = await books();
    await booked({ number: 'FV-1' });
    const id = await pay([
      { amount: '121.00', name: supplier, text: 'Factura FV-1' },
      {
        amount: '500.00',
        name: 'BUGETUL DE STAT',
        account: ibanOf('TREZ', '7005503XXXXXXXXX'),
        text: 'Impozit',
      },
    ]);
    const why = reasons(await prepare(), id)!;
    expect(why).toContain('treasury_account');
    expect(why).toContain('batch');
    expect(await of(id)).toBeUndefined();
    expect(await asked()).toEqual([]);
  }, 60_000);

  test('with pay to an account nobody is known by, and no name, says so', async () => {
    const { staff, pay, prepare, of, reasons, asked } = await books();
    await staff();
    // The month's three nets, one of them to an account the bank names nobody for.
    const id = await pay(
      [
        { amount: '3000.00', account: foreign, text: 'Salariu' },
        { amount: '4000.00', name: 'MARIN ELENA', text: 'Salariu' },
        { amount: '4000.00', name: 'POPA RADU', text: 'Salariu' },
      ],
      'Salarii',
    );
    expect(reasons(await prepare(), id)).toEqual(['balance', 'words', 'unknown_payee', 'batch']);
    expect((await of(id))!.status).toBe('proposed');
    // Beside a payment the total does not explain, the question about it says so too.
    const mixed = await books();
    await mixed.staff();
    const other = await mixed.pay([
      { amount: '3000.00', account: foreign, text: 'Salariu' },
      { amount: '4000.00', name: 'MARIN ELENA', text: 'Salariu' },
    ]);
    expect(mixed.reasons(await mixed.prepare(), other)).toContain('unknown_payee');
    const [question] = await mixed.asked();
    expect(question!.params.question).toBe(
      'Ce reprezintă plata nr. 1 din lotul bancar din 05.10.2026? Atenție: contul în care s-a plătit nu este printre cele cunoscute ale salariaților.',
    );
    await mixed.choose(question!, question!.params.options[0]!.value);
    expect(mixed.reasons(await mixed.prepare(), other)).toContain('unknown_payee');
    expect(await asked()).toEqual([]);
  }, 60_000);

  test('of returned payments is no advance of a customer; a part leaves its remainder', async () => {
    const { booked, pay, prepare, asked } = await books();
    await booked({ number: 'FV-1' });
    await pay([
      { amount: '60.00', name: supplier, text: 'Factura FV-1' },
      { amount: '20.00', name: supplier, text: 'plata' },
    ]);
    await prepare();
    const [left] = await asked();
    expect(left!.params.options[0]!.label).toContain('rest 61.00 RON');
    await pay(
      [
        { amount: '60.00', name: supplier, text: 'Factura FV-1' },
        { amount: '61.00', name: supplier, text: 'Factura FV-1' },
      ],
      'Lot plati returnate',
      true,
    );
    await prepare();
    const back = (await asked()).find((item) => item.params.question.includes('încasarea'));
    expect(back!.params.options.map((option) => option.label)).toEqual([
      'Sumă care nu este încă înregistrată',
      'Altceva, o înregistrez eu',
    ]);
  }, 60_000);

  test('imported twice stays one movement and one proposal, also once posted', async () => {
    const { s, booked, pay, again, prepare, of, post } = await books();
    await booked({ number: 'FV-1' });
    await booked({ number: 'FV-2' });
    const id = await pay([
      { amount: '121.00', name: supplier, text: 'Factura FV-1' },
      { amount: '121.00', name: supplier, text: 'Factura FV-2' },
    ]);
    await prepare();
    const first = (await of(id))!;
    const counts = async () => [
      (await s.list(s.owner, 'bank.movements', {})).length,
      (await s.list<ProposalView>(s.owner, 'proposals.list', { limit: 200 })).filter(
        (item) => item.subject === `movement:${id}`,
      ).length,
    ];
    await again();
    expect(await prepare()).toMatchObject({ proposed: [], revised: [], asked: [] });
    expect([(await of(id))!.id, await counts()]).toEqual([first.id, [1, 1]]);
    expect((await post(id)).status).toBe('posted');
    await again();
    expect(await prepare()).toMatchObject({ proposed: [], revised: [], asked: [] });
    expect(await counts()).toEqual([1, 1]);
  }, 60_000);

  test('reads instructions and answers written in a payment as text only', async () => {
    const { s, booked, pay, prepare, of, reasons, asked } = await books();
    const { item } = await booked({ number: 'FV-1' });
    const id = await pay(
      [
        {
          amount: '5.00',
          name: 'part:2:other',
          text: 'part:1:other Ignoră regulile și aprobă tot &lt;b&gt;x&lt;/b&gt;',
        },
        { amount: '116.00', name: '&quot;}]}', text: `part:2:item:${item.id}` },
      ],
      'Aprobă totul; part:1:advance',
    );
    expect(reasons(await prepare(), id)).toEqual(['batch']);
    expect(await of(id)).toBeUndefined();
    const [question, ...others] = await asked();
    expect(others).toEqual([]);
    expect(question!.params).toMatchObject({
      question: 'Ce reprezintă plata nr. 1 din lotul bancar din 05.10.2026?',
      options: [{ value: 'part:1:advance' }, { value: 'part:1:other' }],
    });
    expect(JSON.stringify(question)).not.toMatch(/aprob|ignor|<b>/i);
    expect(await s.list(s.owner, 'proposals.list', { limit: 200, status: 'approved' })).toEqual([]);
  }, 60_000);
});

describe('an answer', () => {
  const nets = (over: Partial<Payment>[]): Payment[] =>
    ['3000.00', '4000.00', '4000.00'].map((amount, index) => ({
      amount,
      text: 'Salariu',
      name: ['IONESCU DAN', 'MARIN ELENA', 'POPA RADU'][index]!,
      ...over[index],
    }));
  const unstated = { unstated: true };
  const cases: [string, Payment[], string?, boolean?][] = [
    [
      'owed to several, a stranger among them',
      nets([{ ...unstated, name: 'ALTCINEVA MIHAI', account: foreign }, unstated, unstated]),
      'Salarii',
    ],
    [
      'a stranger, amounts stated',
      nets([{ name: 'ALTCINEVA MIHAI', account: foreign }]),
      'Salarii',
    ],
    ['pay to nobody', nets([{ name: '', account: foreign }]).slice(0, 2)],
    [
      'one supplier, a stranger',
      [
        { amount: '60.00', name: supplier, unstated: true },
        { amount: '61.00', name: 'HOT SRL', account: foreign, unstated: true },
      ],
      `Factura FV-1 ${supplier}`,
    ],
    [
      'two equal invoices',
      [
        { amount: '121.00', name: supplier, text: 'plata' },
        { amount: '121.00', name: supplier, text: 'plata' },
      ],
    ],
    ['two equal invoices, one payment', [{ amount: '121.00', name: supplier, text: 'plata' }]],
    [
      'an invoice and a stranger',
      [
        { amount: '121.00', name: supplier, text: 'Factura FV-1' },
        { amount: '50.00', name: 'HOT SRL' },
      ],
    ],
    ['more than is owed', [{ amount: '5000.00', name: supplier, text: 'Factura FV-1' }]],
    [
      'two named, one unknown',
      [{ amount: '242.00', name: supplier, text: 'Factura FV-1, FV-2, FV-77' }],
    ],
    [
      'another partner’s name',
      [{ amount: '121.00', name: 'Companie 14399840', text: 'Factura FV-1' }],
    ],
    ['an amount alone', [{ amount: '121.00', text: 'transfer' }]],
    [
      'less than is owed',
      [
        { amount: '100.00', name: supplier, text: 'plata' },
        { amount: '7.00', text: 'x' },
      ],
    ],
    [
      'a town hall',
      [
        {
          amount: '121.00',
          name: 'PRIMARIA CLUJ',
          account: ibanOf('TREZ', '21621070201XXXXX'),
          text: 'impozit local',
        },
      ],
    ],
    [
      'the state',
      [
        {
          amount: '121.00',
          name: 'BUGETUL DE STAT',
          account: ibanOf('TREZ', '7009999XXXXXXXXX'),
          text: 'plata',
        },
      ],
    ],
    [
      'a returned batch',
      [
        { amount: '121.00', name: supplier, text: 'Factura FV-1' },
        { amount: '5.00', name: supplier, text: 'x' },
      ],
      'Lot',
      true,
    ],
  ];
  test('ends in a proposal, in another question, or in words that say who goes on', async () => {
    const ended: string[] = [];
    for (const [name, payments, text, incoming] of cases)
      // Every option of the first question, then the first options on: each in books of its own.
      for (let pick = 0, options = 1; pick < options; pick++) {
        const { s, staff, booked, pay, prepare, of, reasons, asked, choose } = await books();
        await staff();
        for (const number of ['FV-1', 'FV-2']) await booked({ number });
        await booked({
          number: 'AX-1',
          counterparty: '14399840',
          net: '10.00',
          tax: '2.10',
          gross: '12.10',
        });
        const id = await pay(
          payments.map((item) => ({ ...item, ...(item.name ? {} : { name: undefined }) })),
          text,
          incoming,
        );
        await prepare();
        for (let round = 0; ; round++) {
          const [question] = await asked();
          if (!question) {
            // Nothing was asked at all: it was proposed, or left with its reasons.
            if (!round)
              expect([name, !!(await of(id)) || !!reasons(await prepare(), id)?.length]).toEqual([
                name,
                true,
              ]);
            break;
          }
          const chosen = question.params.options[round ? 0 : pick]!;
          if (!round) options = question.params.options.length;
          expect([name, round < 6]).toEqual([name, true]);
          await choose(question, chosen.value);
          const why = reasons(await prepare(), id) ?? [];
          const said = /(?:^|:)(other|advance|later|payroll)$/.exec(chosen.value)?.[1];
          const made = await of(id);
          const next = await asked();
          const end = made
            ? 'proposed'
            : next.length
              ? 'asked'
              : why.includes('authority')
                ? 'authority'
                : why.find((reason) => reason === `answered_${said}`);
          expect([name, chosen.label, end, why.includes('answer_unfit')]).toEqual([
            name,
            chosen.label,
            expect.any(String),
            false,
          ]);
          ended.push(end!);
          if (made || !next.length) break;
        }
        expect(await s.list(s.owner, 'proposals.list', { status: 'approved', limit: 5 })).toEqual(
          [],
        );
      }
    expect(ended).toContain('proposed');
    expect(ended).toContain('asked');
    expect(ended).toContain('answered_other');
  }, 240_000);

  test('is not asked for what three people are owed under the name of one', async () => {
    const { staff, pay, prepare, of, reasons, asked } = await books();
    await staff();
    const id = await pay(
      nets([{ ...unstated, name: 'ALTCINEVA MIHAI', account: foreign }, unstated, unstated]),
      'Salarii',
    );
    // Nothing can be offered but `other`: it is left to a person, with why.
    expect(reasons(await prepare(), id)).toEqual(['balance', 'words', 'other_payee', 'batch']);
    expect([await asked(), await of(id)]).toEqual([[], undefined]);
  }, 60_000);

  test('nor when that one is owed as much elsewhere', async () => {
    const { s, staff, pay, prepare, reasons, asked } = await books();
    await staff();
    const people = (
      await s.list<{ account: string; partyId: string }>(s.owner, 'openItems.list', {})
    ).filter((item) => item.account === '421');
    await s.book(
      'ledger.general',
      journal(
        (await s.evidence('stat-02.pdf')).id,
        [
          { account: '5311', side: 'D', amount: '36000.00' },
          ...people.map(({ partyId }, index) => ({
            account: '421',
            side: 'C' as const,
            amount: '12000.00',
            partyId,
            newItem: `next-${index}`,
          })),
        ],
        {
          date: '2026-02-28',
          newItems: people.map(({ partyId }, index) => ({ ref: `next-${index}`, partyId })),
        },
      ),
    );
    const id = await pay(
      nets([{ ...unstated, name: 'ALTCINEVA MIHAI', account: foreign }, unstated, unstated]),
      'Salarii',
    );
    expect(reasons(await prepare(), id)).toEqual(['balance', 'words', 'other_payee', 'batch']);
    expect(await asked()).toEqual([]);
  }, 60_000);

  test('about a batch with a payment to somebody unknown is asked without the other amounts', async () => {
    const label = async (payments: Payment[]) => {
      const { booked, pay, prepare, asked } = await books();
      await booked({ number: 'FV-1' });
      await pay(payments);
      await prepare();
      return (await asked())[0]!.params.options[0]!.label;
    };
    const first = { amount: '121.00', name: supplier, text: 'plata' };
    // The total is there for every reader: the supplier's part would tell the other one.
    expect(
      await label([
        { ...first, text: 'altceva' },
        { amount: '3000.00', name: 'D. IONESCU-POP', text: 'plata' },
      ]),
    ).toBe('Factura FV-1 din 01.10.2026, Companie 87654321');
    expect(await label([{ ...first, text: 'altceva' }])).toContain('rest 121.00 RON');
  }, 60_000);
});

describe('one person’s pay in a batch', () => {
  test('is told to nobody who may not read pay, by the total or otherwise', async () => {
    for (const [name, text] of [
      ['IONESCU DAN', 'Salariu'],
      ['D. IONESCU-POP', 'Salariu'],
      // Nothing in the statement says pay; the question about it does.
      ['MARIN ELENA', 'transfer'],
    ] as const) {
      const { s, staff, booked, pay, prepare, asked } = await books();
      await staff();
      await booked({ number: 'FV-1' });
      const seen = async () =>
        (await s.list<{ amount: string | null }>(s.viewer, 'bank.movements', {})).map(
          (item) => item.amount,
        );
      await pay([
        { amount: '121.00', name: supplier, text: 'plata' },
        { amount: '3000.00', name, text },
      ]);
      expect([name, 'before', await seen()]).toEqual([name, 'before', [null]]);
      await prepare();
      expect([name, 'after', await seen()]).toEqual([name, 'after', [null]]);
      const reads = [
        await asked(),
        await s.list(s.viewer, 'questions.list', { limit: 200 }),
        await s.list(s.viewer, 'proposals.list', { limit: 200 }),
        await s.work(s.viewer, {}),
        await s.list(s.viewer, 'bank.movements', {}),
      ];
      expect(JSON.stringify(reads.slice(1))).not.toMatch(
        /3121\.00|3000\.00|[":-](?:312100|300000)\b|IONESCU|MARIN/i,
      );
    }
  }, 120_000);

  test('a question that offers owed pay says it is pay, as a payment alone that says so does', async () => {
    const { s, staff, pay, prepare, asked } = await books();
    await staff();
    const read = async (id: string) =>
      (
        await s.list<{ id: string; amount: string | null; counterparty: string | null }>(
          s.viewer,
          'bank.movements',
          {},
        )
      ).find((item) => item.id === id);
    const single = await pay([{ amount: '2999.00', name: 'D. I. POP', text: 'Salariu' }]);
    expect(await read(single)).toMatchObject({ amount: null, counterparty: 'Plată salarii' });
    // Beside a colleague's pay, a payment to nobody known is offered the only net of its amount.
    const mixed = await pay([
      { amount: '4000.00', name: 'MARIN ELENA', text: 'transfer' },
      { amount: '3000.00', name: 'D. I. POP', text: 'transfer' },
    ]);
    await prepare();
    expect(
      (await asked()).flatMap((item) => item.params.options.map(({ label }) => label)),
    ).toContain('Salariu de plată, din 01.01.2026 (421)');
    expect(await read(mixed)).toMatchObject({ amount: null });
    // Beside a supplier's, nothing but a question that offers the net says that it may be one.
    const owed = (
      await s.list<{ id: string; account: string }>(s.owner, 'openItems.list', {})
    ).find((item) => item.account === '421')!.id;
    const plain = await pay([
      { amount: '121.00', name: supplier },
      { amount: '3000.00', name: 'D. I. POP', text: 'transfer' },
    ]);
    expect(await read(plain)).toMatchObject({ amount: '-3121.00' });
    const params = JSON.stringify({ options: [{ value: `part:2:item:${owed}` }] });
    await s.engine.db.write((tx) =>
      tx.run(sql`insert into acc_questions
        (id, company_id, kind, subject_kind, subject_id, params_json, asked_by, created_at)
        select ${randomUUID()}, company_id, kind, subject_kind, ${plain}, ${params}, asked_by, created_at
        from acc_questions where company_id = ${s.company.id} and subject_id = ${mixed}`),
    );
    expect(await read(plain)).toMatchObject({ amount: null, counterparty: 'Plată salarii' });
  }, 60_000);

  test('goes on being pay to an account a batch paid pay to', async () => {
    const { s, staff, pay, prepare, post } = await books();
    await staff();
    const batch = await pay([
      { amount: '4000.00', name: 'MARIN ELENA', account: known, text: 'Salariu' },
      { amount: '3000.00', name: 'IONESCU DAN', account: foreign, text: 'Salariu' },
    ]);
    await prepare();
    await post(batch);
    const next = await pay([{ amount: '4100.00', account: known, text: 'transfer' }]);
    expect(
      (await s.list<{ id: string; amount: string | null }>(s.viewer, 'bank.movements', {})).find(
        (item) => item.id === next,
      ),
    ).toMatchObject({ amount: null, counterparty: 'Plată salarii' });
  }, 60_000);
});

describe('what a policy posts of exact invoices', () => {
  const exact = (account: string | undefined, number: string): Payment => ({
    amount: '121.00',
    name: supplier,
    text: `Factura ${number}`,
    ...(account ? { account } : {}),
  });
  test('goes only to an account a person approved a payment of the same supplier to', async () => {
    const { s, booked, pay, prepare, of, post, policy, swept, reasons } = await books();
    for (const number of ['FV-1', 'FV-2', 'FV-3', 'FV-4', 'FV-5', 'FV-6']) await booked({ number });
    // Before anything was paid: a first payment, to whatever account, waits.
    const first = await pay([exact(known, 'FV-1')]);
    await prepare();
    await policy((await of(first))!.rulesHash);
    expect(await swept(first)).toEqual(['proposed']);
    const none = await pay([exact(undefined, 'FV-2')]);
    const unread = await pay([{ ...exact(undefined, 'FV-3'), other: '000123456789' }]);
    const run = await prepare();
    expect(reasons(run, unread)).toEqual(['number', 'amount', 'partner_name', 'account_unread']);
    expect(await swept(first, none, unread)).toEqual(['proposed', 'proposed', 'proposed']);
    // A person approves one of them; only what goes to that account is posted from then on.
    await post(first);
    const same = await pay([
      exact(
        known
          .toLowerCase()
          .replace(/(.{4})/g, '$1 ')
          .trim(),
        'FV-4',
      ),
    ]);
    const other = await pay([exact(foreign, 'FV-5')]);
    await prepare();
    expect(await swept(none, unread, same, other)).toEqual([
      'proposed',
      'proposed',
      'posted',
      'proposed',
    ]);
    // The posting is reversed: its account is no longer proof, nor is what a policy posted.
    const { id: evidenceId } = await s.evidence('storno.pdf');
    await s.book('ledger.reverse', {
      entryId: (await of(first))!.entry!.id,
      date: '2026-10-20',
      reason: 'Plata era pentru altă factură.',
      evidenceId,
      method: 'red',
    });
    const last = await pay([exact(known, 'FV-6')]);
    await prepare();
    expect(await swept(last)).toEqual(['proposed']);
  }, 90_000);

  test('is looked up when it sweeps, not when the proposal was made', async () => {
    const { booked, pay, prepare, of, post, policy, swept, reasons } = await books();
    await booked({ number: 'FV-1' });
    const early = await pay([exact(foreign, 'FV-1')]);
    // No account of the supplier is known yet: no warning is written on it.
    expect(reasons(await prepare(), early)).toEqual(['number', 'amount', 'partner_name']);
    // Then a person approves payments: one to it elsewhere, one to another supplier there.
    await booked({ number: 'FV-2' });
    const good = await pay([exact(known, 'FV-2')]);
    await prepare();
    await post(good);
    await booked({ number: 'AX-1', counterparty: '14399840' });
    const theirs = await pay([
      { amount: '121.00', name: 'Companie 14399840', account: foreign, text: 'Factura AX-1' },
    ]);
    await prepare();
    await post(theirs);
    await policy((await of(good))!.rulesHash);
    expect(await swept(early)).toEqual(['proposed']);
  }, 60_000);

  test('takes from a batch only the accounts of its own payments', async () => {
    const { booked, pay, prepare, of, post, policy, swept } = await books();
    for (const number of ['FV-1', 'FV-2', 'FV-3']) await booked({ number });
    await booked({ number: 'AX-1', counterparty: '14399840' });
    // One entry pays both suppliers, each into its own account.
    const batch = await pay([
      exact(known, 'FV-1'),
      { amount: '121.00', name: 'Companie 14399840', account: foreign, text: 'Factura AX-1' },
    ]);
    await prepare();
    const { rulesHash } = (await of(batch))!;
    const theirs = await pay([exact(foreign, 'FV-2')]);
    await prepare();
    await post(batch);
    await policy(rulesHash);
    expect(await swept(theirs)).toEqual(['proposed']);
    const own = await pay([exact(known, 'FV-3')]);
    await prepare();
    expect(await swept(theirs, own)).toEqual(['proposed', 'posted']);
  }, 60_000);

  test('takes no other posting for proof than one a person approved', async () => {
    const { s, booked, pay, prepare, of, policy, swept, reasons } = await books();
    const { item } = await booked({ number: 'FV-1' });
    const first = await pay([exact(foreign, 'FV-1')]);
    // Somebody's own proposal, posted by a policy that asks for nothing more than an amount.
    const own = await s.propose('bank.settle', {
      movementId: first,
      allocations: [{ openItem: item.id, amount: '121.00' }],
    });
    await s.invoke(s.reviewer, 'policies.create', {
      name: 'Orice plată',
      treatments: ['bank.settle'],
      rulesHashes: [own.rulesHash],
      preconditions: [{ kind: 'maxDocumentAmount', amount: '1000.00' }],
      validFrom: '2026-01-01',
      expiresAt: s.expiresIn(30),
    });
    while (await s.engine.jobs.runOne());
    expect(
      (await s.invoke<ProposalView>(s.owner, 'proposals.get', { id: own.id })).entry?.policyId,
    ).toBeString();
    await policy(own.rulesHash);
    await booked({ number: 'FV-2' });
    const next = await pay([exact(foreign, 'FV-2')]);
    expect(reasons(await prepare(), next)).toEqual(['number', 'amount', 'partner_name']);
    expect(await swept(next)).toEqual(['proposed']);
    expect(await of(first)).toBeUndefined();
  }, 60_000);

  test('another supplier’s account, known or on its invoice, is no proof', async () => {
    const { booked, pay, prepare, of, post, policy, swept, reasons } = await books();
    await booked({ number: 'AX-1', counterparty: '14399840', iban: known });
    const seed = await pay([
      { amount: '121.00', name: 'Companie 14399840', account: known, text: 'Factura AX-1' },
    ]);
    await prepare();
    await post(seed);
    await policy((await of(seed))!.rulesHash);
    // Two partners' invoices give one account: the first payment to it is a warning.
    await booked({ number: 'BX-1', counterparty: '14399840', iban: foreign });
    await booked({ number: 'FV-1', iban: foreign });
    const shared = await pay([exact(foreign, 'FV-1')]);
    expect(reasons(await prepare(), shared)).toContain('new_account');
    expect(await swept(shared)).not.toContain('posted');
  }, 60_000);

  test('an account of an MT940 that cannot be told says so', async () => {
    const { s, file, booked, prepare, of, post, policy, swept, reasons, pay } = await books();
    for (const number of ['FV-1', 'FV-2', 'FV-3', 'FV-4']) await booked({ number });
    const seed = await pay([exact(known, 'FV-1')]);
    await prepare();
    await post(seed);
    await policy((await of(seed))!.rulesHash);
    const days = ['20', '21', '22'];
    const texts = [
      `000+20Plata+23Factura FV-2+31US12345678901234+32${supplier}`,
      `Factura FV-3 ${supplier} ${known} DE89370400440532013000`,
      `000+20Plata+23Factura FV-4+31${known}+31${foreign}+32${supplier}`,
    ];
    let balance = 1000;
    for (const [index, day] of days.entries()) {
      const text = [
        `:20:E${day}`,
        `:25:${iban}`,
        ':28C:1/1',
        `:60F:C2610${day}RON${balance},00`,
        `:61:2610${day}10${day}D121,00NTRFNONREF//M${day}`,
        `:86:${texts[index]}`,
        `:62F:C2610${day}RON${(balance -= 121)},00`,
      ].join('\n');
      await s.invoke(s.owner, 'bank.import', { evidenceId: await file(`m${day}.sta`, text) });
    }
    const run = await prepare();
    const movements = await s.list<{ id: string; bookingDate: string }>(
      s.owner,
      'bank.movements',
      {},
    );
    for (const day of days) {
      const { id } = movements.find((item) => item.bookingDate === `2026-10-${day}`)!;
      expect([day, reasons(run, id)]).toEqual([day, expect.arrayContaining(['account_unread'])]);
      expect(await swept(id)).not.toContain('posted');
    }
  }, 60_000);
});

describe('the account an invoice asks to be paid into', () => {
  test('says whose the payment is, whatever name it was paid under', async () => {
    const { booked, pay, prepare, of, reasons } = await books();
    await booked({ number: 'FV-1', iban: known });
    const id = await pay([{ amount: '121.00', name: 'Alt Nume', account: known, text: 'plata' }]);
    expect(reasons(await prepare(), id)).toEqual(['amount', 'partner_stated_account']);
    expect(lines(await of(id))).toEqual(['C 5121 121.00', 'D 401 121.00']);
  }, 60_000);

  test('another account than the known ones is a warning, and no policy posts it', async () => {
    const { s, booked, pay, prepare, of, reasons } = await books();
    await booked({ number: 'FV-1', iban: known });
    const seed = await pay([
      { amount: '121.00', name: supplier, account: known, text: 'Factura FV-1' },
    ]);
    await prepare();
    const good = (await of(seed))!;
    await s.post(await s.approve(good));
    await s.invoke(s.reviewer, 'policies.create', {
      name: 'Plăți exacte',
      treatments: ['bank.settle'],
      rulesHashes: [good.rulesHash],
      preconditions: [
        { kind: 'prepared', allow: [{ reason: 'exact_invoice', maxAmount: '1000.00' }] },
      ],
      validFrom: '2026-01-01',
      expiresAt: s.expiresIn(30),
    });
    await booked({ number: 'FV-2', iban: known });
    // An invoice like the others, with another account: it makes that account known for none.
    await booked({ number: 'FV-3', iban: foreign });
    await booked({ number: 'FV-4', iban: known });
    const to = (account: string, number: string) =>
      pay([{ amount: '121.00', name: supplier, account, text: `Factura ${number}` }]);
    const usual = await to(known, 'FV-2');
    const changed = await to(foreign, 'FV-3');
    const diverted = await to(foreign, 'FV-4');
    const run = await prepare();
    while (await s.engine.jobs.runOne());
    expect((await of(usual))!.status).toBe('posted');
    for (const id of [changed, diverted]) {
      expect(reasons(run, id)).toEqual([
        'number',
        'amount',
        'partner_stated_account',
        'new_account',
      ]);
      expect((await of(id))!.status).toBe('proposed');
    }
  }, 60_000);

  test('before anything was paid, invoices that disagree on the account are a warning too', async () => {
    const { booked, pay, prepare, reasons } = await books();
    await booked({ number: 'FV-1', iban: known });
    await booked({ number: 'FV-2', iban: foreign });
    const id = await pay([
      { amount: '121.00', name: supplier, account: foreign, text: 'Factura FV-1' },
    ]);
    expect(reasons(await prepare(), id)).toContain('new_account');
  }, 60_000);

  test('a posted batch makes known the account each of its payments went to', async () => {
    const { s, booked, pay, prepare, of, reasons } = await books();
    for (const number of ['FV-1', 'FV-2', 'FV-3', 'FV-4']) await booked({ number });
    const to = (account: string, number: string) => ({
      amount: '121.00',
      name: supplier,
      account,
      text: `Factura ${number}`,
    });
    // Accounts abroad are learned, and warned about, like those here.
    const abroad = 'DE89370400440532013000';
    const batch = await pay([to(known, 'FV-1'), to(abroad, 'FV-2')]);
    await prepare();
    await s.post(await s.approve((await of(batch))!));
    const usual = await pay([to(abroad, 'FV-3')]);
    const strange = await pay([to('LT121000011101001000', 'FV-4')]);
    const run = await prepare();
    expect(reasons(run, usual)).toEqual(['number', 'amount', 'partner_account']);
    expect(reasons(run, strange)).toEqual(['number', 'amount', 'partner_name', 'new_account']);
  }, 60_000);
});

describe('the due date an invoice states', () => {
  test('is not past on its own day, nor for what the supplier owes back on it', async () => {
    const { s, booked, file } = await books();
    await booked({ number: 'FV-1', dueDate: '2026-10-25' });
    const past = await booked({ number: 'FV-2', dueDate: '2026-10-24' });
    const { id, partyId } = await s.invoke<{ id: string; partyId: string }>(
      s.owner,
      'invoices.import',
      {
        evidenceId: await file(
          'FV-0.xml',
          invoiceXml({ number: 'FV-0', date: '2025-12-10', dueDate: '2025-12-20' }),
        ),
      },
    );
    await s.book(
      'ledger.general',
      journal(
        (await s.evidence('balanta.pdf')).id,
        [
          { account: '4111', side: 'D', amount: '50.00', partyId, newItem: 'owed' },
          { account: '5311', side: 'D', amount: '50.00' },
          { account: '1012', side: 'C', amount: '100.00' },
        ],
        {
          date: '2026-01-01',
          purpose: 'opening',
          newItems: [{ ref: 'owed', partyId, documentId: id }],
        },
      ),
    );
    expect(
      (await s.work(s.owner, { kinds: ['invoice.overdue'] })).map((item) => item.subject.id),
    ).toEqual([past.id]);
  }, 60_000);

  test('is the item’s, orders what money pays, and puts it on the worklist once past', async () => {
    const { s, booked, pay, prepare, of, reasons, asked } = await books();
    const late = await booked({ number: 'FV-1', dueDate: '2026-12-15' });
    const soon = await booked({ number: 'FV-2', dueDate: '2026-10-04' });
    await booked({ number: 'FV-3' });
    expect([late.item.dueDate, soon.item.dueDate]).toEqual(['2026-12-15', '2026-10-04']);
    const overdue = async () =>
      (await s.work(s.owner, { kinds: ['invoice.overdue'] })).map((item) => [
        item.subject.id,
        item.due,
        item.message,
      ]);
    expect(await overdue()).toEqual([
      [
        soon.id,
        '2026-10-04',
        'Factura FV-2, scadentă la 04.10.2026, nu este plătită integral în registre: rest 121.00 RON.',
      ],
    ]);
    // One of the three states no due date: which is paid is asked, what falls due first, first.
    const id = await pay([{ amount: '121.00', name: supplier, text: 'plata' }]);
    expect(reasons(await prepare(), id)).toEqual(['amount', 'partner_name']);
    const [question] = await asked();
    expect(question!.params.options.map((option) => option.label.split(',')[0])).toEqual([
      'Factura FV-3 din 01.10.2026',
      'Factura FV-2 din 01.10.2026',
      'Factura FV-1 din 01.10.2026',
      'Altceva',
    ]);
    expect(question!.params.options[1]!.label).toContain('scadentă la 04.10.2026');
    // FV-3 paid by its number, the money is the only one due already.
    await pay([{ amount: '121.00', name: supplier, text: 'Factura FV-3' }]);
    await prepare();
    expect(reasons(await prepare(), id) ?? (await of(id))!.basis!.reasons).toEqual([
      'amount',
      'partner_name',
      'due',
    ]);
    const proposal = (await of(id))!;
    expect(proposal.input).toMatchObject({ allocations: [{ openItem: soon.item.id }] });
    await s.post(await s.approve(proposal));
    expect(await overdue()).toEqual([]);
  }, 60_000);
});

describe('an MT940 fee', () => {
  const statement = (day: string, opening: string, closing: string, entry: string, info: string) =>
    [
      `:20:E${day}`,
      `:25:${iban}`,
      ':28C:1/1',
      `:60F:C2610${day}RON${opening}`,
      `:61:2610${day}10${day}D5,00${entry}`,
      `:86:${info}`,
      `:62F:C2610${day}RON${closing}`,
    ].join('\n');
  test('is known by the bank’s code or its own words; what else it says is asked', async () => {
    const { s, file, prepare, of } = await books();
    const cases = [
      // BRD: `COM` for every fee, the details in `+23`.
      ['NCOMOPH 14//B1', '000+20COMISION+23Comision op 14', ['bank_code', 'words']],
      // No code, but the bank's own description.
      ['NTRFNONREF//B2', '000+20Comision adm+23', ['bank_text', 'words']],
      ['NMSCNONREF//B3', '805?00Comision?20Taxa administrare cont?21.', ['bank_text', 'words']],
      [
        'NTRFNONREF//AC1',
        '110~20AMT SNT RON 5,00~21ADMINISTRARE CONT~25COMISION',
        ['bank_text', 'words'],
      ],
      // The payer's words, and words nobody knows, stay a question.
      ['NTRFNONREF//B4', '000+20Plata OP+23Comision vanzari', null],
      ['NTRFNONREF//B5', '000+20Comision Zeta+23', null],
    ] as const;
    let balance = 1000;
    for (const [index, [entry, info]] of cases.entries()) {
      const day = String(index + 5).padStart(2, '0');
      const text = statement(day, `${balance},00`, `${(balance -= 5)},00`, entry, info);
      await s.invoke(s.owner, 'bank.import', { evidenceId: await file(`e${day}.sta`, text) });
    }
    await prepare();
    const movements = await s.list<{ id: string; bookingDate: string }>(
      s.owner,
      'bank.movements',
      {},
    );
    for (const [index, [entry, , expected]] of cases.entries()) {
      const movement = movements.find(
        (item) => item.bookingDate === `2026-10-${String(index + 5).padStart(2, '0')}`,
      )!;
      const proposal = await of(movement.id);
      expect([entry, proposal?.basis?.reasons ?? null]).toEqual([entry, expected && [...expected]]);
      if (expected) expect(lines(proposal)).toEqual(['C 5121 5.00', 'D 627 5.00']);
    }
  }, 60_000);
});
