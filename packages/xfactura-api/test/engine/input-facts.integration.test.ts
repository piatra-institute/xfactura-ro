import { afterAll, describe, expect, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import { canonical, hashOf } from 'xfactura-core/hash';
import { parseInvoiceXml, withoutStatedFacts } from 'xfactura-core/ubl/invoice-document';
import { documents, evidence, partyVersions } from '../../source/engine/db/schema';
import type { Actor } from '../../source/engine/kernel/commands';
import type { ProposalView } from '../../source/engine/kernel/views';
import { invoiceXml, type XmlInput } from './fixtures/invoice';
import { journal, scenario, type Scenario } from './scenario';

/*
 * The facts an e-Factura states beside its amounts, from the file to what the operations return:
 * read once, never typed again, and never shown to a reader who may not read personal data when
 * they are a person's. Every party, code, account and amount is synthetic.
 */

const open: Scenario[] = [];
afterAll(async () => {
  await Promise.all(open.map((s) => s.dispose()));
});

const cui = '18547290';
const supplier = '26000020';
const iban = 'RO49AAAA1B31007593840000';
/** A synthetic CNP with a valid control digit. */
const person = '1800101400016';
const facts: XmlInput = {
  company: cui,
  counterparty: supplier,
  number: 'F-100',
  date: '2026-08-05',
  dueDate: '2026-09-04',
  iban,
  paymentReference: 'F-100/2026',
  supplierAddress: { street: 'Str. Exemplu 1', city: 'Cluj-Napoca', county: 'RO-CJ' },
};
const recorded = { lines: ['Bd. Unirii 5'], city: 'Brașov', subdivision: 'RO-BV', country: 'RO' };

type Detail = {
  id: string;
  partyId: string;
  body: {
    dueDate?: string;
    payeeIbans?: string[];
    paymentReference?: string;
    supplier: { address?: { city?: string } };
    customer: { address?: { city?: string } };
    lines: { quantity?: string; unitCode?: string }[];
  };
  redacted?: true;
};
type PartyDetail = {
  details: unknown;
  statedAddress: { address: { city?: string }; documentId: string; date: string } | null;
  redacted?: true;
};

async function setup() {
  const s = await scenario({ cui });
  open.push(s);
  const file = async (name: string, xml: string) =>
    (
      await s.invoke<{ id: string }>(s.owner, 'evidence.record', {
        filename: name,
        mediaType: 'application/xml',
        base64: Buffer.from(xml).toString('base64'),
      })
    ).id;
  const receive = async (input: XmlInput) => {
    const xml = invoiceXml(input);
    const evidenceId = await file(`${input.number}.xml`, xml);
    const { id } = await s.invoke<{ id: string }>(s.owner, 'invoices.import', { evidenceId });
    return { id, evidenceId, xml };
  };
  const read = (id: string, actor: Actor = s.owner) =>
    s.invoke<Detail>(actor, 'documents.get', { id });
  const party = (partyId: string, actor: Actor = s.owner) =>
    s.invoke<PartyDetail>(actor, 'parties.get', { partyId });
  return { s, file, receive, read, party };
}

describe('the facts an invoice states', () => {
  test('are returned by documents.get, and a viewer reads a company’s', async () => {
    const { s, receive, read } = await setup();
    const { id } = await receive(facts);
    for (const actor of [s.owner, s.viewer]) {
      const detail = await read(id, actor);
      expect(detail.body).toMatchObject({
        dueDate: '2026-09-04',
        payeeIbans: [iban],
        paymentReference: 'F-100/2026',
        supplier: { address: { lines: ['Str. Exemplu 1'], city: 'Cluj-Napoca' } },
        lines: [{ quantity: '1', unitCode: 'HUR' }],
      });
      expect(detail).not.toHaveProperty('redacted');
    }
  }, 60_000);

  test('a document recorded before they were kept stays as it was, and is still the same one', async () => {
    const { s, receive, read, party, file } = await setup();
    // The document as the reader recorded it before: another number, the same way in.
    const { id: model } = await receive({ ...facts, number: 'F-1', supplierAddress: undefined });
    const xml = invoiceXml(facts);
    const evidenceId = await file('F-100.xml', xml);
    const body = parseInvoiceXml(new TextEncoder().encode(xml));
    const before = withoutStatedFacts(body);
    const old = await s.db.write(async (tx) => {
      const [row] = await tx.select().from(documents).where(eq(documents.id, model));
      const [inserted] = await tx
        .insert(documents)
        .values({
          ...row!,
          id: '00000000-0000-4000-8000-000000000100',
          number: body.number,
          body: canonical(before),
          bodyHash: hashOf(before),
          sourceKey: `invoice:${hashOf([supplier, body.number, body.issueDate, body.documentType])}`,
          identityKey: hashOf([supplier, body.number, body.issueDate, body.documentType]),
          evidenceId,
        })
        .returning();
      return inserted!;
    });
    const again = await s.invoke<{ id: string }>(s.owner, 'invoices.import', { evidenceId });
    expect(again.id).toBe(old.id);
    const [after] = await s.db.read((tx) =>
      tx.select().from(documents).where(eq(documents.id, old.id)),
    );
    expect(after).toEqual(old);
    expect((await read(old.id)).body).not.toHaveProperty('dueDate');
    // Its file still states the partner's address.
    expect((await party(old.partyId!)).statedAddress).toMatchObject({
      address: { city: 'Cluj-Napoca' },
      documentId: old.id,
    });
    // The same number with another amount is still a conflict.
    const other = await file(
      'F-100-bis.xml',
      invoiceXml({ ...facts, net: '200.00', tax: '42.00', gross: '242.00' }),
    );
    expect(
      (await s.refused(s.invoke(s.owner, 'invoices.import', { evidenceId: other })))?.code,
    ).toBe('DOCUMENT_CONFLICT');
  }, 60_000);

  test('a partner’s address is a fact of its latest invoice, beside what a person recorded', async () => {
    const { s, receive, read, party } = await setup();
    const first = await receive(facts);
    const { partyId } = await read(first.id);
    expect(await party(partyId)).toMatchObject({
      details: null,
      statedAddress: { address: { city: 'Cluj-Napoca' }, documentId: first.id, date: '2026-08-05' },
    });
    const moved = await receive({
      ...facts,
      number: 'F-101',
      date: '2026-09-05',
      supplierAddress: { street: 'Str. Nouă 2', city: 'Turda', county: 'RO-CJ' },
    });
    expect((await party(partyId)).statedAddress!.documentId).toBe(moved.id);
    // A person's record stands: an invoice received after it writes no version over it.
    await s.invoke(s.owner, 'parties.recordDetails', {
      partyId,
      details: { name: 'Furnizor SRL', vatId: `RO${supplier}`, address: recorded },
    });
    await receive({ ...facts, number: 'F-102', date: '2026-09-06' });
    expect(await party(partyId)).toMatchObject({ details: { address: recorded } });
    expect(
      await s.db.read((tx) =>
        tx.select().from(partyVersions).where(eq(partyVersions.partyId, partyId)),
      ),
    ).toHaveLength(1);
  }, 60_000);

  test('a person’s address and accounts reach only who may read personal data', async () => {
    const { s, receive, read, party } = await setup();
    const bought = await receive({ ...facts, counterparty: person });
    const sold = await receive({
      company: cui,
      direction: 'sale',
      counterparty: person,
      number: 'V-1',
      customerAddress: { street: 'Str. Privată 9', city: 'Zalău' },
    });
    const { partyId } = await read(bought.id);
    expect((await read(bought.id)).body.payeeIbans).toEqual([iban]);
    expect((await party(partyId)).statedAddress).not.toBeNull();
    const grant = await s.invoke<{ token: string }>(s.reviewer, 'agents.issue', {
      name: 'Asistent',
      scopes: ['documents.get', 'parties.get'],
      expiresAt: s.expiresIn(7),
    });
    const agent = await s.engine.agents.authenticate(grant.token, s.company.id);
    const private_ = [
      'Str. Exemplu 1',
      'Cluj-Napoca',
      iban,
      'F-100/2026',
      'Privată',
      'Zalău',
      person,
    ];
    for (const actor of [s.viewer, agent])
      for (const shown of [
        await read(bought.id, actor),
        await read(sold.id, actor),
        await party(partyId, actor),
      ]) {
        expect(shown.redacted).toBe(true);
        expect(private_.filter((text) => JSON.stringify(shown).includes(text))).toEqual([]);
      }
    // What is no person's stays: the line's quantity, the due date.
    expect((await read(bought.id, s.viewer)).body).toMatchObject({
      dueDate: '2026-09-04',
      lines: [{ quantity: '1' }],
    });
  }, 60_000);
});

test('the accounts of a payee other than the supplier are said to be theirs, a person’s to none', async () => {
  const { s, receive, read } = await setup();
  type Body = { payee?: { name?: string; id?: string }; payeeIbans?: string[] };
  const factor = { name: 'Factor Exemplu SA', id: '26000020' };
  const company = await receive({ ...facts, number: 'F-1', payee: factor });
  for (const actor of [s.owner, s.viewer])
    expect((await read(company.id, actor)).body).toMatchObject({
      payee: factor,
      payeeIbans: [iban],
    });
  // Without a company's code, who is paid may be a person.
  for (const [index, payee] of [
    { name: 'Popescu Ana', id: person },
    { name: 'Popescu Ana' },
  ].entries()) {
    const { id } = await receive({ ...facts, number: `F-2${index}`, payee });
    expect((await read(id)).body as Body).toMatchObject({ payee });
    const seen = await read(id, s.viewer);
    expect(seen.redacted).toBe(true);
    for (const text of ['Popescu', person, iban, 'F-100/2026'])
      expect(JSON.stringify(seen.body)).not.toContain(text);
  }
}, 60_000);

describe('D406', () => {
  test('a supplier only paid in the month needs no address typed', async () => {
    const { s, receive, file } = await setup();
    for (const [axis, value] of [
      ['vat.status', 'normal_vat'],
      ['vat.period', 'monthly'],
    ])
      await s.invoke(s.owner, 'profile.record', {
        axis,
        value,
        effectiveFrom: '2026-01-01',
        evidenceId: (await s.evidence(`${axis}.pdf`)).id,
      });
    await s.invoke(s.owner, 'sales.seller.record', {
      details: {
        name: 'Exemplu Servicii SRL',
        vatId: `RO${cui}`,
        address: { lines: ['Str. Lungă 10'], city: 'Galați', subdivision: 'RO-GL', country: 'RO' },
      },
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
        (await s.evidence('balanta-deschidere.pdf')).id,
        [
          { account: '5121', side: 'D', amount: '20000.00' },
          { account: '1012', side: 'C', amount: '20000.00' },
        ],
        { date: '2026-01-01', purpose: 'opening' },
      ),
    );
    const { id } = await receive(facts);
    await s.book('invoices.recognize', { documentId: id, account: '628' });
    // The month's own invoice, from another supplier.
    const other = await receive({
      ...facts,
      number: 'F-200',
      counterparty: '26000039',
      date: '2026-09-10',
      supplierAddress: { street: 'Str. Alta 3', city: 'Iași', county: 'RO-IS' },
    });
    await s.book('invoices.recognize', { documentId: other.id, account: '628' });
    const statement = `:20:SEPT\n:25:${iban}\n:28C:9/1\n:60F:C260901RON20000,00\n:61:2609040904D121,00NTRFF-100//PAY-1\n:86:Plata F-100\n:62F:C260930RON19879,00`;
    await s.invoke(s.owner, 'bank.import', {
      evidenceId: await file('extras.sta', statement),
      financialYearId: s.year.id,
    });
    const [paid] = await s.list<{ id: string }>(s.owner, 'bank.movements', {});
    const owed = (
      await s.list<{ id: string; document: string }>(s.owner, 'openItems.list', {})
    ).find((item) => item.document === 'F-100');
    await s.book('bank.settle', {
      movementId: paid!.id,
      allocations: [{ openItem: owed!.id, amount: '121.00' }],
    });
    const prepare = () =>
      s.invoke<{ id: string; evidenceId: string }>(s.owner, 'declarations.prepare', {
        kind: 'D406',
        period: '2026-09',
        options: { contact: { firstName: 'Ana', lastName: 'Popescu', phone: '0236000000' } },
      });
    const artifact = await prepare();
    const xml = await s.db.read(async (tx) => {
      const [row] = await tx.select().from(evidence).where(eq(evidence.id, artifact.evidenceId));
      return Buffer.from(await s.objects.get(s.company.id, row!.hash)).toString('utf8');
    });
    expect(xml).toContain('Cluj-Napoca');
    // An address a person records after it takes its place.
    const detail = await s.invoke<Detail>(s.owner, 'documents.get', { id });
    await s.invoke(s.owner, 'parties.recordDetails', {
      partyId: detail.partyId,
      details: { name: 'Furnizor SRL', vatId: `RO${supplier}`, address: recorded },
    });
    const again = await prepare();
    expect(again.id).not.toBe(artifact.id);
  }, 60_000);
});

describe('the invoice a credit note corrects', () => {
  type Proposed = ProposalView & {
    input?: { originalDocumentId?: string };
    issues: { code: string; severity: string; message: string; details?: unknown }[];
  };
  type Question = {
    kind: string;
    subject: { kind: string; id: string };
    params: { question: string; options: { value: string; label: string }[] };
  };
  async function credits() {
    const { s, receive } = await setup();
    await s.invoke(s.owner, 'profile.record', {
      axis: 'vat.status',
      value: 'normal_vat',
      effectiveFrom: '2026-01-01',
      evidenceId: (await s.evidence('certificat-tva.pdf')).id,
    });
    const bill = async (number: string, date: string, book = true) => {
      const { id } = await receive({ ...facts, number, date });
      if (book) await s.book('invoices.recognize', { documentId: id, account: '628' });
      return id;
    };
    const note = async (
      originalNumber: string | undefined,
      number = 'NC-1',
      originalDate?: string,
    ) =>
      (
        await receive({
          company: cui,
          counterparty: supplier,
          number,
          date: '2026-09-10',
          credit: true,
          ...(originalNumber ? { originalNumber } : {}),
          ...(originalDate ? { originalDate } : {}),
        })
      ).id;
    const propose = (documentId: string) =>
      s.propose('invoices.credit', { documentId, account: '628' }) as Promise<Proposed>;
    const question = (proposal: Proposed) =>
      (proposal.issues[0]!.details as { question: Question } | undefined)?.question;
    /** A person's answer, and the proposal revised on it as an agent would. */
    const answered = async (proposal: Proposed, documentId: string, value: string) => {
      const asked = await s.invoke<{ id: string }>(s.owner, 'questions.ask', question(proposal)!);
      await s.invoke(s.owner, 'questions.answer', { questionId: asked.id, value: { value } });
      return s.invoke<Proposed>(s.owner, 'proposals.revise', {
        proposalId: proposal.id,
        version: proposal.version,
        input: { documentId, account: '628' },
        basis: { answers: [asked.id] },
      });
    };
    const stored = async (id: string) =>
      (await s.invoke<{ input: { originalDocumentId?: string } }>(s.owner, 'proposals.get', { id }))
        .input;
    return { s, bill, note, propose, question, answered, stored };
  }

  test('is found from its reference when one booked invoice matches, and is recorded', async () => {
    const { s, bill, note, propose, stored } = await credits();
    const original = await bill('F-100', '2026-08-05');
    await bill('F-101', '2026-08-06');
    const documentId = await note('F-100');
    const proposal = await propose(documentId);
    expect(proposal.issues).toEqual([]);
    expect(await stored(proposal.id)).toMatchObject({ originalDocumentId: original });
    // Proposed again, with or without the invoice, it is the same proposal.
    expect((await propose(documentId)).id).toBe(proposal.id);
    const named = await s.propose('invoices.credit', {
      documentId,
      originalDocumentId: original,
      account: '628',
    });
    expect([named.id, named.version, named.effectHash]).toEqual([
      proposal.id,
      proposal.version,
      proposal.effectHash,
    ]);
    await s.post(await s.approve(proposal));
  }, 60_000);

  test('is asked when two booked invoices carry the number, and the answer decides', async () => {
    const { bill, note, propose, question, answered, stored } = await credits();
    const first = await bill('F-100', '2026-08-05');
    const second = await bill('F-100', '2026-08-20');
    await bill('F-101', '2026-08-06');
    const documentId = await note('F-100');
    const proposal = await propose(documentId);
    expect([proposal.status, proposal.issues.map((issue) => issue.code)]).toEqual([
      'blocked',
      ['CREDIT_ORIGINAL'],
    ]);
    expect(question(proposal)).toMatchObject({
      kind: 'choice',
      subject: { kind: 'document', id: documentId },
    });
    expect(question(proposal)!.params.options.map((option) => option.value)).toEqual([
      second,
      first,
      'none',
    ]);
    const revised = await answered(proposal, documentId, first);
    expect(revised.issues).toEqual([]);
    expect(await stored(proposal.id)).toMatchObject({ originalDocumentId: first });
  }, 60_000);

  test('is the one of the date the note states, when two carry its number', async () => {
    const { bill, note, propose, stored } = await credits();
    await bill('F-100', '2026-07-05');
    const original = await bill('F-100', '2026-08-05');
    const proposal = await propose(await note('F-100', 'NC-1', '2026-08-05'));
    expect(proposal.issues).toEqual([]);
    expect(await stored(proposal.id)).toMatchObject({ originalDocumentId: original });
  }, 60_000);

  test('named by the caller, it is the one of the date the note states, unless a person says so', async () => {
    const { s, bill, note, propose, question, answered } = await credits();
    const earlier = await bill('F-100', '2026-07-05');
    await bill('F-100', '2026-08-05');
    const documentId = await note('F-100', 'NC-1', '2026-08-05');
    const wrong = await s.propose('invoices.credit', {
      documentId,
      originalDocumentId: earlier,
      account: '628',
    });
    expect(wrong.issues.map((issue) => [issue.code, issue.severity, issue.message])).toEqual([
      [
        'REFERENCE',
        'block',
        'Documentul menționează factura F-100 din 05.08.2026, iar cea indicată este din 05.07.2026.',
      ],
    ]);

    // Another note states a date no invoice of that number has: a person says which it is.
    const other = await note('F-100', 'NC-2', '2026-08-06');
    const asked = await propose(other);
    expect(question(asked)!.params).toMatchObject({
      question:
        'Nota de credit NC-2 din 10.09.2026 menționează factura F-100 din 06.08.2026, iar în contabilitate facturile cu acest număr au altă dată. Ce factură corectează?',
      options: [
        { label: 'Factura F-100 din 05.08.2026' },
        { label: 'Factura F-100 din 05.07.2026' },
        { value: 'none' },
      ],
    });
    const revised = await answered(asked, other, earlier);
    expect(revised.issues.map((issue) => [issue.code, issue.message])).toEqual([
      [
        'REFERENCE_ANSWERED',
        'Documentul menționează factura F-100 din 06.08.2026, iar cea corectată este din 05.07.2026: legătura se bazează pe răspunsul dat la întrebare.',
      ],
    ]);
  }, 60_000);

  test('of the number the note states but another date is told apart from one not booked', async () => {
    const { bill, note, propose } = await credits();
    await bill('F-100', '2026-08-05');
    const proposal = await propose(await note('F-100', 'NC-1', '2026-08-06'));
    expect(proposal.issues[0]!.message).toBe(
      'Nota de credit NC-1 din 10.09.2026 menționează factura F-100 din 06.08.2026, iar în contabilitate factura cu acest număr are altă dată. Ce factură corectează?',
    );
  }, 60_000);

  test('is asked when the books hold none of that number; the approver sees it was a person’s word', async () => {
    const { bill, note, propose, question, answered } = await credits();
    const invoice = await bill('F-101', '2026-08-06');
    const documentId = await note('F-999');
    const proposal = await propose(documentId);
    expect(question(proposal)!.params.options.map((option) => option.value)).toEqual([
      invoice,
      'none',
    ]);
    const revised = await answered(proposal, documentId, invoice);
    expect(revised.issues.map((issue) => [issue.code, issue.severity])).toEqual([
      ['REFERENCE_ANSWERED', 'ack'],
    ]);
    expect(revised.effect!.lines.length).toBeGreaterThan(0);
  }, 60_000);

  test('«none of these» leaves it blocked, and a wrong invoice named without an answer is refused', async () => {
    const { s, bill, note, propose, answered } = await credits();
    const invoice = await bill('F-101', '2026-08-06');
    const documentId = await note('F-999');
    const proposal = await propose(documentId);
    const none = await answered(proposal, documentId, 'none');
    expect([none.status, none.issues.map((issue) => issue.code)]).toEqual([
      'blocked',
      ['CREDIT_ORIGINAL'],
    ]);
    const wrong = await s.revise(
      'invoices.credit',
      { ...none },
      {
        documentId,
        originalDocumentId: invoice,
        account: '628',
      },
    );
    expect(wrong.issues.map((issue) => issue.code)).toEqual(['REFERENCE']);
  }, 60_000);

  test('received but not booked is to be booked first: no question', async () => {
    const { bill, note, propose, question } = await credits();
    await bill('F-100', '2026-08-05', false);
    const proposal = await propose(await note('F-100'));
    expect(proposal.issues.map((issue) => issue.code)).toEqual(['CREDIT_ORIGINAL']);
    expect(question(proposal)).toBeUndefined();
    expect(proposal.issues[0]!.message).toContain('înregistrați întâi factura');
  }, 60_000);
});
