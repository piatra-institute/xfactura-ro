import { afterAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import {
  entries,
  jobs,
  proposalVersions,
  taxEntries,
  templatePredictions,
} from '../../source/engine/db/schema';
import type { ActionView } from '../../source/engine/kernel/actions';
import { loadState } from '../../source/engine/kernel/state';
import type { BookedPosition, ProposalRead, ProposalView } from '../../source/engine/kernel/views';
import { camt, camtEntry, iban } from './fixtures/bank';
import { invoiceXml, type XmlInput } from './fixtures/invoice';
import { journal, scenario, type Scenario } from './scenario';

const open: Scenario[] = [];
afterAll(async () => {
  await Promise.all(open.map((s) => s.dispose()));
});

type Document = { id: string; partyId: string };
const fresh = async () => {
  const s = await scenario();
  open.push(s);
  const { id: evidenceId } = await s.evidence('certificat.pdf');
  await s.invoke(s.owner, 'profile.record', {
    axis: 'vat.status',
    value: 'normal_vat',
    effectiveFrom: '2025-01-01',
    evidenceId,
  });
  return s;
};
async function imported(s: Scenario, input: XmlInput, ronVat?: string) {
  let xml = invoiceXml(input);
  if (ronVat !== undefined)
    xml = xml
      .replace(
        '</cbc:DocumentCurrencyCode>',
        '</cbc:DocumentCurrencyCode><cbc:TaxCurrencyCode>RON</cbc:TaxCurrencyCode>',
      )
      .replace(
        '<cac:LegalMonetaryTotal>',
        `<cac:TaxTotal><cbc:TaxAmount currencyID="RON">${ronVat}</cbc:TaxAmount></cac:TaxTotal><cac:LegalMonetaryTotal>`,
      );
  const { id: evidenceId } = await s.invoke<{ id: string }>(s.owner, 'evidence.record', {
    filename: `${input.number}.xml`,
    mediaType: 'application/xml',
    base64: Buffer.from(xml).toString('base64'),
  });
  return s.invoke<Document>(s.owner, 'invoices.import', { evidenceId });
}
const invoices = (s: Scenario, date = '2025-12-15') =>
  Promise.all([
    imported(s, { date, direction: 'sale', number: 'AR-1', counterparty: '87654321' }),
    imported(s, {
      date,
      direction: 'sale',
      number: 'AR-2',
      counterparty: '98765432',
      net: '200.00',
      tax: '42.00',
      gross: '242.00',
    }),
    imported(s, {
      date,
      number: 'AP-1',
      counterparty: '14399840',
      net: '50.00',
      tax: '10.50',
      gross: '60.50',
    }),
  ] as const);
async function openingInput(s: Scenario, docs: readonly [Document, Document, Document]) {
  const { id: evidenceId } = await s.evidence('balanta-deschidere.pdf');
  return journal(
    evidenceId,
    [
      { account: '5121', side: 'D', amount: '1000.00' },
      { account: '4111', side: 'D', amount: '121.00', newItem: 'customer-1' },
      { account: '4111', side: 'D', amount: '242.00', newItem: 'customer-2' },
      { account: '401', side: 'C', amount: '60.50', newItem: 'supplier' },
      { account: '1012', side: 'C', amount: '1302.50' },
    ],
    {
      date: '2026-01-01',
      purpose: 'opening',
      reference: 'OPENING-2026',
      newItems: docs.map((doc, index) => ({
        ref: ['customer-1', 'customer-2', 'supplier'][index]!,
        partyId: doc.partyId,
        documentId: doc.id,
      })),
    },
  );
}
const unbooked = async (s: Scenario) =>
  (await s.work(s.owner, { kinds: ['document.unproposed'], limit: 100 }))
    .map((item) => item.subject.id)
    .sort();
const itemsFor = async (s: Scenario, documentId: string) =>
  s.db.read(async (tx) => [
    ...(
      await loadState(tx, s.company.id, {
        openItems: [{ documentId, history: true }],
      })
    ).loaded.openItems.values(),
  ]);
const codes = (proposal: ProposalView) => proposal.issues.map((issue) => issue.code);

describe('opening items and their documents', () => {
  test('templates leave opening documents out of their prediction backlog', async () => {
    const s = await fresh();
    const docs = await invoices(s);
    await s.book('ledger.general', await openingInput(s, docs));
    const pending = await imported(s, {
      date: '2026-02-01',
      number: 'AP-CONTROL',
      counterparty: '14399840',
    });
    const request = await s.invoke<ActionView>(s.owner, 'templates.request', {
      name: 'Furnizor sintetic',
      scope: {
        treatment: 'invoices.recognize',
        partyId: docs[2].partyId,
        documentKind: 'invoice.received',
      },
      mapping: { account: '628' },
    });
    await s.invoke(s.reviewer, 'actions.approve', {
      id: request.id,
      previewHash: request.previewHash,
    });
    const executed = await s.invoke<ActionView>(s.reviewer, 'actions.execute', { id: request.id });
    const { templateId } = executed.result as { templateId: string };
    await s.engine.templates.predict(s.db, s.company.id);
    const predictions = await s.db.read((tx) =>
      tx
        .select()
        .from(templatePredictions)
        .where(
          and(
            eq(templatePredictions.companyId, s.company.id),
            eq(templatePredictions.templateId, templateId),
          ),
        ),
    );
    expect(predictions.map((prediction) => prediction.sourceKey)).toEqual([
      `document:${pending.id}`,
    ]);
    expect(predictions[0]?.status).toBe('predicted');
  });

  test('an existing opening keeps its version 1 effect hash', async () => {
    let sequence = 0;
    const s = await scenario({
      clock: () => Date.UTC(2026, 0, 1),
      ids: () => `00000000-0000-4000-8000-${String(++sequence).padStart(12, '0')}`,
    });
    open.push(s);
    const { id: evidenceId } = await s.evidence('balanta.pdf', 'Synthetic opening RB-31');
    const supplier = await s.party('Furnizor sintetic SRL', '87654321');
    const input = journal(
      evidenceId,
      [
        { account: '5121', side: 'D', amount: '10000.00' },
        { account: '401', side: 'C', amount: '1500.00', newItem: 'supplier' },
        { account: '1012', side: 'C', amount: '8500.00' },
      ],
      {
        date: '2026-01-01',
        purpose: 'opening',
        reference: 'OPENING-2026',
        newItems: [{ ref: 'supplier', partyId: supplier.id, dueDate: '2026-01-31' }],
      },
    );
    const proposal = await s.propose('ledger.general', input);
    expect(proposal.issues).toEqual([]);
    expect(proposal.effectHash).toBe(
      '3c5a57e86783d7138f1f915f93a58bcd81e354970ba66bb7211e194a09bdf9b5',
    );
    // Exact bytes from the same deterministic fixture at HEAD.
    const storedEffect =
      '{"date":"2026-01-01","description":"Notă contabilă","explanation":{"details":{"evidenceId":"00000000-0000-4000-8000-000000000009","purpose":"opening","reference":"OPENING-2026"},"summary":"Notă contabilă"},"journalClass":"general","journalCode":"DESCHIDERE","lines":[{"account":"5121","bani":"1000000","side":"D"},{"account":"401","bani":"150000","openItem":"5950dcec-7238-8b6d-8416-5a4011104de9","partyId":"00000000-0000-4000-8000-000000000010","side":"C"},{"account":"1012","bani":"850000","side":"C"}],"openItems":[{"controlAccount":"401","currency":"RON","dueDate":"2026-01-31","kind":"payable","mayReverse":false,"normalSide":"C","partyId":"00000000-0000-4000-8000-000000000010","ref":"5950dcec-7238-8b6d-8416-5a4011104de9"}],"schedules":[],"schema":"effect@1","taxEntries":[]}';
    const readVersion = () =>
      s.db.read(async (tx) => {
        const [version] = await tx
          .select({ effect: proposalVersions.effect, effectHash: proposalVersions.effectHash })
          .from(proposalVersions)
          .where(
            and(
              eq(proposalVersions.companyId, s.company.id),
              eq(proposalVersions.proposalId, proposal.id),
            ),
          );
        return version;
      });
    const pinned = { effect: storedEffect, effectHash: proposal.effectHash };
    expect(await readVersion()).toEqual(pinned);
    const read = await s.invoke<ProposalRead>(s.owner, 'proposals.get', { id: proposal.id });
    const listed = await s.list<ProposalRead>(s.owner, 'proposals.list');
    const preview = await s.invoke<{ effect: ProposalRead['effect'] }>(
      s.owner,
      'proposals.preview',
      { treatment: 'ledger.general', input },
    );
    const { positions, ...effect } = read.effect!;
    const id = proposal.effect!.openItems[0]!.id;
    expect(JSON.stringify(effect)).toBe(JSON.stringify(proposal.effect));
    expect(read.effectHash).toBe(proposal.effectHash);
    expect(listed[0]!.effect).toEqual(read.effect);
    expect(preview.effect).toEqual(read.effect);
    expect(positions[id]).toMatchObject({
      created: true,
      ref: 'supplier',
      document: null,
      origin: null,
    });
    expect(await readVersion()).toEqual(pinned);

    const posted = await s.post(await s.approve(proposal));
    const booked = await s.invoke<BookedPosition>(s.owner, 'openItems.get', { id });
    expect(booked).toMatchObject({
      id,
      balance: '-1500.00',
      balanceCurrency: '-1500.00',
      document: null,
      origin: {
        entryId: posted.entry!.id,
        journal: 'DESCHIDERE',
        number: posted.entry!.number,
        date: '2026-01-01',
        reference: 'OPENING-2026',
      },
    });
    const postedRead = await s.invoke<ProposalRead>(s.owner, 'proposals.get', { id: proposal.id });
    expect(postedRead.effect?.positions).toEqual({
      [id]: { ...booked, created: true, ref: 'supplier' },
    });
  });

  test('carries two receivables and a payable, settles one and credits another', async () => {
    const s = await fresh();
    const docs = await invoices(s);
    expect(await unbooked(s)).toEqual(docs.map((doc) => doc.id).sort());
    const proposal = await s.propose('ledger.general', await openingInput(s, docs));
    const read = await s.invoke<ProposalRead>(s.owner, 'proposals.get', { id: proposal.id });
    // The shown lines tie each ref, party and document to its own derived position id.
    for (const [index, doc] of docs.entries()) {
      const id = proposal.effect!.lines[index + 1]!.openItem!;
      expect(read.effect?.positions[id]).toMatchObject({
        id,
        created: true,
        ref: ['customer-1', 'customer-2', 'supplier'][index],
        party: { id: doc.partyId },
        document: {
          id: doc.id,
          kind: index === 2 ? 'invoice.received' : 'invoice.issued',
          number: ['AR-1', 'AR-2', 'AP-1'][index],
          date: '2025-12-15',
        },
        origin: null,
      });
    }
    const opening = await s.post(await s.approve(proposal));
    expect(opening.effect?.openItems.map((item) => item.documentId).sort()).toEqual(
      docs.map((doc) => doc.id).sort(),
    );
    expect(opening.effect?.taxEntries).toEqual([]);
    const balance = await s.trialBalance();
    expect(balance.totals.opening).toEqual({ debit: '1363.00', credit: '1363.00' });
    expect(balance.rows.find((row) => row.account === '4111')?.opening).toEqual({
      debit: '363.00',
      credit: '0.00',
    });
    expect(balance.rows.find((row) => row.account === '401')?.opening).toEqual({
      debit: '0.00',
      credit: '60.50',
    });
    expect(await unbooked(s)).toEqual([]);
    for (const [index, doc] of docs.entries()) {
      const items = await itemsFor(s, doc.id);
      expect(items).toHaveLength(1);
      expect(items[0]?.documentId).toBe(doc.id);
      expect(items[0]?.originEntryId).toBe(opening.entry!.id);
      expect(
        await s.invoke<BookedPosition>(s.owner, 'openItems.get', { id: items[0]!.id }),
      ).toMatchObject({
        document: {
          id: doc.id,
          kind: index === 2 ? 'invoice.received' : 'invoice.issued',
          number: ['AR-1', 'AR-2', 'AP-1'][index],
          date: '2025-12-15',
        },
        origin: { entryId: opening.entry!.id, date: '2026-01-01', reference: 'OPENING-2026' },
      });
    }

    await s.invoke(s.owner, 'treasury.createAccount', {
      kind: 'bank',
      name: 'Cont sintetic',
      iban,
      currency: 'RON',
      ledgerAccount: '5121',
      openedOn: '2026-01-01',
    });
    const { id: bankEvidence } = await s.invoke<{ id: string }>(s.owner, 'evidence.record', {
      filename: 'extras.xml',
      mediaType: 'application/xml',
      base64: Buffer.from(
        camt({
          from: '2026-02-01',
          to: '2026-02-28',
          opening: '1000.00',
          closing: '1121.00',
          entries: camtEntry({
            amount: '121.00',
            date: '2026-02-10',
            direction: 'CRDT',
            bankRef: 'PAY-AR-1',
            text: 'Factura AR-1',
          }),
        }),
      ).toString('base64'),
    });
    await s.invoke(s.owner, 'bank.import', {
      evidenceId: bankEvidence,
      financialYearId: s.year.id,
    });
    const [movement] = await s.list<{ id: string }>(s.owner, 'bank.movements');
    const [item] = await itemsFor(s, docs[0].id);
    await s.book('bank.settle', {
      movementId: movement!.id,
      allocations: [{ openItem: item!.id, amount: '121.00' }],
    });
    expect((await itemsFor(s, docs[0].id))[0]?.balanceBani).toBe(0n);

    const credit = await imported(s, {
      date: '2026-02-12',
      direction: 'sale',
      number: 'CN-AR-2',
      counterparty: '98765432',
      credit: true,
      originalNumber: 'AR-2',
      net: '50.00',
      tax: '10.50',
      gross: '60.50',
    });
    const credited = await s.book('invoices.credit', {
      documentId: credit.id,
      originalDocumentId: docs[1].id,
      account: '704',
    });
    expect(credited.status).toBe('posted');
    expect((await itemsFor(s, docs[1].id))[0]?.balanceBani).toBe(18150n);
    expect(
      credited.effect?.lines.some(
        (line) =>
          line.openItem ===
          opening.effect!.openItems.find((open) => open.documentId === docs[1].id)?.id,
      ),
    ).toBe(true);
    expect(await unbooked(s)).toEqual([]);
    const refused = await s.refused(
      s.propose('invoices.recognize', { documentId: docs[0].id, account: '704' }),
    );
    expect(refused).toMatchObject({
      code: 'DOCUMENT_IN_OPENING',
      message: `Documentul nr. AR-1 din 2025-12-15 a fost preluat prin nota de deschidere nr. ${opening.entry!.number} din 2026-01-01. Nu îl contabilizați din nou.`,
      details: { documentId: docs[0].id, entryId: opening.entry!.id },
    });
    for (const [treatment, input] of [
      [
        'invoices.crossBorder',
        { documentId: docs[0].id, account: '704', supply: 'services_general_rule' },
      ],
      [
        'invoices.credit',
        { documentId: docs[0].id, originalDocumentId: docs[1].id, account: '704' },
      ],
    ] as const)
      expect((await s.refused(s.propose(treatment, input)))?.code).toBe('DOCUMENT_IN_OPENING');
  });

  test('a recognized sale has a new standing origin after reversal and recognition again', async () => {
    const s = await fresh();
    const document = await imported(s, {
      date: '2026-01-01',
      direction: 'sale',
      number: 'AR-RECOGNIZE',
      counterparty: '87654321',
    });
    const input = { documentId: document.id, account: '704' };
    const first = await s.propose('invoices.recognize', input);
    const firstId = first.effect!.openItems[0]!.id;
    const read = await s.invoke<ProposalRead>(s.owner, 'proposals.get', { id: first.id });
    expect(read.effect?.positions[firstId]).toMatchObject({
      created: true,
      ref: null,
      origin: null,
    });
    const posted = await s.post(await s.approve(first));
    await s.book('ledger.reverse', {
      entryId: posted.entry!.id,
      date: '2026-02-01',
      method: 'red',
      reason: 'Corectarea facturii recunoscute',
      evidenceId: (await s.evidence()).id,
    });
    const again = await s.book('invoices.recognize', input);
    const newId = again.effect!.openItems[0]!.id;
    expect(newId).not.toBe(firstId);
    const old = await s.invoke<BookedPosition>(s.owner, 'openItems.get', { id: firstId });
    expect(old).toMatchObject({ origin: null, balance: '0.00' });
    const current = await s.invoke<BookedPosition>(s.owner, 'openItems.get', { id: newId });
    expect(current).toMatchObject({
      document: { id: document.id, number: 'AR-RECOGNIZE', date: '2026-01-01' },
      origin: { entryId: again.entry!.id },
    });
  });

  test('position joins use the company when two companies share record ids', async () => {
    const ids: string[] = [];
    const s = await scenario({ ids: () => ids.shift() ?? randomUUID() });
    open.push(s);
    const copy = await s.engine.companies.create(s.owner.actorId, randomUUID(), {
      name: 'Other Synthetic SRL',
      cui: '98765432',
      year: 2026,
    });
    const partyId = randomUUID();
    const documentId = randomUUID();
    const proposalId = randomUUID();
    const records = [
      [s.owner, s.company.cui, '87654321', 'AR-ONE', '100.00', '21.00', '121.00'],
      [
        { ...s.owner, companyId: copy.id },
        copy.cui,
        '14399840',
        'AR-TWO',
        '200.00',
        '42.00',
        '242.00',
      ],
    ] as const;
    for (const [actor, company, counterparty, number, net, tax, gross] of records) {
      const { id: evidenceId } = await s.invoke<{ id: string }>(actor, 'evidence.record', {
        filename: `${number}.xml`,
        mediaType: 'application/xml',
        base64: Buffer.from(
          invoiceXml({
            company,
            counterparty,
            direction: 'sale',
            number,
            date: '2025-12-15',
            net,
            tax,
            gross,
          }),
        ).toString('base64'),
      });
      ids.push(partyId, documentId);
      const document = await s.invoke<Document>(actor, 'invoices.import', { evidenceId });
      expect(document).toMatchObject({ id: documentId, partyId });
      ids.push(proposalId);
      const proposal = await s.propose(
        'ledger.general',
        journal(
          evidenceId,
          [
            { account: '4111', side: 'D', amount: gross, newItem: 'sale' },
            { account: '1012', side: 'C', amount: gross },
          ],
          {
            date: '2026-01-01',
            purpose: 'opening',
            reference: number,
            newItems: [{ ref: 'sale', partyId, documentId }],
          },
        ),
        actor,
      );
      expect(proposal.id).toBe(proposalId);
      await s.post(await s.approve(proposal, actor), actor);
    }
    for (const [actor, , counterparty, number, , , gross] of records) {
      const positions = await s.list<{ position: BookedPosition }>(actor, 'openItems.list');
      expect(positions).toHaveLength(1);
      expect(positions[0]!.position).toMatchObject({
        balance: gross,
        party: { id: partyId, taxId: counterparty },
        document: { id: documentId, number },
        origin: { reference: number },
      });
    }
  });

  test('opening, reversal, recognition, reversal and a new opening reclaim the documents', async () => {
    const s = await fresh();
    const docs = await invoices(s, '2026-01-01');
    const opening = await s.book('ledger.general', await openingInput(s, docs));
    const reversal = await s.propose('ledger.reverse', {
      entryId: opening.entry!.id,
      date: '2026-02-01',
      method: 'red',
      reason: 'Corectarea poziției de deschidere',
      evidenceId: (await s.evidence()).id,
    });
    expect(await unbooked(s)).toEqual([]);
    expect(
      (await s.refused(s.propose('invoices.recognize', { documentId: docs[0].id, account: '704' })))
        ?.code,
    ).toBe('DOCUMENT_IN_OPENING');
    await s.post(await s.approve(reversal));
    expect(await unbooked(s)).toEqual(docs.map((doc) => doc.id).sort());
    for (const doc of docs) expect(await itemsFor(s, doc.id)).toEqual([]);
    const recognition = await s.book('invoices.recognize', {
      documentId: docs[0].id,
      account: '704',
    });
    expect(recognition.status).toBe('posted');
    await s.book('ledger.reverse', {
      entryId: recognition.entry!.id,
      date: '2026-02-02',
      method: 'red',
      reason: 'Corectarea facturii recunoscute',
      evidenceId: (await s.evidence()).id,
    });
    expect(await unbooked(s)).toEqual(docs.map((doc) => doc.id).sort());
    const reopened = await s.book('ledger.general', await openingInput(s, docs));
    expect(reopened.entry!.id).not.toBe(opening.entry!.id);
    expect(await unbooked(s)).toEqual([]);
    for (const doc of docs) {
      const current = await itemsFor(s, doc.id);
      expect(current).toHaveLength(1);
      expect(current[0]?.originEntryId).toBe(reopened.entry!.id);
    }
  });

  test.each([true, false])(
    'a batch refuses the second booking and rolls back both (opening first: %s)',
    async (openingFirst) => {
      const s = await fresh();
      const docs = await invoices(s, '2026-01-01');
      const opening = await s.propose('ledger.general', await openingInput(s, docs));
      const recognition = await s.propose('invoices.recognize', {
        documentId: docs[0].id,
        account: '704',
      });
      const ordered = openingFirst ? [opening, recognition] : [recognition, opening];
      const batch = await s.invoke<ActionView>(s.owner, 'proposals.batch.request', {
        members: ordered.map((proposal) => ({
          proposalId: proposal.id,
          version: proposal.version,
          effectHash: proposal.effectHash,
        })),
      });
      expect(batch.preview).toMatchObject({ findings: [] });
      await s.invoke(s.reviewer, 'actions.approve', {
        id: batch.id,
        previewHash: batch.previewHash,
      });
      expect(
        await s.refused(s.invoke(s.reviewer, 'actions.execute', { id: batch.id })),
      ).toMatchObject({
        code: 'BATCH_CONFLICT',
        details: { proposalId: ordered[1]!.id },
      });
      expect(
        await s.db.read((tx) =>
          tx.select().from(entries).where(eq(entries.companyId, s.company.id)),
        ),
      ).toEqual([]);
      for (const proposal of ordered)
        expect(
          (await s.invoke<ProposalView>(s.owner, 'proposals.get', { id: proposal.id })).status,
        ).toBe('proposed');
    },
  );

  test('a policy sweep leaves an opening-carried recognition stale and posts an unrelated invoice', async () => {
    const s = await fresh();
    const docs = await invoices(s, '2026-01-01');
    const recognition = await s.propose('invoices.recognize', {
      documentId: docs[0].id,
      account: '704',
    });
    const opening = await s.book('ledger.general', await openingInput(s, docs));
    const control = await imported(s, {
      direction: 'sale',
      date: '2026-02-01',
      number: 'AR-SWEEP-CONTROL',
    });
    const unrelated = await s.propose('invoices.recognize', {
      documentId: control.id,
      account: '704',
    });
    expect(unrelated.rulesHash).toBe(recognition.rulesHash);
    const policy = await s.invoke<{ id: string }>(s.reviewer, 'policies.create', {
      name: 'Facturi sintetice',
      treatments: ['invoices.recognize'],
      rulesHashes: [recognition.rulesHash],
      preconditions: [],
      validFrom: '2026-01-01',
      expiresAt: s.expiresIn(30),
    });
    expect(await s.engine.jobs.runOne()).toBe(true);
    const [sweep] = await s.db.read((tx) =>
      tx
        .select()
        .from(jobs)
        .where(and(eq(jobs.companyId, s.company.id), eq(jobs.kind, 'policies.sweep'))),
    );
    expect(sweep?.status).toBe('done');
    expect(sweep?.result).toEqual({ posted: 1, left: { stale: 1 } });
    expect(await s.engine.proposals.sweepOne(s.reviewer, policy.id, recognition.id)).toEqual({
      posted: false,
      reason: 'stale',
    });
    const after = await s.invoke<ProposalView>(s.owner, 'proposals.get', {
      id: recognition.id,
      recheck: true,
    });
    expect(after.status).toBe('stale');
    expect(after.check?.stale).toBe(true);
    const posted = await s.db.read((tx) =>
      tx.select().from(entries).where(eq(entries.companyId, s.company.id)),
    );
    expect(posted.map((entry) => entry.proposalId).sort()).toEqual(
      [opening.id, unrelated.id].sort(),
    );
    expect(
      (await s.invoke<ProposalView>(s.owner, 'proposals.get', { id: unrelated.id })).status,
    ).toBe('posted');
  });

  test('a foreign-currency credit uses an opening item at its carrying rate and the original VAT rate', async () => {
    const s = await fresh();
    const { id: evidenceId } = await s.invoke<{ id: string }>(s.owner, 'evidence.record', {
      filename: 'bnr.xml',
      mediaType: 'application/xml',
      base64: Buffer.from(
        `<?xml version="1.0"?>
<DataSet xmlns="http://www.bnr.ro/xsd"><Header><Publisher>National Bank of Romania</Publisher><PublishingDate>2026-02-12</PublishingDate><MessageType>DR</MessageType></Header>
<Body><Subject>Reference rates</Subject><OrigCurrency>RON</OrigCurrency>
<Cube date="2025-12-12"><Rate currency="EUR">5.0000</Rate></Cube>
<Cube date="2025-12-15"><Rate currency="EUR">5.0000</Rate></Cube>
<Cube date="2025-12-31"><Rate currency="EUR">5.1000</Rate></Cube>
<Cube date="2026-02-11"><Rate currency="EUR">5.2000</Rate></Cube>
<Cube date="2026-02-12"><Rate currency="EUR">5.2500</Rate></Cube>
</Body></DataSet>`,
      ).toString('base64'),
    });
    await s.invoke(s.owner, 'fx.importBnr', { evidenceId });
    const original = await imported(
      s,
      {
        direction: 'sale',
        currency: 'EUR',
        date: '2025-12-15',
        number: 'EUR-OPENING',
        net: '1000.00',
        tax: '210.00',
        gross: '1210.00',
      },
      '1050.00',
    );
    const opening = await s.book(
      'ledger.general',
      journal(
        (await s.evidence()).id,
        [
          {
            account: '4111',
            side: 'D',
            amount: '6171.00',
            newItem: 'customer',
            currency: {
              code: 'EUR',
              amount: '1210.00',
              rate: '5.1000',
              rateId: 'BNR/EUR/2025-12-31',
            },
          },
          { account: '1012', side: 'C', amount: '6171.00' },
        ],
        {
          date: '2026-01-01',
          purpose: 'opening',
          newItems: [{ ref: 'customer', partyId: original.partyId, documentId: original.id }],
        },
      ),
    );
    expect(opening.effect?.taxEntries).toEqual([]);
    const credit = await imported(
      s,
      {
        direction: 'sale',
        currency: 'EUR',
        date: '2026-02-12',
        number: 'EUR-CREDIT',
        credit: true,
        originalNumber: 'EUR-OPENING',
        net: '200.00',
        tax: '42.00',
        gross: '242.00',
      },
      '210.00',
    );
    const credited = await s.book('invoices.credit', {
      documentId: credit.id,
      originalDocumentId: original.id,
      account: '704',
    });
    expect(credited.issues).toEqual([]);
    expect(
      credited.effect?.lines.map((line) => `${line.side} ${line.account} ${line.amount}`),
    ).toEqual(['D 4111 -1234.20', 'C 704 -1040.00', 'C 4427 -210.00', 'C 7651 15.80']);
    expect(credited.effect?.lines[0]).toMatchObject({
      openItem: opening.effect!.openItems[0]!.id,
      currency: { code: 'EUR', amount: '-242.00', rate: '5.1000' },
    });
    expect(credited.effect?.taxEntries[0]).toMatchObject({ base: '-1000.00', amount: '-210.00' });
    const [tax] = await s.db.read((tx) =>
      tx
        .select()
        .from(taxEntries)
        .where(
          and(eq(taxEntries.companyId, s.company.id), eq(taxEntries.entryId, credited.entry!.id)),
        ),
    );
    expect(tax).toMatchObject({
      currency: 'EUR',
      fxRate: '5.0000',
      baseMinor: -20000n,
      taxMinor: -4200n,
    });
    const [remaining] = await itemsFor(s, original.id);
    expect(remaining?.balanceBani).toBe(493680n);
    expect(remaining?.balanceMinor).toBe(96800n);
  });

  test('an approved recognition cannot post after an opening carries its document', async () => {
    const s = await fresh();
    const docs = await invoices(s, '2026-01-01');
    const recognition = await s.approve(
      await s.propose('invoices.recognize', { documentId: docs[0].id, account: '704' }),
    );
    const opening = await s.book('ledger.general', await openingInput(s, docs));
    const refused = await s.refused(s.post(recognition));
    expect(refused?.code).toBe('STALE');
    expect(refused?.details).toMatchObject({
      issues: [
        expect.objectContaining({
          code: 'DOCUMENT_IN_OPENING',
          details: { documentId: docs[0].id, entryId: opening.entry!.id },
        }),
      ],
    });
  });

  test('the treatment refuses a document already recognized, including a stale approved opening', async () => {
    const s = await fresh();
    const docs = await invoices(s, '2026-01-01');
    const input = await openingInput(s, docs);
    const opening = await s.approve(await s.propose('ledger.general', input));
    const booked = await s.book('invoices.recognize', { documentId: docs[0].id, account: '704' });
    expect((await s.refused(s.post(opening)))?.code).toBe('STALE');
    const revised = await s.revise('ledger.general', opening, input);
    expect(codes(revised)).toEqual(['DOCUMENT_BOOKED']);
    // A person finds the booking by its number, journal and date; its identifier stays in the
    // details.
    expect(revised.issues[0]).toMatchObject({
      message: `Documentul nr. AR-1 din 2026-01-01 este deja contabilizat prin nota nr. ${booked.entry!.number} din jurnalul VANZARI, din data de ${booked.effect!.date}.`,
      details: { documentId: docs[0].id, entryId: booked.entry!.id },
    });
    expect((await s.refused(s.approve(revised)))?.code).toBe('BLOCKING_ISSUES');
  });

  test.each(['missing', 'partner', 'duplicate', 'general', 'adjustment'])(
    'refuses %s document input',
    async (problem) => {
      const s = await fresh();
      const docs = await invoices(s);
      const input = await openingInput(s, docs);
      const newItems = docs.map((doc, index) => ({
        ref: ['customer-1', 'customer-2', 'supplier'][index]!,
        partyId: doc.partyId,
        documentId: doc.id,
      }));
      if (problem === 'missing') newItems[0]!.documentId = randomUUID();
      if (problem === 'partner') newItems[0]!.partyId = docs[1].partyId;
      if (problem === 'duplicate')
        newItems[1] = { ...newItems[1]!, partyId: docs[0].partyId, documentId: docs[0].id };
      const proposal = await s.propose('ledger.general', {
        ...input,
        newItems,
        ...(['general', 'adjustment'].includes(problem) ? { purpose: problem } : {}),
      });
      const expected = {
        missing: 'DOCUMENT',
        partner: 'DOCUMENT_PARTY',
        duplicate: 'DUPLICATE_DOCUMENT',
        general: 'OPENING_DOCUMENT_ONLY',
        adjustment: 'OPENING_DOCUMENT_ONLY',
      }[problem];
      expect(codes(proposal)).toContain(expected!);
      expect((await s.refused(s.approve(proposal)))?.code).toBe('BLOCKING_ISSUES');
    },
  );

  test('the booking predicate follows copies when the opening names a group member', async () => {
    const s = await fresh();
    const docs = await invoices(s);
    const copy = await imported(s, {
      date: '2025-12-16',
      direction: 'sale',
      number: 'AR-COPY',
      counterparty: '87654321',
    });
    await s.invoke(s.reviewer, 'documents.link', { documentId: copy.id, targetId: docs[0].id });
    const opening = await s.book('ledger.general', await openingInput(s, [copy, docs[1], docs[2]]));
    expect(await unbooked(s)).toEqual([]);
    for (const [documentId, label] of [
      [docs[0].id, 'AR-1 din 2025-12-15'],
      [copy.id, 'AR-COPY din 2025-12-16'],
    ] as const) {
      const refused = await s.refused(
        s.propose('invoices.recognize', { documentId, account: '704' }),
      );
      expect(refused).toMatchObject({
        code: 'DOCUMENT_IN_OPENING',
        message: `Documentul nr. ${label} a fost preluat prin nota de deschidere nr. ${opening.entry!.number} din 2026-01-01. Nu îl contabilizați din nou.`,
        details: { documentId, entryId: opening.entry!.id },
      });
    }
  });

  test('a document without a number carried by an opening item is named by its date', async () => {
    const s = await fresh();
    const { id: evidenceId } = await s.evidence('contract-imprumut.pdf', 'Contract de împrumut');
    const contract = await s.invoke<Document & { number: string | null }>(
      s.owner,
      'documents.record',
      {
        evidenceId,
        kind: 'contract',
        body: {
          title: 'Contract de împrumut',
          date: '2025-03-01',
          parties: [
            { name: 'Pilot SRL', taxId: 'RO12345678', country: 'RO', role: 'împrumutat' },
            { name: 'Creditor SRL', taxId: 'RO14399840', country: 'RO', role: 'împrumutător' },
          ],
          effectiveFrom: '2025-03-01',
          currency: 'RON',
          value: '1000.00',
        },
      },
    );
    expect(contract.number).toBeNull();
    const proposed = await s.propose(
      'ledger.general',
      journal(
        (await s.evidence('balanta-deschidere.pdf')).id,
        [
          { account: '5121', side: 'D', amount: '1000.00' },
          { account: '4551', side: 'C', amount: '1000.00', newItem: 'loan' },
        ],
        {
          date: '2026-01-01',
          purpose: 'opening',
          reference: 'OPENING-2026',
          newItems: [{ ref: 'loan', partyId: contract.partyId, documentId: contract.id }],
        },
      ),
    );
    // A contract read from a PDF asks the reviewer to confirm it against the original.
    expect(proposed.issues.map(({ code }) => code)).toEqual(['SOURCE_EXTRACTED']);
    const opening = await s.post(await s.approve(proposed, s.reviewer, ['SOURCE_EXTRACTED']));
    expect(opening.status).toBe('posted');
    expect(
      await s.refused(s.propose('invoices.recognize', { documentId: contract.id, account: '704' })),
    ).toMatchObject({
      code: 'DOCUMENT_IN_OPENING',
      message: `Documentul din 2025-03-01 a fost preluat prin nota de deschidere nr. ${opening.entry!.number} din 2026-01-01. Nu îl contabilizați din nou.`,
      details: { documentId: contract.id, entryId: opening.entry!.id },
    });
  });
});
