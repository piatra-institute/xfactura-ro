import type { DeclarationValidator } from '../../../source/engine/adapters/declaration-validator';
import type { ActionView } from '../../../source/engine/kernel/actions';
import type { ProposalView } from '../../../source/engine/kernel/views';
import { journal, scenario } from '../scenario';
import { camt, camtEntry, iban } from './bank';
import { invoiceXml, type XmlInput } from './invoice';

export const openingDate = '2026-01-01';
export const december = '2025-12-31';
export const january = '2026-01';
export const cui = '18547290';
export const partner = '14399840';

export type Artifact = {
  state: string;
  evidenceId: string;
  steps: { state: string; detail: string | null }[];
};

export async function vatBooks(
  year = 2026,
  cash = true,
  declarationValidator?: DeclarationValidator,
  taxpayers?: NonNullable<Parameters<typeof scenario>[0]>['taxpayers'],
  clock = () => Date.UTC(2026, 2, 1),
) {
  const s = await scenario({
    year,
    cui,
    clock,
    declarationValidator,
    taxpayers,
  });
  const ev = (name: string) => s.evidence(name).then(({ id }) => id);
  const fact = async (axis: string, value: string, effectiveFrom = '2025-01-01') =>
    s.invoke(s.owner, 'profile.record', {
      axis,
      value,
      effectiveFrom,
      evidenceId: await ev(`${axis}.pdf`),
    });
  const evidenceId = await ev('balanta-si-jurnalul-de-preluare.pdf');
  await fact('vat.status', 'normal_vat');
  await fact('vat.period', 'monthly');
  await fact('vat.cash', cash ? 'yes' : 'no');
  const address = { lines: ['Str. Lungă 10'], city: 'Galați', subdivision: 'RO-GL', country: 'RO' };
  await s.invoke(s.owner, 'sales.seller.record', {
    details: { name: 'Pilot SRL', vatId: `RO${cui}`, address },
  });
  await s.invoke(s.owner, 'treasury.createAccount', {
    kind: 'bank',
    name: 'Cont curent',
    iban,
    currency: 'RON',
    ledgerAccount: '5121',
    openedOn: s.year.from,
  });
  const doc = async (input: XmlInput) => {
    const { id } = await s.invoke<{ id: string }>(s.owner, 'evidence.record', {
      filename: `${input.number}.xml`,
      mediaType: 'application/xml',
      base64: Buffer.from(
        invoiceXml({
          company: cui,
          counterparty: `RO${partner}`,
          date: '2025-12-15',
          note: 'TVA la încasare',
          ...input,
        }),
      ).toString('base64'),
    });
    const imported = await s.invoke<{ id: string; partyId: string }>(s.owner, 'invoices.import', {
      evidenceId: id,
    });
    const vatId = input.counterparty ?? `RO${partner}`;
    const foreign = input.country !== undefined && input.country !== 'RO';
    await s.invoke(s.owner, 'parties.recordDetails', {
      partyId: imported.partyId,
      details: {
        name: 'Partener sintetic SRL',
        vatId,
        address: foreign ? { lines: ['1 Main St'], city: 'City', country: input.country } : address,
      },
    });
    return imported;
  };
  const approved = (proposal: ProposalView) => {
    const blocked = proposal.issues.filter((issue) => issue.severity === 'block');
    if (blocked.length) throw new Error(JSON.stringify(blocked));
    return s.approve(
      proposal,
      s.reviewer,
      proposal.issues.filter((issue) => issue.severity === 'ack').map((issue) => issue.code),
    );
  };
  const post = async (treatment: string, input: unknown) =>
    s.post(await approved(await s.propose(treatment, input)));
  const opening = (lines: Parameters<typeof journal>[1], extra: Record<string, unknown> = {}) =>
    s.book(
      'ledger.general',
      journal(evidenceId, lines, {
        date: s.year.from,
        purpose: 'opening',
        ...extra,
      }),
    );
  const carryInput = (
    entry: ProposalView,
    invoices: {
      documentId: string;
      partyId: string;
      outstanding: string;
      credits?: string[];
      creditDetails?: Record<string, { outstandingBefore: string }>;
      deduction?: 'full' | 'none' | 'limited';
      allocations?: {
        account: string;
        vat: string;
        amount: string;
        deduction?: 'full' | 'none' | 'limited';
      }[];
    }[] = [],
  ) => ({
    date: openingDate,
    evidenceId,
    openingEntryId: entry.entry!.id,
    counterAccount: '473',
    invoices,
  });
  const lookup = async (document: string) =>
    (
      await s.list<{ id: string; document: string; partyId: string }>(s.owner, 'openItems.list')
    ).find((item) => item.document === document)!;
  const cashEntry = async (
    direction: 'receipt' | 'payment',
    number: string,
    amount: string,
    date: string,
  ) => {
    const item = await lookup(number);
    return post('cash.record', {
      account: '5311',
      date,
      direction,
      number: `CH-${number}-${date}`,
      partyId: item.partyId,
      evidenceId: await ev('chitanta.pdf'),
      allocations: [{ openItem: item.id, amount }],
    });
  };
  const bankReceipt = async (
    financialYearId: string,
    invoice: string,
    amount: string,
    {
      from,
      to,
      date,
      opening,
      closing,
    }: { from: string; to: string; date: string; opening: string; closing: string },
  ) => {
    const { id } = await s.invoke<{ id: string }>(s.owner, 'evidence.record', {
      filename: 'extras.xml',
      mediaType: 'application/xml',
      base64: Buffer.from(
        camt({
          opening,
          closing,
          from,
          to,
          entries: camtEntry({ amount, bankRef: date, date, direction: 'CRDT', text: invoice }),
        }),
      ).toString('base64'),
    });
    await s.invoke(s.owner, 'bank.import', { evidenceId: id, financialYearId });
    const movements = await s.list<{ id: string; amount: string }>(s.owner, 'bank.movements');
    return post('bank.settle', {
      movementId: movements.find((movement) => movement.amount === amount)!.id,
      allocations: [{ openItem: (await lookup(invoice)).id, amount }],
    });
  };
  /** `unpaid`: what the person states is still unpaid of the previous D300 (rd. 38). */
  const prepare = (kind: 'D300' | 'D394' | 'D406', period = january, unpaid?: number) => {
    const options = {
      D300: {
        ...(unpaid === undefined ? {} : { previous: { unpaid } }),
        declarant: { lastName: 'Popescu', firstName: 'Ana', role: 'Administrator' },
        caen: '6201',
        bank: 'Banca Exemplu',
        account: iban,
        refundRequested: false,
      },
      D394: {
        caen: '6201',
        phone: '0236123456',
        representative: {
          name: 'Popescu Ana',
          role: 'Administrator',
          address: 'Galați, Str. Lungă 10',
        },
        preparer: {
          kind: 'company',
          cui: partner,
          name: 'Contabil Exemplu SRL',
          capacity: 'Împuternicit',
        },
        consultation: true,
        affiliates: false,
      },
      D406: { contact: { firstName: 'Ana', lastName: 'Popescu', phone: '0236000000' } },
    }[kind];
    return s.invoke<Artifact>(s.owner, 'declarations.prepare', { kind, period, options });
  };
  const close2025 = async (
    balances: {
      cash?: { account: string; currency: string; counted: string }[];
      bank?: { account: string; currency: string; balance: string }[];
    } = {},
  ) => {
    await fact('policy.impairment.receivables', 'overdue_180');
    const inventory = await s.invoke<{ id: string }>(s.owner, 'evidence.record', {
      filename: 'liste-inventariere-2025.txt',
      mediaType: 'text/plain',
      base64: Buffer.from('Lista de inventariere la 31.12.2025').toString('base64'),
    });
    await s.invoke(s.owner, 'documents.record', {
      evidenceId: inventory.id,
      kind: 'inventory.list',
      body: {
        title: 'Lista de inventariere la 31.12.2025',
        company: { name: 'Pilot SRL', taxId: cui },
        date: december,
        commission: { decision: '1', decisionDate: '2025-12-01', members: ['Pop Ion'] },
        ...balances,
      },
    });
    const question = await s.invoke<{ id: string }>(s.owner, 'questions.ask', {
      kind: 'provisions.review',
      subject: { kind: 'company', id: 'company' },
      params: { year: 2025 },
    });
    await s.invoke(s.owner, 'questions.answer', { questionId: question.id, value: { none: true } });
    await post('year.closeResult', { yearEnd: december, evidenceId });
    for (let number = 1; number <= 12; number++) {
      const month = `2025-${String(number).padStart(2, '0')}`;
      await s.confirm(month, 'STATEMENT_MISSING', 'Contul nu a avut mișcări în această lună.');
      const request = await s.close(month);
      const blocked = (request.preview as { findings: { severity: string }[] }).findings.filter(
        (finding) => finding.severity === 'block',
      );
      if (blocked.length) throw new Error(JSON.stringify(blocked));
      await s.invoke(s.reviewer, 'actions.approve', {
        id: request.id,
        previewHash: request.previewHash,
      });
      await s.invoke(s.reviewer, 'actions.execute', { id: request.id });
    }
    const closing = await s.invoke<ActionView>(s.owner, 'years.close.request', {
      financialYearId: s.year.id,
    });
    const blocked = (closing.preview as { findings: { severity: string }[] }).findings.filter(
      (finding) => finding.severity === 'block',
    );
    if (blocked.length) throw new Error(JSON.stringify(blocked));
    await s.invoke(s.reviewer, 'actions.approve', {
      id: closing.id,
      previewHash: closing.previewHash,
    });
    await s.invoke(s.reviewer, 'actions.execute', { id: closing.id });
    return s.invoke<{ id: string }>(s.owner, 'years.create', {
      kind: 'financial',
      label: '2026',
      from: openingDate,
      to: '2026-12-31',
    });
  };
  return {
    s,
    ev,
    evidenceId,
    fact,
    doc,
    approved,
    post,
    opening,
    carryInput,
    lookup,
    cashEntry,
    bankReceipt,
    prepare,
    close2025,
  };
}
export type VatBooks = Awaited<ReturnType<typeof vatBooks>>;

export async function salesDocuments(books: VatBooks) {
  const mixed = await books.doc({
    direction: 'sale',
    number: 'MIXT-1',
    net: '1100.00',
    tax: '221.00',
    gross: '1321.00',
    taxes: [
      { rate: '21', net: '1000.00', tax: '210.00' },
      { rate: '11', net: '100.00', tax: '11.00' },
    ],
  });
  const standard = await books.doc({
    direction: 'sale',
    number: 'STD-2',
    net: '200.00',
    tax: '42.00',
    gross: '242.00',
  });
  return { mixed, standard };
}

export async function carriedSales(books: VatBooks) {
  const { mixed, standard } = await salesDocuments(books);
  const authority = await books.s.invoke<{ id: string }>(books.s.owner, 'parties.create', {
    kind: 'ro_public_institution',
    country: 'RO',
    name: 'ANAF',
  });
  const opening = await books.opening(
    [
      { account: '5121', side: 'D', amount: '500.00' },
      { account: '473', side: 'D', amount: '883.65' },
      { account: '4423', side: 'C', amount: '83.65', newItem: 'vat-2025-12' },
      { account: '121', side: 'C', amount: '1300.00' },
    ],
    { newItems: [{ ref: 'vat-2025-12', partyId: authority.id, dueDate: '2026-01-26' }] },
  );
  const carry = await books.post(
    'vat.carryDeferred',
    books.carryInput(opening, [
      { documentId: mixed.id, partyId: mixed.partyId, outstanding: '821.00' },
      { documentId: standard.id, partyId: standard.partyId, outstanding: '242.00' },
    ]),
  );
  return carry;
}

export const januarySalesPayments = async (books: VatBooks, yearId: string) => [
  await books.bankReceipt(yearId, 'MIXT-1', '200.02', {
    from: openingDate,
    to: '2026-01-31',
    date: '2026-01-10',
    opening: '500.00',
    closing: '700.02',
  }),
  await books.cashEntry('receipt', 'STD-2', '121.00', '2026-01-12'),
];
