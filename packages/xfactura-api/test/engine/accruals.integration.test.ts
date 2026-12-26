import { afterAll, describe, expect, test } from 'bun:test';
import type { ProposalView } from '../../source/engine/kernel/views';
import { invoiceXml, type XmlInput } from './fixtures/invoice';
import { scenario, type Scenario } from './scenario';

const open: Scenario[] = [];
afterAll(async () => {
  await Promise.all(open.map((s) => s.dispose()));
});

async function company() {
  const s = await scenario();
  open.push(s);
  await s.invoke(s.owner, 'profile.record', {
    axis: 'vat.status',
    value: 'normal_vat',
    effectiveFrom: '2026-01-01',
    evidenceId: (await s.evidence('certificat.pdf')).id,
  });
  // The fixture's counterparty, so that its invoices come from this partner.
  const partner = await s.party('Partener SRL', '87654321');
  const imported = async (input: XmlInput) => {
    const { id } = await s.invoke<{ id: string }>(s.owner, 'evidence.record', {
      filename: `${input.number}.xml`,
      mediaType: 'application/xml',
      base64: Buffer.from(invoiceXml(input)).toString('base64'),
    });
    return s.invoke<{ id: string; partyId: string }>(s.owner, 'invoices.import', {
      evidenceId: id,
    });
  };
  const invoice = async (input: XmlInput, account: string, extra: object = {}) => {
    const document = await imported(input);
    await s.book('invoices.recognize', { documentId: document.id, account, ...extra });
    return document;
  };
  const accrue = async (account: string, amount: string) =>
    s.propose('accruals.record', {
      date: '2026-10-31',
      account,
      amount,
      partyId: partner.id,
      evidenceId: (await s.evidence(`pv-${account}.pdf`)).id,
    });
  const accrualOf = async (kind: string) =>
    (await s.list<{ id: string }>(s.owner, 'openItems.list', { kind }))[0]!.id;
  return { s, partner, imported, invoice, accrue, accrualOf };
}

const lines = (proposal: ProposalView) =>
  proposal.effect?.lines.map((line) => `${line.side} ${line.account} ${line.amount}`);
const closing = async (s: Scenario, account: string) =>
  (await s.trialBalance()).rows.find((row) => row.account === account)?.closing;

describe('accruals (408, 418)', () => {
  test('a service received in October, invoiced in November: the accrual is reversed on the invoice', async () => {
    const { s, invoice, accrue, accrualOf } = await company();
    const accrued = await accrue('628', '500.00');
    expect(lines(accrued)).toEqual(['D 628 500.00', 'C 408 500.00']);
    await s.post(await s.approve(accrued));
    // The invoice comes for 520 lei: the 20 lei over the estimate fall in November.
    const arrived = await invoice(
      { number: 'F-NOV', date: '2026-11-05', net: '520.00', tax: '109.20', gross: '629.20' },
      '628',
    );
    const settled = await s.propose('accruals.settle', {
      accrualId: await accrualOf('accrual.payable'),
      documentId: arrived.id,
      date: '2026-11-05',
    });
    expect(lines(settled)).toEqual(['D 408 500.00', 'C 628 500.00']);
    await s.post(await s.approve(settled));
    expect(await closing(s, '408')).toEqual({ debit: '0.00', credit: '0.00' });
    expect(await closing(s, '628')).toEqual({ debit: '520.00', credit: '0.00' });
    const october = (await s.trialBalance('2026-10-01', '2026-10-31')).rows.find(
      (row) => row.account === '628',
    );
    expect(october?.closing).toEqual({ debit: '500.00', credit: '0.00' });
  });

  test('work rendered in October and invoiced in November, on 418', async () => {
    const { s, imported, accrue, accrualOf } = await company();
    const accrued = await accrue('704', '1000.00');
    expect(lines(accrued)).toEqual(['D 418 1000.00', 'C 704 1000.00']);
    await s.post(await s.approve(accrued));
    const issued = await imported({
      number: 'V-NOV',
      direction: 'sale',
      date: '2026-11-03',
      net: '1000.00',
      tax: '210.00',
      gross: '1210.00',
    });
    const recognized = await s.propose('invoices.recognize', {
      documentId: issued.id,
      account: '704',
      serviceDate: '2026-10-31',
    });
    // Its VAT goes to October, which a person confirms.
    await s.post(await s.approve(recognized, s.reviewer, ['SUPPLY_PERIOD']));
    const settled = await s.propose('accruals.settle', {
      accrualId: await accrualOf('accrual.receivable'),
      documentId: issued.id,
      date: '2026-11-03',
    });
    expect(lines(settled)).toEqual(['D 704 1000.00', 'C 418 1000.00']);
    await s.post(await s.approve(settled));
    expect(await closing(s, '418')).toEqual({ debit: '0.00', credit: '0.00' });
    expect(await closing(s, '704')).toEqual({ debit: '0.00', credit: '1000.00' });
  });

  // The invoice gives no supply date (BT-72), but 418 shows the work was finished in October: its
  // VAT is October's, not the month it was invoiced in.
  test('an invoice for a customer with work on 418 asks when it was supplied', async () => {
    const { s, imported, accrue } = await company();
    const sale = (number: string) =>
      imported({
        number,
        direction: 'sale',
        date: '2026-11-03',
        net: '1000.00',
        tax: '210.00',
        gross: '1210.00',
      });
    // Before anything is accrued the issue date stands for the supply's, without a question.
    const plain = await s.propose('invoices.recognize', {
      documentId: (await sale('V-0')).id,
      account: '704',
    });
    expect(plain.issues).toEqual([]);
    await s.post(await s.approve(await accrue('704', '1000.00')));
    const { id: documentId } = await sale('V-1');
    const asking = await s.propose('invoices.recognize', { documentId, account: '704' });
    expect(asking.issues.map((issue) => [issue.severity, issue.code])).toEqual([
      ['block', 'SUPPLY_DATE'],
    ]);
    // Answered as the date question it is, the answer gives the tax point.
    const { question } = asking.issues[0]!.details as { question: Record<string, unknown> };
    expect(question.kind).toBe('supply.date');
    const asked = await s.invoke<{ id: string }>(s.owner, 'questions.ask', question);
    await s.invoke(s.owner, 'questions.answer', {
      questionId: asked.id,
      value: { suppliedOn: '2026-10-31' },
    });
    const answered = await s.invoke<ProposalView>(s.owner, 'proposals.revise', {
      proposalId: asking.id,
      version: asking.version,
      input: { documentId, account: '704' },
      basis: { answers: [asked.id] },
    });
    expect(answered.issues.map((issue) => issue.code)).toEqual(['SUPPLY_PERIOD']);
    expect(answered.effect?.taxEntries[0]?.taxPeriod).toBe('2026-10');
    // A person who knows it may state it in the input instead.
    const stated = await s.revise('invoices.recognize', answered, {
      documentId,
      account: '704',
      serviceDate: '2026-10-31',
    });
    expect(stated.issues.map((issue) => issue.code)).toEqual(['SUPPLY_PERIOD']);
    expect(stated.effect?.taxEntries[0]).toMatchObject({
      taxPoint: '2026-10-31',
      taxPeriod: '2026-10',
    });
    expect(stated.effect?.date).toBe('2026-11-03');
  });

  // Supplied over 20 published rates before the invoice, further back than one read reaches.
  test('an invoice in euro reads the VAT’s rate at the supply date answered', async () => {
    const { s, accrue } = await company();
    const file = async (filename: string, xml: string) =>
      (
        await s.invoke<{ id: string }>(s.owner, 'evidence.record', {
          filename,
          mediaType: 'application/xml',
          base64: Buffer.from(xml).toString('base64'),
        })
      ).id;
    await s.invoke(s.owner, 'fx.importBnr', {
      evidenceId: await file(
        'bnr.xml',
        `<?xml version="1.0" encoding="utf-8"?>
<DataSet xmlns="http://www.bnr.ro/xsd"><Header><Publisher>National Bank of Romania</Publisher><PublishingDate>2026-11-02</PublishingDate><MessageType>DR</MessageType></Header>
<Body><Subject>Reference rates</Subject><OrigCurrency>RON</OrigCurrency>
<Cube date="2026-09-29"><Rate currency="EUR">5.0000</Rate></Cube>
<Cube date="2026-09-30"><Rate currency="EUR">5.0000</Rate></Cube>
${Array.from({ length: 30 }, (_, day) => `<Cube date="2026-10-${String(day + 1).padStart(2, '0')}"><Rate currency="EUR">5.1000</Rate></Cube>`).join('\n')}
<Cube date="2026-11-02"><Rate currency="EUR">5.1000</Rate></Cube>
</Body></DataSet>`,
      ),
    });
    await s.post(await s.approve(await accrue('704', '5000.00')));
    const { id: documentId } = await s.invoke<{ id: string }>(s.owner, 'invoices.import', {
      evidenceId: await file(
        'V-EUR.xml',
        invoiceXml({
          number: 'V-EUR',
          direction: 'sale',
          date: '2026-11-03',
          net: '1000.00',
          tax: '210.00',
          gross: '1210.00',
          currency: 'EUR',
        })
          .replace(
            '<cbc:DocumentCurrencyCode>EUR</cbc:DocumentCurrencyCode>',
            '<cbc:DocumentCurrencyCode>EUR</cbc:DocumentCurrencyCode><cbc:TaxCurrencyCode>RON</cbc:TaxCurrencyCode>',
          )
          .replace(
            '<cac:LegalMonetaryTotal>',
            '<cac:TaxTotal><cbc:TaxAmount currencyID="RON">1050.00</cbc:TaxAmount></cac:TaxTotal><cac:LegalMonetaryTotal>',
          ),
      ),
    });
    const input = { documentId, account: '704' };
    const asking = await s.propose('invoices.recognize', input);
    const { question } = asking.issues.find((issue) => issue.code === 'SUPPLY_DATE')!.details as {
      question: Record<string, unknown>;
    };
    const asked = await s.invoke<{ id: string }>(s.owner, 'questions.ask', question);
    await s.invoke(s.owner, 'questions.answer', {
      questionId: asked.id,
      value: { suppliedOn: '2026-09-30' },
    });
    const answered = await s.invoke<ProposalView>(s.owner, 'proposals.revise', {
      proposalId: asking.id,
      version: asking.version,
      input,
      basis: { answers: [asked.id] },
    });
    expect(answered.issues.map((issue) => issue.code)).toEqual(['SUPPLY_PERIOD']);
    expect(answered.effect?.taxEntries[0]).toMatchObject({
      taxPoint: '2026-09-30',
      amount: '1050.00',
    });
  });

  test('an accrual is reversed only by a booked invoice, not before its own day', async () => {
    const { s, imported, invoice, accrue, accrualOf } = await company();
    await s.post(await s.approve(await accrue('628', '500.00')));
    const accrualId = await accrualOf('accrual.payable');
    const settle = async (documentId: string, date: string) => {
      const proposal = await s.propose('accruals.settle', { accrualId, documentId, date });
      await s.invoke(s.owner, 'proposals.withdraw', {
        proposalId: proposal.id,
        reason: 'Încercare de test',
      });
      return proposal.issues.map((issue) => issue.code);
    };
    const input = { date: '2026-11-05', net: '500.00', tax: '105.00', gross: '605.00' };
    expect(await settle((await imported({ ...input, number: 'F-1' })).id, '2026-11-05')).toEqual([
      'DOCUMENT_UNBOOKED',
    ]);
    const booked = await invoice({ ...input, number: 'F-2' }, '628');
    expect(await settle(booked.id, '2026-10-15')).toEqual(['DATE']);
    // A credit note of the same supplier is no invoice.
    const note = await imported({ ...input, number: 'NC-1', credit: true, originalNumber: 'F-2' });
    expect(await settle(note.id, '2026-11-05')).toEqual(['DOCUMENT_KIND']);
    expect(await settle(booked.id, '2026-11-05')).toEqual([]);
  });

  test('an accrual is reversed by an invoice of the same partner', async () => {
    const { s, invoice, accrue, accrualOf } = await company();
    await s.post(await s.approve(await accrue('628', '500.00')));
    const other = await invoice(
      {
        number: 'F-ALT',
        date: '2026-11-05',
        net: '500.00',
        tax: '105.00',
        gross: '605.00',
        counterparty: '26000039',
      },
      '628',
    );
    const proposal = await s.propose('accruals.settle', {
      accrualId: await accrualOf('accrual.payable'),
      documentId: other.id,
      date: '2026-11-05',
    });
    expect(proposal.issues.map((issue) => issue.code)).toEqual(['PARTY']);
  });
});
