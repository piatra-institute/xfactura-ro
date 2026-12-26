import { afterAll, describe, expect, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import { canonical } from 'xfactura-core/hash';
import { bankMovements, bankStatements, treasuryAccounts } from '../../source/engine/db/schema';
import type { Actor } from '../../source/engine/kernel/commands';
import type { ProposalView } from '../../source/engine/kernel/views';
import { camt, camtEntry, iban } from './fixtures/bank';
import { invoiceXml } from './fixtures/invoice';
import { journal, scenario, type Scenario } from './scenario';

/*
 * What a bank's file states of its entries, from the file to `bank.movements` and to an
 * explanation: the payments of a batch, the parties of an MT940 text, the bank's code. Every
 * name, account and amount is synthetic.
 */

const open: Scenario[] = [];
afterAll(async () => {
  await Promise.all(open.map((s) => s.dispose()));
});

type Part = {
  part: number;
  amount: string | null;
  counterparty: string | null;
  counterpartyAccount: string | null;
  reference: string | null;
};
type Movement = {
  id: string;
  amount: string | null;
  reference: string | null;
  counterparty: string | null;
  counterpartyAccount: string | null;
  transactionCode: string | null;
  paymentReference: string | null;
  counterpartyCui: string | null;
  partCount: number | null;
  parts: Part[] | null;
  redacted?: true;
};
/** A synthetic CNP with a valid control digit. */
const person = '1800101400016';

/** A Romanian IBAN with valid check digits. */
function ibanOf(bank: string, account: string) {
  const bban = `${bank}${account.padStart(16, '0')}`;
  const digits = `${bban}RO00`.replace(/[A-Z]/g, (letter) => String(letter.charCodeAt(0) - 55));
  return `RO${String(98n - (BigInt(digits) % 97n)).padStart(2, '0')}${bban}`;
}

/** One entry's payments, as camt.053 details. */
const payments = (rows: { amount?: string; name: string; account: string; text: string }[]) =>
  `<NtryDtls>${rows
    .map(
      ({ amount, name, account, text }) =>
        `<TxDtls>${amount ? `<AmtDtls><TxAmt><Amt Ccy="RON">${amount}</Amt></TxAmt></AmtDtls>` : ''}<RltdPties><Cdtr><Nm>${name}</Nm></Cdtr><CdtrAcct><Id><IBAN>${account}</IBAN></Id></CdtrAcct></RltdPties><RmtInf><Ustrd>${text}</Ustrd></RmtInf></TxDtls>`,
    )
    .join('')}</NtryDtls>`;
const accounts = ['RO49AAAA1B31007593840001', 'RO49AAAA1B31007593840002'] as const;
const suppliers = [
  { amount: '121.00', name: 'ALFA SRL', account: accounts[0], text: 'Factura A-1' },
  { amount: '242.00', name: 'BETA SRL', account: accounts[1], text: 'Factura B-1' },
];
const salaries = [
  { amount: '3000.00', name: 'POPESCU ANA', account: accounts[0], text: 'Salariu Ana' },
  { amount: '4000.00', name: 'IONESCU DAN', account: accounts[1], text: 'Salariu Dan' },
];
const batch = (amount: string, rows: Parameters<typeof payments>[0]) =>
  camt({
    opening: '10000.00',
    closing: (10000 - Number(amount)).toFixed(2),
    entries: camtEntry({ amount, bankRef: 'LOT-1', text: 'Lot plati', details: payments(rows) }),
  });

async function setup() {
  const s = await scenario({ cui: '18547290' });
  open.push(s);
  await s.invoke(s.owner, 'profile.record', {
    axis: 'vat.status',
    value: 'normal_vat',
    effectiveFrom: '2026-01-01',
    evidenceId: (await s.evidence('certificat-tva.pdf')).id,
  });
  await s.invoke(s.owner, 'treasury.createAccount', {
    kind: 'bank',
    name: 'Cont curent',
    iban,
    currency: 'RON',
    ledgerAccount: '5121',
    openedOn: '2026-01-01',
  });
  await s.book(
    'ledger.general',
    journal(
      (await s.evidence('balanta.pdf')).id,
      [
        { account: '5121', side: 'D', amount: '10000.00' },
        { account: '1012', side: 'C', amount: '10000.00' },
      ],
      { date: '2026-01-01', purpose: 'opening' },
    ),
  );
  const file = async (name: string, text: string) =>
    (
      await s.invoke<{ id: string }>(s.owner, 'evidence.record', {
        filename: name,
        mediaType: name.endsWith('.xml') ? 'application/xml' : 'text/plain',
        base64: Buffer.from(text).toString('base64'),
      })
    ).id;
  const load = async (text: string, extra: object = {}) =>
    s.invoke<{ statements: { statementId: string; added: number }[] }>(s.owner, 'bank.import', {
      evidenceId: await file(text.startsWith('<') ? 'extras.xml' : 'extras.sta', text),
      ...extra,
    });
  const movements = (actor: Actor = s.owner) => s.list<Movement>(actor, 'bank.movements');
  const bill = async (number: string, counterparty: string, net: string, tax: string) => {
    const evidenceId = await file(
      `${number}.xml`,
      invoiceXml({
        company: '18547290',
        counterparty,
        number,
        date: '2026-10-01',
        net,
        tax,
        gross: (Number(net) + Number(tax)).toFixed(2),
      }),
    );
    const { id } = await s.invoke<{ id: string }>(s.owner, 'invoices.import', { evidenceId });
    return (await s.book('invoices.recognize', { documentId: id, account: '628' })).effect!
      .openItems[0]!.id;
  };
  return { s, load, movements, bill };
}
const codes = (proposal: ProposalView) => proposal.issues.map((issue) => issue.code);

describe('a batch the bank books as one entry', () => {
  test('stays one movement, its payments readable and explained one by one', async () => {
    const { s, load, movements, bill } = await setup();
    await load(batch('363.00', suppliers));
    const [movement, ...others] = await movements();
    expect(others).toEqual([]);
    expect(movement).toMatchObject({
      amount: '-363.00',
      // Two parties: the movement is neither's.
      counterparty: null,
      counterpartyAccount: null,
      transactionCode: 'PMNT/ICDT/DMCT',
      partCount: 2,
    });
    expect(movement!.parts).toEqual([
      {
        part: 1,
        amount: '-121.00',
        counterparty: 'ALFA SRL',
        counterpartyAccount: accounts[0],
        reference: 'Factura A-1',
      },
      {
        part: 2,
        amount: '-242.00',
        counterparty: 'BETA SRL',
        counterpartyAccount: accounts[1],
        reference: 'Factura B-1',
      },
    ]);
    const a = await bill('A-1', '26000020', '100.00', '21.00');
    const b = await bill('B-1', '26000020', '200.00', '42.00');
    const allocate = (first: object, second: object) =>
      s.propose('bank.settle', {
        movementId: movement!.id,
        allocations: [
          { openItem: a, amount: '121.00', ...first },
          { openItem: b, amount: '242.00', ...second },
        ],
      });
    // Swapped, the parts are not of these amounts; a third was never reported.
    const swapped = await allocate({ part: 2 }, { part: 1 });
    expect([swapped.status, codes(swapped)]).toEqual([
      'blocked',
      ['MOVEMENT_PART_AMOUNT', 'MOVEMENT_PART_AMOUNT'],
    ]);
    await s.invoke(s.owner, 'proposals.withdraw', {
      proposalId: swapped.id,
      reason: 'Alta alocare a platilor',
    });
    const third = await allocate({ part: 1 }, { part: 3 });
    expect(codes(third)).toEqual(['MOVEMENT_PART']);
    await s.invoke(s.owner, 'proposals.withdraw', {
      proposalId: third.id,
      reason: 'Alta alocare a platilor',
    });
    // Naming the parts books what naming none does.
    const plain = await allocate({}, {});
    expect(plain.issues).toEqual([]);
    await s.invoke(s.owner, 'proposals.withdraw', {
      proposalId: plain.id,
      reason: 'Alta alocare a platilor',
    });
    const named = await allocate({ part: 1 }, { part: 2 });
    expect(named.issues).toEqual([]);
    expect(named.effect!.lines).toEqual(plain.effect!.lines);
    await s.post(await s.approve(named));
    expect((await s.trialBalance()).rows.find((row) => row.account === '5121')?.closing.debit).toBe(
      '9637.00',
    );
  }, 60_000);

  test('imported again adds nothing, also over a movement recorded before its payments were kept', async () => {
    const { s, load, movements } = await setup();
    const text = batch('363.00', suppliers);
    const first = await load(text);
    const { statementId } = first.statements[0]!;
    expect((await load(text)).statements[0]).toMatchObject({ statementId, added: 0 });
    expect(await movements()).toHaveLength(1);

    // The same statement in the books of a company that imported it before: its movement holds
    // the first payment's party and no payments.
    const { s: old, load: loadOld, movements: movementsOld } = await setup();
    const [statement] = await s.db.read((tx) => tx.select().from(bankStatements));
    const [row] = await s.db.read((tx) => tx.select().from(bankMovements));
    const [account] = await old.db.read((tx) =>
      tx.select().from(treasuryAccounts).where(eq(treasuryAccounts.iban, iban)),
    );
    const theirs = { companyId: old.company.id, treasuryAccountId: account!.id };
    const legacy = {
      ...row!,
      ...theirs,
      counterparty: 'ALFA SRL',
      counterpartyAccount: accounts[0],
      details: canonical({
        transactionCode: 'PMNT/ICDT/DMCT',
        bankReference: 'LOT-1',
        remittance: ['Factura A-1', 'Factura B-1'],
      }),
    };
    const { id: evidenceId } = await old.evidence('extras-vechi.pdf');
    await old.db.write(async (tx) => {
      await tx
        .insert(bankStatements)
        .values({ ...statement!, ...theirs, evidenceId, createdBy: old.owner.actorId });
      await tx.insert(bankMovements).values(legacy);
    });
    expect((await loadOld(text)).statements[0]).toMatchObject({
      statementId: statement!.id,
      added: 0,
    });
    const kept = await old.db.read((tx) =>
      tx.select().from(bankMovements).where(eq(bankMovements.companyId, old.company.id)),
    );
    expect(kept).toEqual([legacy]);
    // What was not kept is not claimed: how many payments it had is unknown.
    expect((await movementsOld())[0]).toMatchObject({
      counterparty: 'ALFA SRL',
      transactionCode: 'PMNT/ICDT/DMCT',
      partCount: null,
      parts: null,
      paymentReference: null,
    });
  }, 60_000);

  test('of salaries is pay by any of its people; no one else’s payments are listed either', async () => {
    const { s, load, movements } = await setup();
    await s.invoke(s.owner, 'payroll.employees.record', {
      lastName: 'Ionescu',
      firstName: 'Dan',
      cnp: person,
      healthFund: 'RO-GL',
    });
    // Only the second person is an employee the books know.
    await load(batch('7000.00', salaries));
    const [mine] = await movements();
    expect(mine!.parts!.map((part) => part.counterparty)).toEqual(['POPESCU ANA', 'IONESCU DAN']);
    // One person's pay is known in it: the total less the other's payment would tell it.
    const [seen] = await movements(s.viewer);
    expect(seen).toMatchObject({
      amount: null,
      counterparty: 'Plată salarii',
      reference: null,
      paymentReference: null,
      partCount: null,
      parts: null,
      redacted: true,
    });
    const items = await s.work(s.viewer, { kinds: ['bank.unexplained'] });
    for (const text of ['POPESCU', 'IONESCU', accounts[0], accounts[1], '3000', '4000.00'])
      expect(JSON.stringify([seen, items])).not.toContain(text);
  }, 60_000);

  test('of people the books do not know lists its payments to no one without personal data', async () => {
    const { s, load, movements } = await setup();
    await load(
      batch(
        '7000.00',
        salaries.map((row, index) => ({ ...row, text: `Decont ${index + 1}` })),
      ),
    );
    const [seen] = await movements(s.viewer);
    expect(seen).toMatchObject({ partCount: 2, parts: null, counterparty: null });
    for (const text of ['POPESCU', 'IONESCU', accounts[0], '3000.00'])
      expect(JSON.stringify(seen)).not.toContain(text);
  }, 60_000);
});

describe('an MT940 statement', () => {
  const statement = (information: string, closing = '9900,00') =>
    [
      ':20:OCT',
      `:25:${iban}`,
      ':28C:1/1',
      ':60F:C261001RON10000,00',
      ':61:2610051005D100,00NTRFNONREF//PAY-1',
      `:86:${information}`,
      `:62F:C261031RON${closing}`,
    ].join('\n');

  test('states its party, account and code; the text stays whole', async () => {
    const { s, load, movements } = await setup();
    const theirs = ibanOf('BTRL', '7001');
    const text = `000+20Plata OP+31${theirs}\n+32GAMA SRL+33RO26000020+23Factura G-1`;
    await load(statement(text));
    const expected = {
      reference: text,
      counterparty: 'GAMA SRL',
      counterpartyAccount: theirs,
      transactionCode: 'NTRF',
      counterpartyCui: '26000020',
      partCount: 1,
      parts: [],
    };
    for (const actor of [s.owner, s.viewer])
      expect((await movements(actor))[0]).toMatchObject(expected);
  }, 60_000);

  test('a CNP a subfield splits or runs into is masked for who may not read it, and nothing else', async () => {
    const theirs = ibanOf('BTRL', '7001');
    const read = async (information: string) => {
      const { s, load, movements } = await setup();
      await load(statement(information));
      const [mine] = await movements();
      expect(mine!.reference).toBe(information);
      const [seen] = await movements(s.viewer);
      // The same text on the worklist, and in the journal once it is booked.
      const title = async (actor: Actor) => {
        const [item] = await s.work<{ message: string; details: { reference: string } }>(actor, {
          kinds: ['bank.unexplained'],
        });
        return [item!.message, item!.details.reference];
      };
      const titles = [await title(s.owner), await title(s.viewer)];
      await s.book('bank.settle', {
        movementId: mine!.id,
        lines: [{ account: '628', amount: '100.00' }],
      });
      const journalOf = async (actor: Actor) =>
        JSON.stringify(
          await s.invoke(actor, 'ledger.journal', { from: '2026-10-01', to: '2026-10-31' }),
        );
      const journals = [await journalOf(s.owner), await journalOf(s.viewer)];
      return { mine: mine!, seen: seen!, titles, journals };
    };
    // The bank cuts the name's subfield, and runs the fiscal code's number into it.
    for (const [information, masked] of [
      [
        `110~20Chirie~31${theirs}~32IONESCU DAN 180010140~330016`,
        `110~20Chirie~31${theirs}~32IONESCU DAN *************`,
      ],
      [
        `000+20Chirie+31${theirs}+32IONESCU DAN+33${person}`,
        `000+20Chirie+31${theirs}+32IONESCU DAN+33*************`,
      ],
      ['Chirie 180010140\n0016 octombrie', 'Chirie ************* octombrie'],
      ['110~20Chirie 18001~\n2101400016', '110~20Chirie *************'],
    ] as const) {
      const { mine, seen, titles, journals } = await read(information);
      expect(seen.reference).toBe(masked);
      expect(titles[1]![1]).toBe(masked);
      const printed = /18001\d*/.exec(information)![0];
      for (const [inClear, shown] of [
        [titles[0]![0]!, titles[1]![0]!],
        [journals[0]!, journals[1]!],
      ]) {
        expect(inClear).toContain(printed);
        expect(shown).not.toContain(printed);
        expect(shown).toContain('*************');
      }
      if (information.includes('~33')) {
        expect(mine.counterparty).toBe('IONESCU DAN 180010140 0016');
        expect(seen.counterparty).toBe('IONESCU DAN *************');
      }
    }
    // Accounts, invoice numbers, amounts, and a text without subfields.
    for (const whole of [
      `000+20Factura 1800101+21400017+31${theirs}+32GAMA SRL+33RO26000020`,
      `110~20Fact 180010~2114000.16 RON ~31${theirs}~32GAMA SRL`,
      '110~20Suma 1800101~21400016,50 lei~32GAMA SRL',
      `Cont ${ibanOf('BTRL', person)}, telefon +40${person}`,
      'Contract 20261005 12345, telefon +40 721234567, comanda 1800101400016789',
      'Plata OP 1234 Beneficiar GAMA SRL Cod fiscal 26000020 Referinta 261005S012345678 Factura 180013140 0011',
    ]) {
      const { seen, titles, journals } = await read(whole);
      expect(seen.reference).toBe(whole);
      expect(titles[1]).toEqual(titles[0]!);
      expect(journals[1]).toBe(journals[0]!);
    }
  }, 120_000);

  test('a payment’s reference its text does not state is shown only with personal data', async () => {
    const { s, load, movements } = await setup();
    const details = `<NtryDtls><TxDtls><Refs><EndToEndId>CHIRIE-POPESCU</EndToEndId></Refs><RltdPties><Cdtr><Nm>DELTA SRL</Nm></Cdtr></RltdPties></TxDtls></NtryDtls>`;
    await load(
      camt({
        opening: '10000.00',
        closing: '9900.00',
        entries: camtEntry({ amount: '100.00', bankRef: 'P-1', text: 'Plata', details }),
      }),
    );
    const [mine] = await movements();
    expect(mine!.paymentReference).toBe('CHIRIE-POPESCU');
    const [seen] = await movements(s.viewer);
    expect(seen!.paymentReference).toBe(
      seen!.reference!.includes('CHIRIE-POPESCU') ? 'CHIRIE-POPESCU' : null,
    );
    expect(seen!.reference).not.toContain('CHIRIE');
  }, 60_000);
});

describe('the financial year of a statement', () => {
  const empty = (from: string, to: string, number = 'E', balance = '10000,00') =>
    `:20:${number}\n:25:${iban}\n:28C:1\n:60F:C${from}RON${balance}\n:62F:C${to}RON${balance}`;

  test('is the one its closing date falls in, for MT940 and camt.053, as when it is named', async () => {
    const { s, load } = await setup();
    const derived = await load(batch('363.00', suppliers));
    const named = await load(batch('363.00', suppliers), { financialYearId: s.year.id });
    expect(named.statements[0]!.statementId).toBe(derived.statements[0]!.statementId);
    expect((await load(empty('261101', '261130', 'E', '9637,00'))).statements).toHaveLength(1);
  }, 60_000);

  test('is refused when none is configured for it, or a file spans two', async () => {
    const { s, load } = await setup();
    expect(await s.refused(load(empty('250101', '250131')))).toMatchObject({
      code: 'FINANCIAL_YEAR',
    });
    expect(
      await s.refused(load(`${empty('261201', '261231')}\n${empty('270101', '270131', 'F')}`)),
    ).toMatchObject({ code: 'FINANCIAL_YEAR' });
  }, 60_000);
});
