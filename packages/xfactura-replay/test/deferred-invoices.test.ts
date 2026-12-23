import { afterAll, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { taxEntries } from '../../xfactura-api/source/engine/db/schema';
import type { DeclarationValidator } from '../../xfactura-api/source/engine/adapters/declaration-validator';
import { defaultRegister } from '../../xfactura-api/source/engine/engine';
import type { ProposalView } from '../../xfactura-api/source/engine/kernel/views';
import { camt, camtEntry, iban } from '../../xfactura-api/test/engine/fixtures/bank';
import { parseJournalArguments } from '../../../scripts/differential/journal';
import { parseReturnsArguments } from '../../../scripts/differential/returns';
import { loadCauses } from '../src/compare/causes';
import { order } from '../src/compare/differences';
import { DifferenceStore } from '../src/compare/store';
import type { CompanyFiling } from '../src/mapping/corpus';
import { readSagaDocuments } from '../src/read/saga-documents';
import type { LabAssumptions } from '../src/run/assumptions';
import { deferredOpen } from '../src/run/d300-attribution';
import { calculated, d300InputElements } from '../src/run/d300-rows';
import { invoiceDocument } from '../src/run/deferred';
import { replayCompany, type ReplayBooks, type ReplaySession } from '../src/run/driver';
import { openReplayEngine, type ReplayEngine } from '../src/run/engine';
import { sellerOf } from '../src/run/facts';
import { d300OptionsOf, readFiledReturns, type FiledReturn } from '../src/run/filed-returns';
import { sagaFolder } from '../src/run/private-files';
import { replayReturns } from '../src/run/returns';
import { customers, deferredBooks, suppliers, type DeferredBooks } from './fixtures/deferred-books';
import { companyCui, replayBooksMapping } from './fixtures/replay-books';
import {
  d300Payload,
  d394Payload,
  dukLines,
  filedD300,
  filedD394,
  payload,
  returnFilings,
} from './fixtures/returns-books';

const directories: string[] = [];
afterAll(async () => {
  await Promise.all(directories.map((path) => rm(path, { recursive: true, force: true })));
});
const scratch = async () => {
  const root = await mkdtemp(join(tmpdir(), 'xfactura-deferred-'));
  directories.push(root);
  return root;
};
const secret = 'synthetic-replay-secret-of-32-chars!';
const months = ['2026-01', '2026-02', '2026-03'];
const filedReturns = () =>
  readFiledReturns(
    [1, 2, 3].map((month) => d300Payload(filedD300(month))),
    companyCui,
  );

/** A return's element moved by a whole number of lei. */
const bump = (xml: string, element: string, by: number) =>
  xml.replace(
    new RegExp(` ${element}="(-?\\d+)"`),
    (_, value: string) => ` ${element}="${Number(value) + by}"`,
  );
/**
 * The engine's return of a month with some input rows changed and the rest as they are, its
 * computed elements and control sum recomputed by core: a filing that differs from the engine in
 * those rows and what follows from them.
 */
const filedFrom = (xml: string, period: string, changes: Record<string, number>) => {
  const values = Object.fromEntries(
    Object.entries(rows(xml)).flatMap(([name, value]) =>
      /^-?\d+$/.test(value) ? [[name, Number(value)]] : [],
    ),
  );
  const inputs = Object.fromEntries(
    Object.entries({ ...values, ...changes }).filter(([name]) => d300InputElements.has(name)),
  );
  const calculation = calculated(period, rows(xml).tip_decont ?? 'L', inputs)!;
  const target: Record<string, number> = {
    ...changes,
    ...Object.fromEntries(
      Object.entries(calculation.amounts).map(([name, value]) => [name, Number(value)]),
    ),
    totalPlata_A: Number(calculation.controlSum),
  };
  let result = xml;
  for (const [name, value] of Object.entries(target)) {
    if ((values[name] ?? 0) === value) continue;
    result = new RegExp(` ${name}="`).test(result)
      ? result.replace(new RegExp(` ${name}="[^"]*"`), ` ${name}="${value}"`)
      : result.replace(/ totalPlata_A=/, ` ${name}="${value}" totalPlata_A=`);
  }
  return result;
};
/** The open differences of a return's month: each element with its cause, or null. */
const causesOf = (
  open: {
    scope: string;
    period: string;
    locator: { field?: string };
    context?: { cause?: { reason?: string } };
  }[],
  period: string,
) =>
  open
    .filter((item) => item.scope.startsWith('returns:') && item.period === period)
    .map((item) => [
      item.locator.field?.replace('declaratie300/@', ''),
      item.context?.cause?.reason ?? null,
    ])
    .sort((a, b) => order(String(a[0]), String(b[0])));

/** The profile a person states for the months before the replay: VAT payer, monthly, not
 * applying VAT on collection itself. */
async function statedProfile({ invoke }: Pick<ReplayBooks, 'invoke'>, from = '2025-12-01') {
  const evidence = await invoke<{ id: string }>('evidence.record', {
    filename: 'profil.txt',
    mediaType: 'text/plain',
    base64: Buffer.from('Profil fiscal sintetic\n').toString('base64'),
  });
  for (const [axis, value] of [
    ['vat.status', 'normal_vat'],
    ['vat.period', 'monthly'],
    ['vat.cash', 'no'],
  ])
    await invoke('profile.record', { axis, value, effectiveFrom: from, evidenceId: evidence.id });
}

type TaxRow = typeof taxEntries.$inferSelect;
const taxRows = (books: ReplayEngine): Promise<TaxRow[]> =>
  books.db.read((tx) => tx.select().from(taxEntries));
const attributesOf = (row: TaxRow) =>
  (typeof row.attributes === 'string' ? JSON.parse(row.attributes) : row.attributes) as Record<
    string,
    string
  >;

/** The replay of the synthetic books, with or without their SAGA dump. */
async function replayed(
  books: DeferredBooks,
  options: {
    saga?: boolean;
    returns?: FiledReturn[];
    before?: (books: ReplayBooks) => Promise<void>;
    /** Without the lab's readings of the payment notes' 4426 lines. */
    unread?: boolean;
    /** Profile facts the lab states, recorded before the journal. */
    profile?: LabAssumptions['profile'];
  } = {},
) {
  const root = await scratch();
  const saga = join(root, 'saga');
  await books.writeDump(saga);
  const engine = join(root, 'engine');
  await mkdir(engine);
  const store = new DifferenceStore(join(root, '.private'), 'synthetic', 'replay');
  const result = await replayReturns({
    alias: 'synthetic',
    filings: books.filings,
    mapping: replayBooksMapping(books.filings),
    returns: options.returns ?? filedReturns(),
    forms: ['D300'],
    ...(options.saga === false ? {} : { saga }),
    ...(options.unread
      ? {}
      : { assumptions: { ...books.readings, profile: options.profile ?? [] } }),
    ...(options.before ? { before: options.before } : {}),
    open: (clock) =>
      openReplayEngine(engine, { secret, seed: 'test', clock, register: defaultRegister() }),
    store,
    causes: await loadCauses(),
  });
  if (result.status !== 'completed') throw new Error('The journal replay was blocked.');
  const open = (await store.read()).filter((item) => item.status === 'open');
  const xml = (period: string) =>
    result.prepared.find((item) => item.form === 'D300' && item.period === period)?.xml;
  return { result, summary: result.summary, open, xml, saga };
}

/** A SAGA dump holding no invoice and no note: its own sections of the summary, nothing else. */
async function emptyDump() {
  const empty = join(await scratch(), 'saga');
  await deferredBooks().writeDump(empty);
  for (const table of ['INTRARI', 'INTR_DET', 'IESIRI', 'IES_DET', 'NOTE_FACTURI', 'REGISTRU'])
    await Bun.write(join(empty, `${table}.jsonl`), '');
  const schema = (await Bun.file(join(empty, 'schema.json')).json()) as {
    tables: { name: string; rowCount: number }[];
  };
  for (const table of schema.tables)
    if (!['CONTURI', 'CLIENTI', 'FURNIZORI'].includes(table.name)) table.rowCount = 0;
  await Bun.write(join(empty, 'schema.json'), JSON.stringify(schema));
  return empty;
}

/** The return replay of the books of `returnFilings`, with an empty dump and, when given, a
 * stand-in for ANAF's validator. */
async function returnsWithDump(
  filings: CompanyFiling[],
  returns: FiledReturn[],
  validator?: DeclarationValidator,
) {
  const root = await scratch();
  const engine = join(root, 'engine');
  await mkdir(engine);
  const store = new DifferenceStore(join(root, '.private'), 'synthetic', 'replay');
  const result = await replayReturns({
    alias: 'synthetic',
    filings,
    mapping: replayBooksMapping(filings),
    returns,
    forms: ['D300'],
    saga: await emptyDump(),
    open: (clock) =>
      openReplayEngine(engine, {
        secret,
        seed: 'test',
        clock,
        register: defaultRegister(),
        ...(validator ? { declarationValidator: validator } : {}),
      }),
    store,
    causes: await loadCauses(),
  });
  if (result.status !== 'completed') throw new Error('The journal replay was blocked.');
  const open = (await store.read()).filter(
    (item) => item.status === 'open' && item.scope.startsWith('returns:'),
  );
  const xml = (period: string) =>
    result.prepared.find((item) => item.form === 'D300' && item.period === period)?.xml;
  return { result, summary: result.summary, open, xml };
}

/** The journal replay alone, its tax entries read before the engine closes. */
async function replayedEntries(books: DeferredBooks) {
  const root = await scratch();
  const saga = join(root, 'saga');
  await books.writeDump(saga);
  const engine = join(root, 'engine');
  await mkdir(engine);
  let rows: TaxRow[] = [];
  let numbers = new Map<string, string>();
  let session: ReplaySession | undefined;
  await replayCompany({
    alias: 'synthetic',
    filings: books.filings,
    mapping: replayBooksMapping(books.filings),
    saga,
    assumptions: books.readings,
    open: (clock) =>
      openReplayEngine(engine, { secret, seed: 'test', clock, register: defaultRegister() }),
    store: new DifferenceStore(join(root, '.private'), 'synthetic', 'replay'),
    causes: await loadCauses(),
    after: async (current) => {
      session = current;
      rows = await taxRows(current.books);
      numbers = await documentNumbers(current.invoke);
    },
  });
  return { rows, numbers, session: session! };
}

const documentNumbers = async (invoke: ReplayBooks['invoke']) =>
  new Map(
    (
      await invoke<{ items: { id: string; number: string | null }[] }>('documents.list', {})
    ).items.map((item) => [item.id, item.number ?? '']),
  );

/**
 * The tax entries naming an invoice, as the engine reads them: the document by its number, the
 * origin of a release by its invoice and code, without the keys and lines each engine numbers
 * its own way and without the replay's own trace of the D406 line.
 */
function invoiceEntries(rows: readonly TaxRow[], numbers: ReadonlyMap<string, string>) {
  const replayOnly = ['saftTaxType', 'saftTaxCode', 'role', 'sourceLine', 'sourceBlock'];
  const byKey = new Map(rows.map((row) => [`${row.entryId}:${row.key}`, row]));
  return rows
    .filter((row) => attributesOf(row).invoice)
    .map((row) => {
      const attributes = Object.fromEntries(
        Object.entries(attributesOf(row))
          .filter(([key]) => !replayOnly.includes(key))
          .map(([key, value]) => [key, key === 'invoice' ? numbers.get(value) : value]),
      );
      const origin = row.originTaxEntry ? byKey.get(row.originTaxEntry) : undefined;
      return {
        document: numbers.get(row.documentId ?? ''),
        party: row.partyId !== null,
        code: row.code,
        direction: row.direction,
        base: String(row.baseBani),
        tax: String(row.taxBani),
        deductible: String(row.deductibleBani),
        booked: String(row.ledgerBani),
        taxPoint: row.taxPoint,
        exigibility: row.exigibility,
        taxPeriod: row.taxPeriod,
        origin: origin ? `${numbers.get(origin.documentId ?? '')} ${origin.code}` : null,
        attributes,
      };
    })
    .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
}

/**
 * The same invoices booked by the engine itself: each document recorded from the same SAGA rows,
 * recognized by `invoices.recognize`, and the payments imported from a bank statement and
 * settled by `bank.settle`; then each month's D300 prepared with the filed return's options.
 */
async function native(books: DeferredBooks) {
  const root = await scratch();
  const saga = join(root, 'saga');
  await books.writeDump(saga);
  const directory = join(root, 'native');
  await mkdir(directory);
  const engine = await openReplayEngine(directory, {
    secret,
    seed: 'native',
    clock: Date.parse('2026-04-01T12:00:00Z'),
    register: defaultRegister(),
  });
  try {
    const company = await engine.engine.companies.create(engine.person, engine.ids(), {
      name: 'Reluare Sintetică SRL',
      cui: companyCui,
      year: 2026,
    });
    const owner = { actorId: engine.person, companyId: company.id };
    const invoke = async <T>(operation: string, body: unknown): Promise<T> =>
      (await engine.engine.invoke(owner, operation, engine.ids(), body)) as T;
    const book = async (treatment: string, body: unknown) => {
      let proposal = await invoke<ProposalView>(`${treatment}.propose`, body);
      if (proposal.status === 'blocked')
        throw new Error(`${treatment}: ${proposal.issues.map((issue) => issue.code).join(',')}`);
      proposal = await invoke<ProposalView>('proposals.approve', {
        proposalId: proposal.id,
        version: proposal.version,
        effectHash: proposal.effectHash,
        acknowledge: proposal.issues
          .filter((issue) => issue.severity === 'ack')
          .map((issue) => issue.code),
      });
      return invoke<ProposalView>('ledger.post', {
        proposalId: proposal.id,
        version: proposal.version,
        effectHash: proposal.effectHash,
      });
    };
    const evidence = async (filename: string, mediaType: string, content: string) =>
      (
        await invoke<{ id: string }>('evidence.record', {
          filename,
          mediaType,
          base64: Buffer.from(content).toString('base64'),
        })
      ).id;
    await statedProfile({ invoke }, '2026-01-01');
    const seller = sellerOf(books.filings[0]!.filed, companyCui);
    await invoke('sales.seller.record', { details: seller });
    await invoke('treasury.createAccount', {
      kind: 'bank',
      name: 'Cont curent',
      iban,
      currency: 'RON',
      ledgerAccount: '5121',
      openedOn: '2026-01-01',
    });
    await book('ledger.general', {
      date: '2026-01-01',
      purpose: 'opening',
      reference: 'SOLD-INITIAL',
      description: 'Sold inițial',
      evidenceId: await evidence('balanta.txt', 'text/plain', 'Balanța de deschidere\n'),
      lines: [
        { account: '5121', side: 'D', amount: '6000.00' },
        { account: '1012', side: 'C', amount: '6000.00' },
      ],
      newItems: [],
    });
    const documents = await readSagaDocuments(saga);
    const company_ = { name: 'Reluare Sintetică SRL', taxId: companyCui, country: 'RO' };
    const partners: Record<string, { name: string; cui: string }> = { ...suppliers, ...customers };
    for (const invoice of [...documents.invoices].sort((a, b) =>
      (a.bookingDate ?? '').localeCompare(b.bookingDate ?? ''),
    )) {
      const partner = partners[invoice.partnerCode ?? '']!;
      const document = invoiceDocument(
        invoice,
        { name: partner.name, taxId: partner.cui, country: 'RO' },
        company_,
      );
      if ('code' in document) throw new Error(document.code);
      const recorded = await invoke<{ id: string }>('documents.record', {
        evidenceId: await evidence(document.filename, 'text/plain', document.text),
        kind: document.kind,
        body: document.body,
        citations: document.citations,
      });
      await book('invoices.recognize', {
        documentId: recorded.id,
        account: invoice.direction === 'purchase' ? '628' : '704',
      });
    }
    // The bank statement of the quarter, each payment settling its invoice.
    const payments = documents.invoices.flatMap((invoice) =>
      invoice.settlements.map((settlement) => ({ invoice, settlement })),
    );
    const paid = payments.reduce((sum, item) => sum + Number(item.settlement.amount), 0);
    await invoke('bank.import', {
      evidenceId: await evidence(
        'extras.xml',
        'application/xml',
        camt({
          opening: '6000.00',
          closing: (6000 - paid).toFixed(2),
          from: '2026-01-01',
          to: '2026-03-31',
          entries: payments
            .map(({ invoice, settlement }) =>
              camtEntry({
                amount: settlement.amount!,
                bankRef: `OP-${settlement.noteId}-${invoice.id}`,
                date: settlement.date!,
                value: settlement.date!,
                text: invoice.number!,
              }),
            )
            .join(''),
        }),
      ),
      financialYearId: (
        await invoke<{ items: { id: string; kind: string }[] }>('years.list', {})
      ).items.find((year) => year.kind === 'financial')!.id,
    });
    const movements = (
      await invoke<{ items: { id: string; amount: string; reference: string }[] }>(
        'bank.movements',
        {},
      )
    ).items;
    const items = (
      await invoke<{ items: { id: string; document: string | null }[] }>('openItems.list', {})
    ).items;
    for (const { invoice, settlement } of payments)
      await book('bank.settle', {
        movementId: movements.find((movement) => movement.amount === `-${settlement.amount}`)!.id,
        allocations: [
          {
            openItem: items.find((item) => item.document === invoice.number)!.id,
            amount: settlement.amount,
          },
        ],
      });
    const returns = filedReturns();
    const xml: Record<string, string> = {};
    for (const period of months) {
      const view = await invoke<{ xmlHash: string }>('declarations.prepare', {
        kind: 'D300',
        period,
        options: d300OptionsOf(returns.find((item) => item.period === period)!.declaration),
      });
      xml[period] = new TextDecoder().decode(await engine.objects.get(company.id, view.xmlHash));
    }
    return { xml, entries: invoiceEntries(await taxRows(engine), await documentNumbers(invoke)) };
  } finally {
    await engine.close();
  }
}

/** A D300's root attributes, by name. */
const rows = (xml: string | undefined) =>
  Object.fromEntries(
    [...(/<declaratie300 ([^>]*)\/?>/.exec(xml ?? '')?.[1] ?? '').matchAll(/(\w+)="([^"]*)"/g)].map(
      ([, name, value]) => [name!, value!],
    ),
  );
const informative = (xml: string | undefined) => {
  const all = rows(xml);
  return Object.fromEntries(
    ['valoare_a', 'tva_a', 'valoare_a1', 'tva_a1', 'valoare_b', 'tva_b', 'valoare_b1', 'tva_b1']
      .filter((name) => all[name] !== undefined)
      .map((name) => [name, all[name]]),
  );
};

/** A transaction of a month's journal in the books' read model. */
type FiledTransaction =
  DeferredBooks['filings'][number]['filed']['generalLedgerEntries']['journals'][number]['transactions'][number];
const journalOf = (books: DeferredBooks, month: number) =>
  books.filings[month - 1]!.filed.generalLedgerEntries.journals[0]!;
/** A copy of a transaction of the month, under another TransactionID. */
const copyOf = (books: DeferredBooks, month: number, id: string, copy: string) => {
  const found = structuredClone(
    journalOf(books, month).transactions.find((item) => item.id === id)!,
  ) as FiledTransaction;
  found.id = copy;
  return found;
};
/** The filed D300s of the months: the engine's own, a month of `changes` changed by `filedFrom`. */
const filedAs = (
  own: { xml: (period: string) => string | undefined },
  changes: Record<string, Record<string, number>>,
) =>
  readFiledReturns(
    months.map((period) =>
      payload(
        'D300',
        changes[period] ? filedFrom(own.xml(period)!, period, changes[period]) : own.xml(period)!,
      ),
    ),
    companyCui,
  );
/** A month's open return differences: each element, its class and cause, and whether a refusal
 * is in its context. */
const explained = (open: Awaited<ReturnType<typeof replayed>>['open'], period: string) =>
  open
    .filter((item) => item.scope.startsWith('returns:') && item.period === period)
    .map((item) => [
      item.locator.field?.replace('declaratie300/@', ''),
      item.class,
      item.context?.cause?.reason ?? null,
      !!item.context?.refusal,
    ])
    .sort((a, b) => order(String(a[0]), String(b[0])));
/** An open return difference's cause. */
const causeAt = (open: Awaited<ReturnType<typeof replayed>>['open'], element: string) =>
  open.find((item) => item.locator.field === `declaratie300/@${element}`)?.context?.cause;
/** The computed rows of a D300 that follow from row 24's VAT, with their class and cause. */
const vatTotals = (kind: string, follows = 'ROW_TOTAL') => [
  ['R27_2', kind, follows, false],
  ['R28_2', kind, 'FOLLOWS_R27_2', false],
  ['R32_2', kind, 'ROW_TOTAL', false],
  ['R33_2', kind, 'ROW_TOTAL', false],
  ['R40_2', kind, 'ROW_TOTAL', false],
  ['R42_2', kind, 'ROW_TOTAL', false],
];

/** Every candidate of the summary ended linked, carried or under one cause. */
function addsUp(summary: { journal: { deferredVat?: unknown } }) {
  type Kind = {
    candidates: number;
    linked: number;
    carried?: number;
    causes: Record<string, number>;
  };
  const deferred = summary.journal.deferredVat as { bookings: Kind; releases: Kind };
  for (const kind of [deferred.bookings, deferred.releases])
    expect(
      kind.linked + (kind.carried ?? 0) + Object.values(kind.causes).reduce((a, b) => a + b, 0),
    ).toBe(kind.candidates);
}

/** What the summary never prints: names, numbers, fiscal and partner codes, amounts. */
const privateValues = [
  ...Object.values(suppliers).flatMap((item) => [item.name, item.cui]),
  ...Object.values(customers).flatMap((item) => [item.name, item.cui]),
  'Reluare',
  companyCui,
  'F-0',
  'F-1',
  'V-1',
  '"F1"',
  '"F2"',
  '"C1"',
  '1321',
  '2420',
  '1210',
  '605.00',
  '210.00',
];

describe('deferred VAT linked to its SAGA invoice', () => {
  test('each deferred entry names its invoice as the engine writes it, and each month’s D300 is the engine’s own for the same invoices', async () => {
    const books = deferredBooks();
    const { summary, xml, open } = await replayed(books);
    // Every note with a line on 4428 is a candidate: the four purchases' bookings and the three
    // payments that release them, the cash payment and the note paying two invoices included.
    expect(summary.journal.deferredVat).toEqual({
      documents: 4,
      documentRefusals: {},
      bookings: { candidates: 4, linked: 4, causes: {} },
      releases: { candidates: 3, linked: 3, carried: 0, causes: {} },
      unattributedTransactions: 0,
    });
    addsUp(summary);
    // SAGA's invoices are extracted documents: each transaction naming one acknowledges it, the
    // shared payment once for each of its two.
    expect(summary.journal.transactions).toMatchObject({
      posted: 8,
      refused: 0,
      acknowledgedWarnings: { SOURCE_EXTRACTED: 8 },
    });
    expect(summary.returns.byForm.D300).toMatchObject({ compared: 3, blocked: {} });
    expect(open.filter((item) => item.kind === 'return-blocked')).toEqual([]);

    const own = await native(books);
    for (const period of months) {
      expect(rows(xml(period))).toEqual(rows(own.xml[period]));
      expect(Object.keys(informative(xml(period))).length).toBeGreaterThan(0);
    }
    // Rows B and B1 by hand: F-101 in January; F-102 in February, F-101 paid; in March what
    // F-102 still owes (1,000.00 + 210.00), F-103 and F-108 paid in full by one note, F-108's
    // two rates each released of what it has left.
    expect(months.map((period) => informative(xml(period)))).toEqual([
      { valoare_b: '1100', tva_b: '221', valoare_b1: '1100', tva_b1: '221' },
      { valoare_b: '2000', tva_b: '420', valoare_b1: '2000', tva_b1: '420' },
      { valoare_b: '1000', tva_b: '210', valoare_b1: '1000', tva_b1: '210' },
    ]);
    // Each payment deducts in its month what it releases, as its 4428 line states it: no 4426
    // line is left deducting VAT its period does not hold.
    expect(rows(xml('2026-02'))).toMatchObject({ R22_2: '210', R23_2: '11', R28_2: '221' });
    expect(rows(xml('2026-03'))).toMatchObject({ R22_2: '252', R23_2: '66', R28_2: '318' });

    // The stored entries are the engine's own: the same attributes, document, party, tax point
    // and, for a release, the deferral it takes from.
    const replay = await replayedEntries(books);
    expect(invoiceEntries(replay.rows, replay.numbers)).toEqual(own.entries);
    expect(own.entries.map((entry) => entry.attributes.release ?? 'invoice').sort()).toEqual([
      ...Array<string>(6).fill('invoice'),
      ...Array<string>(12).fill('payment'),
    ]);
    expect(replay.session.deferred).toMatchObject({
      unattributed: [],
      carried: null,
      leftOpen: [],
    });
    // Every entry the replay posts holds its VAT period in its transaction's month, both sides of
    // a release in its note's: no replayed transaction holds a share of a row in another VAT
    // period, so the row attribution has no class for one (`attributeRow`).
    const monthOf = new Map(
      replay.session.replayed.flatMap((item) => (item.entryId ? [[item.entryId, item.month]] : [])),
    );
    const inPeriods = replay.rows.filter((row) => row.taxPeriod !== null);
    expect(inPeriods.filter((row) => attributesOf(row).release).length).toBe(12);
    expect(
      inPeriods.filter((row) => row.taxPeriod !== monthOf.get(row.entryId)).map((row) => row.key),
    ).toEqual([]);
    // SAGA's invoices under VAT on collection, each with the document the replay recorded for it.
    const cashVatInvoices = replay.session.deferred!.invoices;
    expect(cashVatInvoices.every((invoice) => invoice.direction === 'purchase')).toBe(true);
    expect(
      cashVatInvoices.map((invoice) => replay.numbers.get(invoice.documentId ?? '')).sort(),
    ).toEqual([...new Set(own.entries.map((entry) => entry.document))].sort());

    // Without the lab's readings the 4426 lines have no tax entry of their own: the release
    // writes the chargeable entry itself, and the books are the same.
    const unread = await replayed(books, { unread: true });
    expect(unread.summary.journal.deferredVat).toEqual(summary.journal.deferredVat);
    for (const period of months) expect(rows(unread.xml(period))).toEqual(rows(xml(period)));

    // Without the dump the same payments deduct on their 4426 lines VAT no entry defers in the
    // period; the bookings' VAT names no invoice, and D300 stops on it first.
    const without = await replayed(books, { saga: false });
    expect(without.summary.returns.byForm.D300).toMatchObject({
      blocked: { ENGINE_PROBLEMS: 3 },
      blockedCodes: { D300_DEFERRED: 3 },
    });
    const text = JSON.stringify(summary);
    for (const value of privateValues) expect(text).not.toContain(value);
  }, 120_000);

  test('an invoice whose booking note has two blocks of one rate defers one category: a payment releasing its VAT on one 4428 line is linked, in full or half, and each month’s D300 is the engine’s own', async () => {
    // F-110's two 301305 blocks (300.00 + 63.00 and 500.00 + 105.00) are one category of
    // 800.00 + 168.00, as the engine's own invoice holds one entry per rate.
    for (const [sameRate, march] of [
      ['paid', { valoare_b: '1000', tva_b: '210', valoare_b1: '1000', tva_b1: '210' }],
      ['half', { valoare_b: '1400', tva_b: '294', valoare_b1: '1400', tva_b1: '294' }],
    ] as const) {
      const books = deferredBooks({ sameRate });
      const { summary, xml } = await replayed(books);
      expect(summary.journal.deferredVat).toMatchObject({
        bookings: { candidates: 5, linked: 5, causes: {} },
        releases: { candidates: 4, linked: 4, carried: 0, causes: {} },
        unattributedTransactions: 0,
      });
      expect(summary.returns.byForm.D300).toMatchObject({ compared: 3, blocked: {} });
      const own = await native(books);
      for (const period of months) expect(rows(xml(period))).toEqual(rows(own.xml[period]));
      // February defers F-110 whole; March releases 168.00 of it, or half (400.00 + 84.00).
      expect(informative(xml('2026-02'))).toEqual({
        valoare_b: '2800',
        tva_b: '588',
        valoare_b1: '2800',
        tva_b1: '588',
      });
      expect(informative(xml('2026-03'))).toEqual(march);
      expect(rows(xml('2026-03'))).toMatchObject({
        R22_2: sameRate === 'paid' ? '420' : '336',
      });
    }
  }, 240_000);

  test('an opening 4428 the unpaid invoices explain is carried by invoice; one they do not explain stays CARRIED and explains its D300 differences', async () => {
    const explained = await replayed(deferredBooks({ opening: 'explained' }), {
      before: statedProfile,
    });
    // F-099's booking note lies before the filings: its deduction is read from January's
    // payment, which moves its whole share of 4428 to 4426.
    expect(explained.summary.journal.opening).toMatchObject({
      treatment: 'ledger.general',
      deferredVat: {
        invoices: 1,
        carry: 'posted',
        deduction: {
          bookingOutsideFilings: 1,
          fromRelease: 1,
          fromBooking: 0,
          partial: 0,
          bookingNoteMissing: 0,
          bookingNoteShared: 0,
          bookingNoteDiffers: 0,
        },
      },
    });
    expect(explained.summary.journal.deferredVat).toEqual({
      documents: 5,
      documentRefusals: {},
      bookings: { candidates: 4, linked: 4, causes: {} },
      releases: { candidates: 4, linked: 4, carried: 0, causes: {} },
      unattributedTransactions: 0,
    });
    // F-099 owes 500.00 + 105.00 after January's payment, from December 2025: in B and B1.
    expect(months.map((period) => informative(explained.xml(period)))).toEqual([
      { valoare_b: '1600', tva_b: '326', valoare_b1: '1600', tva_b1: '326' },
      { valoare_b: '2500', tva_b: '525', valoare_b1: '2500', tva_b1: '525' },
      { valoare_b: '1500', tva_b: '315', valoare_b1: '1500', tva_b1: '315' },
    ]);
    // January releases F-099's 105.00 as the engine does: deductible in its period.
    expect(rows(explained.xml('2026-01'))).toMatchObject({ R22_1: '500', R22_2: '105' });
    // F-099 in two lines at 21%: the carry defers it as one category of its rate, so January's
    // release of half its VAT on one 4428 line is linked and the returns are the same.
    const twoLines = await replayed(
      deferredBooks({ opening: 'explained', openingInvoiceLines: 2 }),
      {
        before: statedProfile,
      },
    );
    expect(twoLines.summary.journal.opening).toMatchObject({
      deferredVat: { invoices: 1, carry: 'posted' },
    });
    expect(twoLines.summary.journal.deferredVat).toEqual(explained.summary.journal.deferredVat);
    for (const period of months)
      expect(rows(twoLines.xml(period))).toEqual(rows(explained.xml(period)));

    // 4428 holds 40.00 more than F-099 defers: the carry is refused and the opening keeps 4428 as
    // CARRIED, under its code. The returns filed are those of the books carried by invoice.
    const filed = readFiledReturns(
      months.map((period) => payload('D300', explained.xml(period)!)),
      companyCui,
    );
    const unexplained = await replayed(deferredBooks({ opening: 'unexplained' }), {
      before: statedProfile,
      returns: filed,
    });
    expect(unexplained.summary.journal.opening).toMatchObject({
      treatment: 'migration.journal',
      deferredVat: {
        invoices: 1,
        carry: 'carried',
        reason: 'CARRY_REFUSED:VAT_CARRY_COUNTER_BALANCE',
      },
      carriedVatAccounts: ['4428'],
    });
    expect(unexplained.summary.journal.deferredVat).toMatchObject({
      releases: { candidates: 4, linked: 3, carried: 1, causes: {} },
      unattributedTransactions: 0,
    });
    const carried = unexplained.open.filter((item) => item.kind === 'replay-opening-carried');
    expect(carried.map((item) => [item.period, item.class, item.context?.cause?.reason])).toEqual([
      [
        '2026-01',
        'unsupported',
        'OPENING_DEFERRED_CARRIED:CARRY_REFUSED:VAT_CARRY_COUNTER_BALANCE',
      ],
    ]);
    // Each month's D300 misses F-099 in rows B and B1 only, and each difference is the
    // carried opening's.
    for (const period of months) {
      const entry = (
        unexplained.summary.returns.list as {
          period: string;
          differences?: { total: number; attributed?: Record<string, number> };
        }[]
      ).find((item) => item.period === period)!;
      expect(entry.differences).toMatchObject({
        total: 4,
        explainedByRefusal: 0,
        attributed: { OPENING_DEFERRED_CARRIED: 4 },
        unexplained: 0,
      });
    }
    const returned = unexplained.open.filter((item) => item.scope.startsWith('returns:'));
    expect(returned).toHaveLength(12);
    expect(
      new Set(
        returned.map(
          (item) => `${item.class} ${item.context?.cause?.reason} ${item.locator.field}`,
        ),
      ),
    ).toEqual(
      new Set(
        ['valoare_b', 'tva_b', 'valoare_b1', 'tva_b1'].map(
          (field) => `unsupported OPENING_DEFERRED_CARRIED declaratie300/@${field}`,
        ),
      ),
    );

    // Unpaid through the filings, F-099 takes its deduction from its own booking note in SAGA,
    // which defers all its VAT on 4428: carried in full, the profile at its tax point stated by
    // the lab before the journal, each fact with its reason and who states it.
    const profile = [
      ['vat.status', 'normal_vat', 'Plătitor de TVA din 2025'],
      ['vat.period', 'monthly', 'Perioadă fiscală lunară'],
      ['vat.cash', 'no', 'Nu aplică sistemul TVA la încasare'],
    ].map(([axis, value, reason]) => ({
      axis: axis!,
      value: value!,
      effectiveFrom: '2025-12-01',
      reason: reason!,
      statedBy: 'Laboratorul de reluare',
    }));
    const unreleased = await replayed(deferredBooks({ opening: 'unreleased' }), {
      profile,
      returns: filed,
    });
    expect(unreleased.summary.journal).toMatchObject({
      opening: {
        treatment: 'ledger.general',
        deferredVat: {
          invoices: 1,
          carry: 'posted',
          deduction: { bookingOutsideFilings: 1, fromRelease: 0, fromBooking: 1, partial: 0 },
        },
      },
      labProfile: { recorded: 3, refused: {} },
    });
    // F-099 owes all its 1,000.00 + 210.00 in each month, from December 2025: in B and B1.
    expect(months.map((period) => informative(unreleased.xml(period)))).toEqual([
      { valoare_b: '2100', tva_b: '431', valoare_b1: '2100', tva_b1: '431' },
      { valoare_b: '3000', tva_b: '630', valoare_b1: '3000', tva_b1: '630' },
      { valoare_b: '2000', tva_b: '420', valoare_b1: '2000', tva_b1: '420' },
    ]);

    // A booking note putting part of F-099's VAT on 635 deducts less than its VAT: refused, with
    // its reason, and 4428 stays CARRIED.
    const partly = await replayed(deferredBooks({ opening: 'unreleased', nonDeductible: true }), {
      profile,
      returns: filed,
    });
    expect(partly.summary.journal.opening).toMatchObject({
      treatment: 'migration.journal',
      deferredVat: {
        carry: 'carried',
        reason: 'CARRY_INVOICE_DEDUCTION',
        deduction: { fromBooking: 0, bookingNoteDiffers: 1 },
      },
      carriedVatAccounts: ['4428'],
    });

    // Without a profile the treatment asks for one: the axis and month it asks first, and the
    // month of the earliest invoice it carries, back to which the facts must reach.
    const unstated = await replayed(deferredBooks({ opening: 'explained' }), { returns: filed });
    expect(unstated.summary.journal.opening).toMatchObject({
      treatment: 'migration.journal',
      deferredVat: {
        carry: 'carried',
        reason: 'CARRY_REFUSED:VAT_CARRY_PROFILE',
        profileNeeded: { 'vat.period': '2026-01' },
        profileFrom: '2025-12',
      },
    });
    // An invoice from December 2015, before the register's first standard VAT rate (20% from 1
    // January 2016): the carry is refused on the rule gap, named by its key, date axis and month;
    // the invoice's own date is not the summary's.
    const old = await replayed(
      deferredBooks({ opening: 'explained', openingInvoiceDate: '2015-12-10' }),
      { before: (books) => statedProfile(books, '2015-12-01'), returns: filed },
    );
    expect(old.summary.journal.opening).toMatchObject({
      treatment: 'migration.journal',
      deferredVat: {
        carry: 'carried',
        reason: 'CARRY_REFUSED:RULE_GAP',
        ruleGap: { key: 'ro.vat.rate', axis: 'vat_chargeability_date', month: '2015-12' },
      },
    });
    expect(JSON.stringify(old.summary)).not.toContain('2015-12-10');
    // An invoice of December 2016 finds the rate: at 20%, the rate then, it is carried, and each
    // month's D300 holds its 1,000.00 + 200.00 in B but not in B1, whose six months come after it.
    const rated = await replayed(
      deferredBooks({
        opening: 'unreleased',
        openingInvoiceDate: '2016-12-10',
        openingInvoiceRate: '20',
      }),
      { before: (books) => statedProfile(books, '2016-01-01'), returns: filed },
    );
    expect(rated.summary.journal.opening).toMatchObject({
      treatment: 'ledger.general',
      deferredVat: { invoices: 1, carry: 'posted', deduction: { fromBooking: 1 } },
    });
    expect(months.map((period) => informative(rated.xml(period)))).toEqual([
      { valoare_b: '2100', tva_b: '421', valoare_b1: '1100', tva_b1: '221' },
      { valoare_b: '3000', tva_b: '620', valoare_b1: '2000', tva_b1: '420' },
      { valoare_b: '2000', tva_b: '410', valoare_b1: '1000', tva_b1: '210' },
    ]);
    // At 21% the same invoice states a rate not in force in 2016: refused on the rate, not on a
    // gap, and 4428 stays CARRIED.
    const misrated = await replayed(
      deferredBooks({ opening: 'unreleased', openingInvoiceDate: '2016-12-10' }),
      { before: (books) => statedProfile(books, '2016-01-01'), returns: filed },
    );
    expect(misrated.summary.journal.opening).toMatchObject({
      treatment: 'migration.journal',
      deferredVat: { invoices: 1, carry: 'carried', reason: 'CARRY_REFUSED:VAT_RATE' },
      carriedVatAccounts: ['4428'],
    });
    expect(misrated.summary.journal.opening).not.toHaveProperty('deferredVat.ruleGap');
    for (const run of [
      explained,
      unexplained,
      unreleased,
      partly,
      unstated,
      old,
      rated,
      misrated,
    ]) {
      addsUp(run.summary);
      const text = JSON.stringify(run.summary);
      for (const value of privateValues) expect(text).not.toContain(value);
    }
  }, 120_000);

  test('a shared note, an invoice SAGA books under another number, a note whose VAT differs and payments whose TVAINC does not add up are counted under their causes, and nothing is guessed', async () => {
    const books = deferredBooks({ causes: true });
    const { summary, open } = await replayed(books);
    // Every candidate ends linked or under one cause, and the summary adds up.
    expect(summary.journal.deferredVat).toEqual({
      documents: 4,
      documentRefusals: {},
      bookings: {
        candidates: 7,
        linked: 4,
        causes: {
          DEFERRED_INVOICE_MISMATCH: 1,
          DEFERRED_INVOICE_SHARED: 1,
          DEFERRED_INVOICE_UNKNOWN: 1,
        },
      },
      releases: {
        candidates: 3,
        linked: 1,
        carried: 0,
        causes: { DEFERRED_INVOICE_MISMATCH: 1, DEFERRED_INVOICE_SHARED: 1 },
      },
      unattributedTransactions: 5,
    });
    addsUp(summary);
    // February's payment, left as filed, deducts on its 4426 lines VAT no entry of the period
    // defers (D300_DEDUCTED); March's deferred VAT without an invoice stops its D300 first
    // (D300_DEFERRED). Both are put down to the causes counted; January is prepared. February's
    // one cause gives its class; March's three causes have three classes, so it is given none.
    const list = summary.returns.list as {
      period: string;
      status: string;
      blocked?: unknown;
      deferred?: unknown;
    }[];
    expect(list.map((item) => [item.period, item.status])).toEqual([
      ['2026-01', 'compared'],
      ['2026-02', 'blocked'],
      ['2026-03', 'blocked'],
    ]);
    expect(list[1]).toMatchObject({
      blocked: { reason: 'DEFERRED_INVOICE', codes: ['D300_DEDUCTED'] },
      deferred: { DEFERRED_INVOICE_MISMATCH: 1 },
    });
    expect(list[2]).toMatchObject({
      blocked: { reason: 'DEFERRED_INVOICE', codes: ['D300_DEFERRED'] },
      deferred: {
        DEFERRED_INVOICE_MISMATCH: 1,
        DEFERRED_INVOICE_SHARED: 1,
        DEFERRED_INVOICE_UNKNOWN: 1,
      },
    });
    expect(summary.returns.byForm.D300).toMatchObject({
      blocked: { DEFERRED_INVOICE: 2 },
      blockedCodes: { D300_DEDUCTED: 1, D300_DEFERRED: 1 },
    });
    expect(
      open
        .filter((item) => item.kind === 'return-blocked')
        .map((item) => [item.period, item.class, item.context?.cause?.reason]),
    ).toEqual([
      ['2026-02', 'source-inconsistency', 'DEFERRED_INVOICE_MISMATCH'],
      ['2026-03', 'unclassified', undefined],
    ]);

    // The notes keep their entries as filed: no document, no invoice, no party guessed.
    const { rows: stored, session } = await replayedEntries(books);
    const march = stored.filter(
      (row) =>
        row.taxPeriod === '2026-03' &&
        row.exigibility === null &&
        attributesOf(row).role === 'operation',
    );
    expect(
      march
        .filter((row) => !attributesOf(row).invoice)
        .map((row) => [String(row.taxBani), row.documentId, attributesOf(row).cashVat ?? null])
        .sort(),
    ).toEqual([
      ['2100', null, null],
      ['2100', null, null],
      ['6300', null, null],
      ['7980', null, null],
    ]);
    expect(
      march
        .filter((row) => attributesOf(row).invoice)
        .map((row) => String(row.taxBani))
        .sort(),
    ).toEqual(['1100', '4200', '5500']);
    // The payments left as filed: their 4428 lines release no invoice, and their 4426 lines
    // deduct as the lab read them.
    const left = stored.filter(
      (row) => attributesOf(row).role === 'marker' && !attributesOf(row).invoice,
    );
    expect(
      left
        .map((row) => [row.taxPeriod ?? row.taxPoint.slice(0, 7), String(row.deductibleBani)])
        .sort(),
    ).toEqual([
      ['2026-02', '-1100'],
      ['2026-02', '-21000'],
      ['2026-02', '1100'],
      ['2026-02', '21000'],
      ['2026-03', '-1100'],
      ['2026-03', '-4200'],
      ['2026-03', '-5500'],
      ['2026-03', '1100'],
      ['2026-03', '4200'],
      ['2026-03', '5500'],
    ]);
    expect(
      session
        .deferred!.unattributed.map(({ month, cause, effect }) => [month, cause, effect])
        .sort(),
    ).toEqual([
      ['2026-02', 'DEFERRED_INVOICE_MISMATCH', 'deducted'],
      ['2026-03', 'DEFERRED_INVOICE_MISMATCH', 'deferred'],
      ['2026-03', 'DEFERRED_INVOICE_SHARED', 'deducted'],
      ['2026-03', 'DEFERRED_INVOICE_SHARED', 'deferred'],
      ['2026-03', 'DEFERRED_INVOICE_UNKNOWN', 'deferred'],
    ]);
    const text = JSON.stringify(summary);
    for (const value of privateValues) expect(text).not.toContain(value);
  }, 120_000);

  test('with the dump, a header field is put down to the source it comes from and an exempt purchase’s row to its marker without a base', async () => {
    const books = deferredBooks({ exempt: true });
    const own = await replayed(books);
    // SAGA writes its company record into the return it files: the bank and the account padded
    // with spaces, the address as its own text; and the exempt purchase in row 29, which the
    // control sum counts.
    const january = own
      .xml('2026-01')!
      .replace(/ banca="([^"]*)"/, ' banca="$1 "')
      .replace(/ cont="([^"]*)"/, ' cont=" $1 "')
      .replace(/ adresa="[^"]*"/, ' adresa="Str. Exemplului nr. 1, Mun. București"')
      .replace(/ R27_1=/, ' R26_1="100" R27_1=')
      // and rows of zero the engine leaves out, inside the control sum and outside it.
      .replace(/ R32_2=/, ' R30_1="0" R30_2="0" R32_2=')
      .replace(/ totalPlata_A=/, ' nr_fact_emise="0" totalPlata_A=')
      .replace(
        / totalPlata_A="(\d+)"/,
        (_, total: string) => ` totalPlata_A="${Number(total) + 100}"`,
      );
    const filed = readFiledReturns(
      [
        payload('D300', january),
        ...months.slice(1).map((period) => payload('D300', own.xml(period)!)),
      ],
      companyCui,
    );
    const { summary, open } = await replayed(books, { returns: filed });
    const entry = (
      summary.returns.list as {
        period: string;
        differences?: { total: number; byClass: Record<string, number> };
      }[]
    ).find((item) => item.period === '2026-01')!;
    // The zero the engine leaves out stays a zero-omission; the control sum still follows from
    // row 29 alone, the other rows equal as amounts.
    expect(entry.differences).toMatchObject({
      total: 8,
      byClass: { amount: 1, text: 3, cosmetic: 1, 'zero-omission': 3 },
      explainedByRefusal: 0,
      attributed: {
        CONTROL_SUM: 1,
        'FACT_SOURCE:D406_HEADER': 1,
        'FACT_SOURCE:FILED_RETURN': 2,
        MARKER_WITHOUT_BASE: 1,
      },
      unexplained: 3,
    });
    expect(
      open
        .filter((item) => item.scope.startsWith('returns:'))
        .map((item) => [item.locator.field, item.class, item.context?.cause?.reason])
        .sort(),
    ).toEqual([
      ['declaratie300/@R26_1', 'missing-evidence', 'MARKER_WITHOUT_BASE'],
      ['declaratie300/@R30_1', 'comparator', 'ZERO_OMISSION'],
      ['declaratie300/@R30_2', 'comparator', 'ZERO_OMISSION'],
      ['declaratie300/@adresa', 'source-inconsistency', 'FACT_SOURCE:D406_HEADER'],
      ['declaratie300/@banca', 'comparator', 'FACT_SOURCE:FILED_RETURN'],
      ['declaratie300/@cont', 'comparator', 'FACT_SOURCE:FILED_RETURN'],
      ['declaratie300/@nr_fact_emise', 'comparator', 'ZERO_OMISSION'],
      ['declaratie300/@totalPlata_A', 'missing-evidence', 'CONTROL_SUM'],
    ]);
    // February and March are the engine's own.
    for (const period of months.slice(1))
      expect(
        (summary.returns.list as { period: string; differences?: { total: number } }[]).find(
          (item) => item.period === period,
        )!.differences?.total,
      ).toBe(0);
  }, 120_000);

  test('row 30 as SAGA adds it from the D406, its 308302 markers off 26x and its purchases without a VAT code, is put down to the source; a refused note of 4426 against 462 does not reach it', async () => {
    const books = deferredBooks({ exempt: true, uncoded: { month: 1, refusal: true } });
    const own = await replayed(books);
    // The note of 4426 against 462 without a code is refused; the rest posts.
    expect(own.summary.journal.transactions).toMatchObject({
      refused: 1,
      refusedByReason: { 'proposal:TAX_LINE_UNEXPLAINED': 1 },
    });
    // The engine holds no amount in row 30: the markers state no base, the purchase without a
    // code has none.
    expect(rows(own.xml('2026-01')).R26_1 ?? '0').toBe('0');
    // SAGA files 250: F-109's marker (100.00) and F-130 (150.00); not the marker on 2678, nor
    // F-132's 000000 line in a purchase coded 301104.
    const filedWith = (value: number) =>
      readFiledReturns(
        [
          payload(
            'D300',
            own
              .xml('2026-01')!
              .replace(/ R27_1=/, ` R26_1="${value}" R27_1=`)
              .replace(
                / totalPlata_A="(\d+)"/,
                (_, total: string) => ` totalPlata_A="${Number(total) + value}"`,
              ),
          ),
          ...months.slice(1).map((period) => payload('D300', own.xml(period)!)),
        ],
        companyCui,
      );
    const row30 = (open: Awaited<ReturnType<typeof replayed>>['open']) =>
      open
        .filter((item) => item.locator.field === 'declaratie300/@R26_1')
        .map((item) => [item.class, item.context?.cause?.reason ?? null, !!item.context?.refusal]);
    const { open } = await replayed(books, { returns: filedWith(250) });
    expect(row30(open)).toEqual([['source-inconsistency', 'UNCODED_PURCHASE_ROW_30', false]]);
    // The marker on 2678 counted, or the 000000 line of F-132: the rule does not hold. The note
    // of 4426 against 462 reaches only the rows an import's VAT goes to, not row 30.
    for (const value of [300, 280])
      expect(row30((await replayed(books, { returns: filedWith(value) })).open)).toEqual([
        ['unclassified', null, false],
      ]);
  }, 120_000);

  test('without a dump the replay is unchanged: the same summary, and deferred VAT still stops D300', async () => {
    // An existing fixture: a dump holding no invoice changes nothing but its own section.
    const filings: CompanyFiling[] = returnFilings();
    const run = async (saga?: string) => {
      const root = await scratch();
      const engine = join(root, 'engine');
      await mkdir(engine);
      return replayReturns({
        alias: 'synthetic',
        filings,
        mapping: replayBooksMapping(filings),
        returns: readFiledReturns(
          [d300Payload(filedD300(1)), d394Payload(filedD394(1))],
          companyCui,
        ),
        forms: ['D300', 'D394'],
        ...(saga ? { saga } : {}),
        open: (clock) =>
          openReplayEngine(engine, { secret, seed: 'test', clock, register: defaultRegister() }),
        store: new DifferenceStore(join(root, '.private'), 'synthetic', 'replay'),
        causes: await loadCauses(),
      });
    };
    const without = await run();
    const withDump = await run(await emptyDump());
    const text = JSON.stringify(without.summary);
    const dumpOnly = [
      'deferredVat',
      'deferredInvoice',
      'attributed',
      'rows',
      'saftCodeRows',
      'deferredOpen',
      'textUnattributed',
      'unclassifiedPaths',
    ];
    for (const key of [...dumpOnly, 'DEFERRED_INVOICE']) expect(text).not.toContain(`"${key}"`);
    const strip = (value: unknown): unknown =>
      JSON.parse(JSON.stringify(value), (key, item: unknown) =>
        dumpOnly.includes(key) ? undefined : item,
      );
    expect(JSON.stringify(strip(withDump.summary))).toBe(text);

    // Without the dump, deferred VAT has no invoice and stops D300 as before.
    const books = deferredBooks();
    const { summary } = await replayed(books, { saga: false });
    expect(JSON.stringify(summary)).not.toContain('deferredVat');
    expect(summary.returns.byForm.D300).toMatchObject({
      blocked: { ENGINE_PROBLEMS: 3 },
      blockedCodes: { D300_DEFERRED: 3 },
    });
  }, 120_000);

  test('a release left unlinked names the entries its month deducts beyond R27 and explains the later B and B1 it leaves; a row difference is put down to its transactions', async () => {
    const own = await replayed(deferredBooks());
    const filed = readFiledReturns(
      months.map((period) => payload('D300', own.xml(period)!)),
      companyCui,
    );
    // February's payment of F-101 states a TVAINC its 4428 lines do not hold: the release stays
    // as filed, and its 4426 markers deduct VAT the period does not hold.
    const { summary } = await replayed(deferredBooks({ releaseMismatch: true }), {
      returns: filed,
    });
    type Listed = {
      period: string;
      blocked?: { reason: string; codes: string[] };
      deducted?: unknown;
      differences?: { attributed?: Record<string, number>; unexplained: number };
    };
    const list = summary.returns.list as Listed[];
    const february = list.find((item) => item.period === '2026-02')!;
    expect(february).toMatchObject({
      blocked: { reason: 'DEFERRED_INVOICE', codes: ['D300_DEDUCTED'] },
      deducted: {
        excess: 'entries',
        entries: [
          {
            code: 'S-11',
            taxCode: '301306',
            kind: 'marker',
            reason: 'deductibleAboveVat',
            entries: 1,
          },
          {
            code: 'S-21',
            taxCode: '301305',
            kind: 'marker',
            reason: 'deductibleAboveVat',
            entries: 1,
          },
        ],
      },
    });
    // In March the engine still holds F-101 deferred, which SAGA released: B and B1 above the
    // filed, each put down to the release left unlinked.
    expect(list.find((item) => item.period === '2026-03')!.differences).toMatchObject({
      attributed: { 'RELEASE_UNLINKED:DEFERRED_INVOICE_MISMATCH': 4 },
      unexplained: 0,
    });

    // A filed row 24 the payments do not add up to: each transaction's share is the engine's,
    // and the row is left unexplained, never put down by tolerance.
    const altered = readFiledReturns(
      months.map((period) =>
        payload(
          'D300',
          period === '2026-02'
            ? own
                .xml(period)!
                .replace(/ R22_2="(\d+)"/, (_, value: string) => ` R22_2="${Number(value) + 10}"`)
            : own.xml(period)!,
        ),
      ),
      companyCui,
    );
    const rowRun = await replayed(deferredBooks(), { returns: altered });
    const rowEntry = (rowRun.summary.returns.list as (Listed & { rows?: unknown })[]).find(
      (item) => item.period === '2026-02',
    )!;
    // February's payment of F-101 is row 24's one transaction on each side (F-102's booking, the
    // other 301305, defers: exigible in no period, it holds no share); every share is the same,
    // so no TaxCode has one side alone.
    expect(rowEntry.rows).toEqual({
      R22_2: {
        exact: { engine: true, filed: false },
        codes: { '301305': 1 },
        sides: { engine: { '301305': 1 }, filed: { '301305': 1 } },
        transactions: {},
      },
    });
    expect(rowEntry.differences).toMatchObject({ attributed: {}, unexplained: 1 });
    // What stays unclassified is named by kind, return and element, without its values.
    expect(rowRun.summary.differences).toMatchObject({
      unclassifiedPaths: { 'return-amount return:D300 declaratie300/@R22_2': 1 },
    });
    for (const run of [summary, rowRun.summary]) {
      const text = JSON.stringify(run);
      for (const value of privateValues) expect(text).not.toContain(value);
    }
  }, 120_000);

  test('the carried opening explains B1 only for the invoices whose tax point falls in its six months', async () => {
    // F-099 from August 2025: in B, and in January's B1, which reaches back to August, but before
    // February's, which reaches back to September.
    const profile = (books: ReplayBooks) => statedProfile(books, '2025-08-01');
    const explained = await replayed(
      deferredBooks({ opening: 'explained', openingInvoiceDate: '2025-08-20' }),
      { before: profile },
    );
    expect(explained.summary.journal.opening).toMatchObject({ deferredVat: { carry: 'posted' } });
    // The filed February states 500 more in B1 than the books hold.
    const filed = readFiledReturns(
      months.map((period) =>
        payload(
          'D300',
          period === '2026-02'
            ? explained
                .xml(period)!
                .replace(
                  / valoare_b1="(\d+)"/,
                  (_, value: string) => ` valoare_b1="${Number(value) + 500}"`,
                )
            : explained.xml(period)!,
        ),
      ),
      companyCui,
    );
    const { open, summary, result } = await replayed(
      deferredBooks({ opening: 'unexplained', openingInvoiceDate: '2025-08-20' }),
      { before: profile, returns: filed },
    );
    // February's B1 has no cause: the invoices deferred at its end on each side. F-102 is open on
    // both; F-099, booked before the opening and carried as a balance, only in SAGA.
    expect(
      (summary.returns.list as { period: string; deferredOpen?: unknown }[]).map((item) => [
        item.period,
        item.deferredOpen ?? null,
      ]),
    ).toEqual([
      ['2026-01', null],
      [
        '2026-02',
        {
          purchase: {
            engine: 1,
            filed: 2,
            both: 1,
            engineOnly: 0,
            filedOnly: 1,
            filedOnlyBeforeOpening: 1,
            unknown: 0,
            stornoNetted: 0,
            carriedOpen: 1,
          },
        },
      ],
      ['2026-03', null],
    ]);
    // SAGA's key of the invoice in the manifest only.
    expect(
      (result.manifest.returns as { period: string; transactions?: unknown }[]).find(
        (item) => item.period === '2026-02',
      )!.transactions,
    ).toEqual({ deferredOpen: { purchase: { engineOnly: [], filedOnly: ['purchase:99'] } } });
    expect(JSON.stringify(summary)).not.toContain('purchase:99');
    expect(
      open
        .filter(
          (item) =>
            item.scope.startsWith('returns:') && ['2026-01', '2026-02'].includes(item.period),
        )
        .map((item) => [
          item.period,
          item.locator.field?.replace('declaratie300/@', ''),
          item.context?.cause?.reason ?? null,
        ])
        .sort(),
    ).toEqual([
      ['2026-01', 'tva_b', 'OPENING_DEFERRED_CARRIED'],
      ['2026-01', 'tva_b1', 'OPENING_DEFERRED_CARRIED'],
      ['2026-01', 'valoare_b', 'OPENING_DEFERRED_CARRIED'],
      ['2026-01', 'valoare_b1', 'OPENING_DEFERRED_CARRIED'],
      ['2026-02', 'tva_b', 'OPENING_DEFERRED_CARRIED'],
      ['2026-02', 'valoare_b', 'OPENING_DEFERRED_CARRIED'],
      ['2026-02', 'valoare_b1', null],
    ]);
  }, 120_000);

  test('an import whose VAT a customs agent paid at customs deducts on 4426 the VAT it books, its base left to the marker', async () => {
    const books = deferredBooks({ imports: true });
    const own = await replayed(books);
    // February deducts 210.00 and 11.00 released, 84.00 and 220.50 paid at customs: row 24 holds
    // the import VAT as its own, and R28 is R27.
    expect(rows(own.xml('2026-02'))).toMatchObject({
      R22_1: '1000',
      R22_2: '515',
      R23_2: '11',
      R27_2: '526',
      R28_2: '526',
    });
    expect(own.summary.returns.byForm.D300).toMatchObject({ compared: 3, blocked: {} });
    // The two imports' entries: IMP-21, chargeable and deducted in February, without a base.
    const replay = await replayedEntries(books);
    const imported = replay.rows.filter((row) => row.code === 'IMP-21');
    expect(
      imported.map((row) => [
        row.direction,
        row.baseBani,
        row.taxBani,
        row.deductibleBani,
        row.taxPeriod,
        attributesOf(row).saftTaxCode,
        attributesOf(row).role,
      ]),
    ).toEqual([
      ['input', 0n, 8400n, 8400n, '2026-02', '301204', 'marker'],
      ['input', 0n, 22050n, 22050n, '2026-02', '301204', 'marker'],
    ]);

    // SAGA files row 24 with the imports' base (400.00 and 1,050.00): the base column is the
    // marker's, the totals and the control sum follow from it.
    const february = own
      .xml('2026-02')!
      .replace(/ R22_1="(\d+)"/, (_, value: string) => ` R22_1="${Number(value) + 1450}"`)
      .replace(/ R27_1="(\d+)"/, (_, value: string) => ` R27_1="${Number(value) + 1450}"`)
      .replace(
        / totalPlata_A="(\d+)"/,
        (_, value: string) => ` totalPlata_A="${Number(value) + 2900}"`,
      );
    const filed = readFiledReturns(
      months.map((period) => payload('D300', period === '2026-02' ? february : own.xml(period)!)),
      companyCui,
    );
    const { summary, open } = await replayed(books, { returns: filed });
    expect(
      open
        .filter((item) => item.scope.startsWith('returns:'))
        .map((item) => [item.locator.field, item.class, item.context?.cause?.reason])
        .sort(),
    ).toEqual([
      ['declaratie300/@R22_1', 'missing-evidence', 'MARKER_WITHOUT_BASE'],
      ['declaratie300/@R27_1', 'missing-evidence', 'ROW_TOTAL'],
      ['declaratie300/@totalPlata_A', 'missing-evidence', 'CONTROL_SUM'],
    ]);
    expect(summary.differences).toMatchObject({
      byClass: { unclassified: 0, 'missing-evidence': 3 },
      unclassifiedPaths: {},
    });
    const text = JSON.stringify(summary);
    for (const value of privateValues) expect(text).not.toContain(value);

    // The same books with 4428 kept as an analytic, which the D406 writes as 4428 followed by
    // digits: the account mapping takes it to 4428 by its standard account, so the releases'
    // VAT is still read off their 4428 lines (their bases unstated, at the engine's) and row
    // 24's base is still the markers'.
    const analytic = deferredBooks({ imports: true, deferredAnalytic: true });
    expect(
      analytic.filings[1]!.filed.masterFiles.accounts.filter((item) => item.id?.startsWith('4428')),
    ).toMatchObject([{ id: '442801', standard: '4428' }]);
    const spelled = await replayed(analytic, { returns: filed });
    for (const period of months) expect(rows(spelled.xml(period))).toEqual(rows(own.xml(period)));
    expect(
      spelled.open
        .filter((item) => item.scope.startsWith('returns:'))
        .map((item) => [item.locator.field, item.class, item.context?.cause?.reason])
        .sort(),
    ).toEqual([
      ['declaratie300/@R22_1', 'missing-evidence', 'MARKER_WITHOUT_BASE'],
      ['declaratie300/@R27_1', 'missing-evidence', 'ROW_TOTAL'],
      ['declaratie300/@totalPlata_A', 'missing-evidence', 'CONTROL_SUM'],
    ]);
  }, 120_000);

  test('a rate row holding releases of VAT on collection, rounded in two parts, is the accountant’s choice; R28 follows R27, and a control sum over causes of several classes follows them', async () => {
    const books = deferredBooks({ roundingSplit: true, uncoded: { month: 2, refusal: false } });
    const own = await replayed(books);
    // February's row 24 VAT: 210.00 + 63.29 + 105.47 released + 42.00 (F-132) = 420.76, which
    // rounds to 421; rounded apart, 315.29 and 105.47 give 315 + 105 = 420.
    expect(rows(own.xml('2026-02'))).toMatchObject({ R22_2: '421', R27_2: '432', R28_2: '432' });
    const filedWith = (changes: Record<string, number>) =>
      readFiledReturns(
        months.map((period) =>
          payload(
            'D300',
            period === '2026-02' ? filedFrom(own.xml(period)!, period, changes) : own.xml(period)!,
          ),
        ),
        companyCui,
      );
    const february = (open: Awaited<ReturnType<typeof replayed>>['open']) =>
      open
        .filter((item) => item.scope.startsWith('returns:') && item.period === '2026-02')
        .map((item) => [
          item.locator.field?.replace('declaratie300/@', ''),
          item.class,
          item.context?.cause?.reason ?? null,
        ])
        .sort((a, b) => order(String(a[0]), String(b[0])));
    // SAGA files row 24 rounded in two parts, row 30 with F-130 (150.00), and R28 as R27.
    const { open, summary } = await replayed(books, {
      returns: filedWith({ R22_2: 420, R26_1: 150, R28_2: 431 }),
    });
    expect(february(open)).toEqual([
      ['R22_2', 'accountant-choice', 'ROUNDING_SPLIT:CASH_VAT'],
      ['R26_1', 'source-inconsistency', 'UNCODED_PURCHASE_ROW_30'],
      ['R27_2', 'accountant-choice', 'ROW_TOTAL'],
      ['R28_2', 'accountant-choice', 'FOLLOWS_R27_2'],
      ['R32_2', 'accountant-choice', 'ROW_TOTAL'],
      ['R33_2', 'accountant-choice', 'ROW_TOTAL'],
      ['R40_2', 'accountant-choice', 'ROW_TOTAL'],
      ['R42_2', 'accountant-choice', 'ROW_TOTAL'],
      ['totalPlata_A', 'comparator', 'CONTROL_SUM'],
    ]);
    // The control sum follows rows of two classes: the comparator's, each row's cause listed.
    expect(
      open.find((item) => item.locator.field === 'declaratie300/@totalPlata_A')?.context?.cause,
    ).toEqual({
      class: 'comparator',
      reason: 'CONTROL_SUM',
      inputs: [
        { element: 'R22_2', class: 'accountant-choice', reason: 'ROUNDING_SPLIT:CASH_VAT' },
        { element: 'R26_1', class: 'source-inconsistency', reason: 'UNCODED_PURCHASE_ROW_30' },
        { element: 'R28_2', class: 'accountant-choice', reason: 'FOLLOWS_R27_2' },
      ],
    });
    expect(summary.differences).toMatchObject({ byClass: { unclassified: 0 } });
    // Two lei off: neither rounding gives it, and nothing that follows from row 24 is attributed;
    // row 30 keeps its cause.
    const off = await replayed(books, {
      returns: filedWith({ R22_2: 419, R26_1: 150, R28_2: 430 }),
    });
    expect(february(off.open).filter(([, kind]) => kind !== 'unclassified')).toEqual([
      ['R26_1', 'source-inconsistency', 'UNCODED_PURCHASE_ROW_30'],
    ]);
    // R28 differing from R27 otherwise on the filed side than on the engine's does not follow it.
    const apart = await replayed(books, {
      returns: filedWith({ R22_2: 420, R26_1: 150, R28_2: 430 }),
    });
    expect(february(apart.open).find(([element]) => element === 'R28_2')).toEqual([
      'R28_2',
      'unclassified',
      null,
    ]);
    expect(february(apart.open).find(([element]) => element === 'R27_2')).toEqual([
      'R27_2',
      'accountant-choice',
      'ROW_TOTAL',
    ]);
  }, 120_000);

  test('a refused note of 4426 against 462 with no VAT code is added to the import row as the filing adds it: its VAT, and its base at the import’s rate', async () => {
    const books = deferredBooks({ imports: true, taxLineReversal: true });
    const own = await replayed(books);
    expect(own.summary.journal.transactions).toMatchObject({
      refused: 1,
      refusedByReason: { 'proposal:TAX_LINE_UNEXPLAINED': 1 },
    });
    // The engine leaves the reversal out: row 24 as without it.
    expect(rows(own.xml('2026-02'))).toMatchObject({ R22_1: '1000', R22_2: '515', R28_2: '526' });
    const filedWith = (changes: Record<string, number>) =>
      readFiledReturns(
        months.map((period) =>
          payload(
            'D300',
            period === '2026-02' ? filedFrom(own.xml(period)!, period, changes) : own.xml(period)!,
          ),
        ),
        companyCui,
      );
    const february = (open: Awaited<ReturnType<typeof replayed>>['open']) =>
      open
        .filter((item) => item.scope.startsWith('returns:') && item.period === '2026-02')
        .map((item) => [
          item.locator.field?.replace('declaratie300/@', ''),
          item.class,
          item.context?.cause?.reason ?? null,
          !!item.context?.refusal,
        ])
        .sort((a, b) => order(String(a[0]), String(b[0])));
    // SAGA adds the reversal to row 24: 514.50 - 20.00 = 494.50, filed 495; its base at 21%,
    // -95.24, beside the markers' 1,450.00: 1,000.00 + 1,450.00 - 95.24 = 2,354.76, filed 2,355.
    const { open } = await replayed(books, {
      returns: filedWith({ R22_1: 2355, R22_2: 495, R28_2: 506 }),
    });
    expect(february(open)).toEqual([
      ['R22_1', 'unsupported', 'REFUSED:TAX_LINE_UNEXPLAINED', false],
      ['R22_2', 'unsupported', 'REFUSED:TAX_LINE_UNEXPLAINED', false],
      ['R27_1', 'unsupported', 'ROW_TOTAL', false],
      ['R27_2', 'unsupported', 'ROW_TOTAL', false],
      ['R28_2', 'unsupported', 'FOLLOWS_R27_2', false],
      ['R32_2', 'unsupported', 'ROW_TOTAL', false],
      ['R33_2', 'unsupported', 'ROW_TOTAL', false],
      ['R40_2', 'unsupported', 'ROW_TOTAL', false],
      ['R42_2', 'unsupported', 'ROW_TOTAL', false],
      ['totalPlata_A', 'unsupported', 'CONTROL_SUM', false],
    ]);
    // A leu off in the VAT: the rebuilt row does not give it, the refusal stays the row's, and
    // only the base column is the reversal's.
    const off = await replayed(books, {
      returns: filedWith({ R22_1: 2355, R22_2: 494, R28_2: 505 }),
    });
    expect(february(off.open).filter(([element]) => String(element).startsWith('R22'))).toEqual([
      ['R22_1', 'unsupported', 'REFUSED:TAX_LINE_UNEXPLAINED', false],
      ['R22_2', 'unclassified', null, true],
    ]);
  }, 120_000);

  test('a filing that puts on row 5 the service its SAF-T code puts on row 7: rows 5 and 7, their subsets and mirrors are put down to the filed row, exactly, the transactions kept in the manifest', async () => {
    const filings = returnFilings();
    const own = await returnsWithDump(
      filings,
      readFiledReturns([d300Payload(filedD300(2))], companyCui),
    );
    // February's service bought in the Union (300704) is on row 7 and its mirror 22.
    const february = own.xml('2026-02')!;
    expect(
      Object.keys(rows(february))
        .filter((name) => /^R(5|7|18|20)_/.test(name))
        .sort(order),
    ).toEqual(
      ['R7_1', 'R7_2', 'R7_1_1', 'R7_1_2', 'R20_1', 'R20_2', 'R20_1_1', 'R20_1_2'].sort(order),
    );
    // The filing has it on row 5 and its mirror 20, as goods.
    const asGoods = (xml: string) =>
      xml.replace(
        / R(7|20)_([12])(_[12])?="/g,
        (_, row: string, column: string, subset: string | undefined) =>
          ` R${row === '7' ? '5' : '18'}_${column}${subset ?? ''}="`,
      );
    type Entry = { period: string; saftCodeRows?: unknown; rows?: unknown };
    const moved = await returnsWithDump(
      filings,
      readFiledReturns([payload('D300', asGoods(february))], companyCui),
    );
    const entry = (moved.summary.returns.list as Entry[]).find(
      (item) => item.period === '2026-02',
    )!;
    expect(entry.saftCodeRows).toEqual({
      exact: true,
      cause: 'FILED_ROW_DIFFERS_FROM_SAFT_CODE',
      transactions: 1,
      moved: 1,
      combined: true,
    });
    expect(
      moved.open
        .map((item) => [
          item.locator.field?.replace('declaratie300/@', '') ?? '',
          item.class,
          item.context?.cause?.reason,
        ])
        .sort(([a], [b]) => order(a!, b!)),
    ).toEqual(
      [
        ...['R5_1', 'R5_2', 'R5_1_1', 'R5_1_2', 'R7_1', 'R7_2', 'R7_1_1', 'R7_1_2'],
        ...['R18_1', 'R18_2', 'R18_1_1', 'R18_1_2', 'R20_1', 'R20_2', 'R20_1_1', 'R20_1_2'],
      ]
        .sort(order)
        .map((name) => [name, 'source-inconsistency', 'FILED_ROW_DIFFERS_FROM_SAFT_CODE']),
    );
    // The transaction whose code points to row 7, which the filing moved to row 5 whole, by its
    // TransactionID in the manifest only.
    const recorded = (
      moved.result.manifest.returns as { period: string; transactions?: unknown }[]
    ).find((item) => item.period === '2026-02')!;
    expect(recorded.transactions).toEqual({
      saftCodeRows: { transactions: ['T8'], moved: ['T8'] },
    });
    expect(JSON.stringify(moved.summary)).not.toContain('"T8"');

    // One leu more on row 5's VAT: the rows added together still round so, but no move gives it,
    // and nothing is put down to it.
    const off = await returnsWithDump(
      filings,
      readFiledReturns(
        [
          payload(
            'D300',
            asGoods(february).replace(
              / R5_2="(\d+)"/,
              (_, value: string) => ` R5_2="${Number(value) + 1}"`,
            ),
          ),
        ],
        companyCui,
      ),
    );
    expect(
      (off.summary.returns.list as Entry[]).find((item) => item.period === '2026-02')!.saftCodeRows,
    ).toEqual({ exact: false, transactions: 1, combined: true });
    expect(
      off.open.filter((item) => item.context?.cause?.reason === 'FILED_ROW_DIFFERS_FROM_SAFT_CODE'),
    ).toEqual([]);

    // The service kept on row 7, but 7 lei of base and 1 of VAT (and their mirrors) moved to
    // row 5: the rows added together are the engine's, yet no set of transactions is 7 lei, and
    // nothing is put down to it.
    let seven = february;
    for (const [from, to, by] of [
      ['R7_1', 'R5_1', 7],
      ['R7_2', 'R5_2', 1],
      ['R7_1_1', 'R5_1_1', 7],
      ['R7_1_2', 'R5_1_2', 1],
      ['R20_1', 'R18_1', 7],
      ['R20_2', 'R18_2', 1],
      ['R20_1_1', 'R18_1_1', 7],
      ['R20_1_2', 'R18_1_2', 1],
    ] as const)
      seven = bump(seven, from, -by).replace(` ${from}=`, ` ${to}="${by}" ${from}=`);
    const partial = await returnsWithDump(
      filings,
      readFiledReturns([payload('D300', seven)], companyCui),
    );
    expect(
      (partial.summary.returns.list as Entry[]).find((item) => item.period === '2026-02')!
        .saftCodeRows,
    ).toEqual({ exact: false, transactions: 1, combined: true });
    expect(partial.open.map((item) => item.context?.cause?.reason ?? null)).toEqual(
      partial.open.map(() => null),
    );
    // A leu moved between rows 20 and 22 alone: rows 20 and 22 no longer repeat rows 5 and 7 as
    // the move gives them, no move fits, and nothing is put down to them.
    const mirror = await returnsWithDump(
      filings,
      readFiledReturns(
        [
          payload(
            'D300',
            bump(asGoods(february), 'R18_1', 1).replace(' R18_1=', ' R20_1="-1" R18_1='),
          ),
        ],
        companyCui,
      ),
    );
    expect(
      (mirror.summary.returns.list as Entry[]).find((item) => item.period === '2026-02')!
        .saftCodeRows,
    ).toEqual({ exact: false, transactions: 1, combined: true });
    expect(
      mirror.open.filter(
        (item) => item.context?.cause?.reason === 'FILED_ROW_DIFFERS_FROM_SAFT_CODE',
      ),
    ).toEqual([]);

    // March's service moved alike, in a month with a sale the journal refused on a code without a
    // reading, which may touch any row: the rows are the refusal's to explain, not the rule's.
    const unread = returnFilings({ unread: true });
    const marchOwn = await returnsWithDump(
      unread,
      readFiledReturns([d300Payload(filedD300(3))], companyCui),
    );
    const march = await returnsWithDump(
      unread,
      readFiledReturns([payload('D300', asGoods(marchOwn.xml('2026-03')!))], companyCui),
    );
    expect(
      (march.summary.returns.list as Entry[]).find((item) => item.period === '2026-03')!
        .saftCodeRows,
    ).toMatchObject({ exact: true, cause: 'FILED_ROW_DIFFERS_FROM_SAFT_CODE' });
    const refused = march.open.filter((item) => /@R(5|7|18|20)_/.test(item.locator.field ?? ''));
    expect(refused.length).toBe(16);
    for (const item of refused) {
      expect(item.context?.cause).toBeUndefined();
      expect(item.context?.refusal?.code).toBe('TAX_CODE_UNREAD');
    }
  }, 120_000);

  test('a filing that splits rows 5 and 7 by three services, which no single one or pair makes up: the rows, their subsets and mirrors are its own split, no transaction named', async () => {
    // March's service (617.00 + 129.57) and three more bought in the Union (300704, row 7).
    const services = [
      { base: '61.37', tax: '12.89' },
      { base: '88.22', tax: '18.53' },
      { base: '112.90', tax: '23.71' },
    ];
    const filings = returnFilings({ services });
    const own = await returnsWithDump(
      filings,
      readFiledReturns([d300Payload(filedD300(3))], companyCui),
    );
    const march = own.xml('2026-03')!;
    expect(rows(march)).toMatchObject({ R7_1: '879', R7_2: '185', R20_1: '879', R20_2: '185' });
    // The filing has the three on row 5 and its mirror 20: 262.49 + 55.13, so 262 and 55, and
    // 617 and 130 on rows 7 and 22.
    let split = march;
    for (const [seven, five, by] of [
      ['R7_1', 'R5_1', 262],
      ['R7_2', 'R5_2', 55],
      ['R7_1_1', 'R5_1_1', 262],
      ['R7_1_2', 'R5_1_2', 55],
      ['R20_1', 'R18_1', 262],
      ['R20_2', 'R18_2', 55],
      ['R20_1_1', 'R18_1_1', 262],
      ['R20_1_2', 'R18_1_2', 55],
    ] as const)
      split = bump(split, seven, -by).replace(` ${seven}=`, ` ${five}="${by}" ${seven}=`);
    expect(rows(split)).toMatchObject({ R5_1: '262', R5_2: '55', R7_1: '617', R7_2: '130' });
    const filed = await returnsWithDump(
      filings,
      readFiledReturns([payload('D300', split)], companyCui),
    );
    type Entry = { period: string; saftCodeRows?: unknown };
    expect(
      (filed.summary.returns.list as Entry[]).find((item) => item.period === '2026-03')!
        .saftCodeRows,
    ).toEqual({
      exact: true,
      cause: 'FILED_ROWS_5_7_SPLIT',
      transactions: 4,
      combined: true,
      split: { size: 3, fitting: 1 },
    });
    const open = filed.open
      .filter((item) => item.period === '2026-03')
      .map((item) => [
        item.locator.field?.replace('declaratie300/@', '') ?? '',
        item.class,
        item.context?.cause?.reason,
        item.context?.cause?.sets,
      ])
      .sort(([a], [b]) => order(String(a), String(b)));
    const sets = { size: 3, fitting: 1 };
    expect(open).toEqual(
      [
        ...['R5_1', 'R5_2', 'R5_1_1', 'R5_1_2', 'R7_1', 'R7_2', 'R7_1_1', 'R7_1_2'],
        ...['R18_1', 'R18_2', 'R18_1_1', 'R18_1_2', 'R20_1', 'R20_2', 'R20_1_1', 'R20_1_2'],
      ]
        .sort(order)
        .map((name) => [name, 'source-inconsistency', 'FILED_ROWS_5_7_SPLIT', sets]),
    );
    // No transaction is named: the manifest keeps the candidates only.
    const recorded = (
      filed.result.manifest.returns as { period: string; transactions?: unknown }[]
    ).find((item) => item.period === '2026-03')!;
    expect(recorded.transactions).toEqual({
      saftCodeRows: { transactions: ['T10', 'T20', 'T21', 'T22'] },
    });
  }, 120_000);

  test('a return ANAF’s validator finds only warnings in passes, its warnings listed; one with an error fails', async () => {
    const validator: DeclarationValidator = {
      id: 'validator sintetic',
      validate: (_kind, xml) =>
        Promise.resolve(
          new TextDecoder().decode(xml).includes(' luna="1"')
            ? { ok: false, messages: dukLines.r84 }
            : { ok: false, messages: dukLines.r26 },
        ),
      pdf: () => Promise.resolve({ ok: false, messages: [] }),
    };
    const { summary, open } = await returnsWithDump(
      returnFilings(),
      readFiledReturns([d300Payload(filedD300(1)), d300Payload(filedD300(3))], companyCui),
      validator,
    );
    type Entry = { period: string; validation?: string; validationCounts?: unknown };
    const list = summary.returns.list as Entry[];
    expect(
      list.map(({ period, validation, validationCounts }) => [
        period,
        validation,
        validationCounts,
      ]),
    ).toEqual([
      ['2026-01', 'passed', { errors: 0, warnings: 1, rules: { R84: 1 } }],
      ['2026-03', 'failed', { errors: 1, warnings: 0, rules: { R26: 1 } }],
    ]);
    expect(summary.returns.byForm.D300).toMatchObject({
      validation: { passed: 1, failed: 1, absent: 0 },
      validationRules: { R26: 1, R84: 1 },
    });
    expect(
      open.filter((item) => item.kind === 'return-validation').map((item) => item.period),
    ).toEqual(['2026-03']);
  }, 120_000);

  test('with the dump, a header field the engine takes from the filed return or the D406 header is put down to it in a month with a refused transaction, which still explains the rows', async () => {
    const filings = returnFilings({ unread: true });
    const own = await returnsWithDump(
      filings,
      readFiledReturns([d300Payload(filedD300(3))], companyCui),
    );
    const march = own
      .xml('2026-03')!
      .replace(/ cont="([^"]*)"/, ' cont=" $1 "')
      .replace(/ adresa="[^"]*"/, ' adresa="Str. Exemplului nr. 1, Mun. București"')
      .replace(/ R27_1=/, ' R26_1="100" R27_1=')
      .replace(
        / totalPlata_A="(\d+)"/,
        (_, total: string) => ` totalPlata_A="${Number(total) + 100}"`,
      );
    const { summary, open } = await returnsWithDump(
      filings,
      readFiledReturns([payload('D300', march)], companyCui),
    );
    expect(summary.refusedTransactions).toBe(1);
    expect(
      open
        .map((item) => [
          item.locator.field?.replace('declaratie300/@', ''),
          item.class,
          item.context?.cause?.reason ?? null,
          item.context?.refusal?.code ?? null,
        ])
        .sort(),
    ).toEqual([
      ['R26_1', 'unclassified', null, 'TAX_CODE_UNREAD'],
      ['adresa', 'source-inconsistency', 'FACT_SOURCE:D406_HEADER', null],
      ['cont', 'comparator', 'FACT_SOURCE:FILED_RETURN', null],
      ['totalPlata_A', 'unclassified', null, 'TAX_CODE_UNREAD'],
    ]);
    const entry = (
      summary.returns.list as {
        period: string;
        differences?: { explainedByRefusal: number };
        textUnattributed?: unknown;
      }[]
    ).find((item) => item.period === '2026-03')!;
    expect(entry.differences?.explainedByRefusal).toBe(2);
    // Why the row stays without a cause, without its value.
    expect(entry.textUnattributed).toEqual({ R26_1: 'REFUSALS' });
  }, 120_000);

  test('a row put down to its transactions keeps their classes by count in the summary, their TransactionIDs in the manifest only', async () => {
    const own = await replayed(deferredBooks());
    const linked = (change?: (xml: string) => string) =>
      readFiledReturns(
        months.map((period) =>
          payload(
            'D300',
            period === '2026-02' && change ? change(own.xml(period)!) : own.xml(period)!,
          ),
        ),
        companyCui,
      );
    // Without the lab's readings of its 4426 lines, February's payment of F-101 is refused: the
    // engine deducts none of its VAT, which the filing has on row 24, exactly that much more.
    const run = await replayed(deferredBooks({ releaseMismatch: true }), {
      returns: linked(),
      unread: true,
    });
    type Listed = { period: string; status: string; rows?: Record<string, unknown> };
    const february = (run.summary.returns.list as Listed[]).find(
      (item) => item.period === '2026-02',
    )!;
    expect(february.status).toBe('compared');
    expect(february.rows?.R22_2).toEqual({
      exact: { engine: true, filed: true },
      codes: { '301305': 1 },
      sides: { engine: {}, filed: { '301305': 1 } },
      transactions: { refused: 1 },
    });
    expect(causesOf(run.open, '2026-02')).toContainEqual(['R22_2', 'ROW:refused']);
    const manifest = (
      run.result.manifest.returns as { period: string; transactions?: { rows?: unknown } }[]
    ).find((item) => item.period === '2026-02')!;
    expect(manifest.transactions?.rows).toMatchObject({
      R22_2: { byClass: { refused: ['301'] }, unstated: [] },
    });
    // The summary keeps counts and codes only: no TransactionID of any row.
    const text = JSON.stringify(run.summary);
    expect(text).not.toContain('"301"');
    for (const value of privateValues) expect(text).not.toContain(value);

    // On the linked books a leu more on row 24's base: the release states no base, so the row is
    // not exact on the filed side; the summary counts it, the manifest names it.
    const base = await replayed(deferredBooks(), {
      returns: linked((xml) => bump(xml, 'R22_1', 1)),
    });
    const listed = (base.summary.returns.list as Listed[]).find(
      (item) => item.period === '2026-02',
    )!;
    expect(listed.rows?.R22_1).toMatchObject({
      exact: { engine: true, filed: false },
      transactions: {},
      unstated: 1,
    });
    expect(
      (
        base.result.manifest.returns as { period: string; transactions?: { rows?: unknown } }[]
      ).find((item) => item.period === '2026-02')!.transactions?.rows,
    ).toMatchObject({ R22_1: { unstated: ['301'] } });
    expect(JSON.stringify(base.summary)).not.toContain('"301"');
  }, 120_000);

  test('the carried opening and an unlinked release explain rows A to B1 only for exactly what they defer', async () => {
    // January's filed B states 50 more VAT and 300 more base than the books carried by invoice:
    // the opening's 4428 explains 40 of VAT, not 50, and no base at all.
    const explained = await replayed(deferredBooks({ opening: 'explained' }), {
      before: statedProfile,
    });
    const opening = await replayed(deferredBooks({ opening: 'unexplained' }), {
      before: statedProfile,
      returns: readFiledReturns(
        months.map((period) =>
          payload(
            'D300',
            period === '2026-01'
              ? bump(bump(explained.xml(period)!, 'tva_b', 50), 'valoare_b', 300)
              : explained.xml(period)!,
          ),
        ),
        companyCui,
      ),
    });
    const january = causesOf(opening.open, '2026-01');
    expect(january).toContainEqual(['tva_b', null]);
    expect(january).toContainEqual(['valoare_b', null]);

    // March's filed B with 63 less VAT and 300 less base than the books: the release left
    // unlinked takes 221 and 1,100, not that; and a release of February explains no January.
    const own = await replayed(deferredBooks());
    const filed = (period: string, change: (xml: string) => string) =>
      readFiledReturns(
        months.map((month) =>
          payload('D300', month === period ? change(own.xml(month)!) : own.xml(month)!),
        ),
        companyCui,
      );
    const release = await replayed(deferredBooks({ releaseMismatch: true }), {
      returns: filed('2026-03', (xml) => bump(bump(xml, 'tva_b', -63), 'valoare_b', -300)),
    });
    const march = causesOf(release.open, '2026-03');
    expect(march).toContainEqual(['tva_b', null]);
    expect(march).toContainEqual(['valoare_b', null]);
    expect(march).toContainEqual(['tva_b1', 'RELEASE_UNLINKED:DEFERRED_INVOICE_MISMATCH']);
    const before = await replayed(deferredBooks({ releaseMismatch: true }), {
      returns: filed('2026-01', (xml) => bump(bump(xml, 'tva_b', -221), 'valoare_b', -1100)),
    });
    expect(causesOf(before.open, '2026-01')).toEqual([
      ['tva_b', null],
      ['valoare_b', null],
    ]);
  }, 120_000);

  test('the markers without a base explain a base row only for exactly their bases, in their months and column', async () => {
    const books = deferredBooks({ imports: true });
    const own = await replayed(books);
    const run = async (period: string, change: (xml: string) => string) => {
      const filed = readFiledReturns(
        months.map((month) =>
          payload('D300', month === period ? change(own.xml(month)!) : own.xml(month)!),
        ),
        companyCui,
      );
      return causesOf((await replayed(books, { returns: filed })).open, period);
    };
    // The imports' bases are 400.00 and 1,050.00 (1,450): a filing of 1,750 is 300 no import
    // explains, and the totals following it stay without a cause too.
    expect(
      await run('2026-02', (xml) =>
        bump(bump(bump(xml, 'R22_1', 1750), 'R27_1', 1750), 'totalPlata_A', 3500),
      ),
    ).toEqual([
      ['R22_1', null],
      ['R27_1', null],
      ['totalPlata_A', null],
    ]);
    // The imports' 1,450 on the VAT column, or in March, are no marker's base.
    expect(
      await run('2026-02', (xml) =>
        bump(bump(bump(xml, 'R22_2', 1450), 'R27_2', 1450), 'totalPlata_A', 1450),
      ),
    ).toContainEqual(['R22_2', null]);
    expect(
      await run('2026-03', (xml) =>
        bump(bump(bump(xml, 'R22_1', 1450), 'R27_1', 1450), 'totalPlata_A', 1450),
      ),
    ).toContainEqual(['R22_1', null]);
  }, 120_000);

  test('a header field is the D406 header’s only when the engine wrote that text and the filing has other words; one from the filed return only when the engine wrote it', async () => {
    const books = deferredBooks();
    const own = await replayed(books);
    const january = own.xml('2026-01')!;
    const address = / adresa="([^"]*)"/.exec(january)![1]!;
    // The same words in another order and case; an e-mail of spaces only, which the engine,
    // taking the filed one trimmed, leaves out.
    const filed = readFiledReturns(
      [
        payload(
          'D300',
          january
            .replace(
              / adresa="[^"]*"/,
              ` adresa="${address.split(', ').reverse().join(' ').toUpperCase()}"`,
            )
            .replace(/ mail="[^"]*"/, '')
            .replace(/ adresa=/, ' mail="   " adresa='),
        ),
        ...months.slice(1).map((period) => payload('D300', own.xml(period)!)),
      ],
      companyCui,
    );
    const { summary, open } = await replayed(books, { returns: filed });
    expect(causesOf(open, '2026-01')).toEqual([
      ['adresa', null],
      ['mail', null],
    ]);
    expect(
      (summary.returns.list as { period: string; textUnattributed?: unknown }[]).find(
        (item) => item.period === '2026-01',
      )!.textUnattributed,
    ).toEqual({ adresa: 'D406_HEADER:SAME_WORDS', mail: 'FILED_RETURN:ENGINE_ABSENT' });
  }, 120_000);

  test('a validation whose messages the engine cut short, or with a line the replay does not read, fails', async () => {
    // January: 50 of the kit's warning blocks, over 8,000 characters, then its error block,
    // which the engine's detail cuts off. March: a warning block, then a line of no block.
    const warnings = Array.from({ length: 50 }, () => dukLines.r84).flat();
    const validator: DeclarationValidator = {
      id: 'validator sintetic',
      validate: (_kind, xml) =>
        Promise.resolve({
          ok: false,
          messages: new TextDecoder().decode(xml).includes(' luna="1"')
            ? [...warnings, ...dukLines.r26]
            : [...dukLines.r84, 'Exception in thread "main" java.lang.OutOfMemoryError'],
        }),
      pdf: () => Promise.resolve({ ok: false, messages: [] }),
    };
    const { summary, open } = await returnsWithDump(
      returnFilings(),
      readFiledReturns([d300Payload(filedD300(1)), d300Payload(filedD300(3))], companyCui),
      validator,
    );
    type Entry = { period: string; validation?: string; validationFailure?: string };
    expect(
      (summary.returns.list as Entry[]).map(({ period, validation, validationFailure }) => [
        period,
        validation,
        validationFailure,
      ]),
    ).toEqual([
      ['2026-01', 'failed', 'VALIDATION_DETAIL_TRUNCATED'],
      ['2026-03', 'failed', 'VALIDATION_LINE_UNREAD'],
    ]);
    expect(
      open
        .filter((item) => item.kind === 'return-validation')
        .map((item) => item.period)
        .sort(),
    ).toEqual(['2026-01', '2026-03']);
  }, 120_000);

  test('a lab profile fact dated inside the filed months is refused before the engine opens', async () => {
    const fact = (effectiveFrom: string) => ({
      axis: 'vat.period',
      value: 'quarterly',
      effectiveFrom,
      reason: 'Perioadă fiscală trimestrială',
      statedBy: 'Laboratorul de reluare',
    });
    await expect(replayed(deferredBooks(), { profile: [fact('2026-02-01')] })).rejects.toThrow(
      'ASSUMPTION_OVERRIDES_FILED',
    );
    await expect(replayed(deferredBooks(), { profile: [fact('2026-01-01')] })).rejects.toThrow(
      'ASSUMPTION_OVERRIDES_FILED',
    );
  }, 120_000);

  test('the dump folder is a flag of both commands and must lie under .private', async () => {
    expect(parseJournalArguments(['firma', '--saga', '.private/saga/firma'])).toEqual({
      alias: 'firma',
      saga: '.private/saga/firma',
    });
    expect(
      parseReturnsArguments(['firma', '--forms', 'D300', '--saga', '.private/saga/firma']),
    ).toEqual({ alias: 'firma', forms: ['D300'], saga: '.private/saga/firma' });
    expect(() => parseJournalArguments(['firma', '--saga'])).toThrow('REPLAY_USAGE');
    expect(() => parseReturnsArguments(['firma', '--saga', 'a', '--saga', 'b'])).toThrow(
      'RETURNS_USAGE',
    );
    const root = await scratch();
    const privateRoot = join(root, '.private');
    const inside = join(privateRoot, 'saga', 'firma');
    const outside = join(root, 'saga');
    await mkdir(inside, { recursive: true });
    await mkdir(outside);
    await symlink(outside, join(privateRoot, 'saga', 'link'));
    expect(await sagaFolder(inside, privateRoot)).toEndWith(join('.private', 'saga', 'firma'));
    await expect(sagaFolder(outside, privateRoot)).rejects.toThrow('SAGA_FOLDER_OUTSIDE_PRIVATE');
    await expect(sagaFolder(join(privateRoot, 'saga', 'link'), privateRoot)).rejects.toThrow(
      'SAGA_FOLDER_UNSAFE',
    );
    await expect(sagaFolder(join(privateRoot, 'saga', 'absent'), privateRoot)).rejects.toThrow(
      'SAGA_FOLDER_UNREADABLE',
    );
  });
});

describe('a cause given only when what it names is needed for the filed value', () => {
  test('an import marked on its 4426 line and again on the agent’s 462 line is one import: its marker’s base explains the base row, and a refused reversal beside it rebuilds the row through that base', async () => {
    const books = deferredBooks({ importMarkedTwice: true });
    const own = await replayed(books);
    expect(own.summary.journal.transactions).toMatchObject({ posted: 9, refused: 0 });
    // The engine deducts the 105.00 the 4426 line books; the base is the marker's.
    expect(rows(own.xml('2026-02'))).toMatchObject({ R22_1: '1000', R22_2: '315', R28_2: '326' });
    // The filing adds the import's base at 21%, 500.00, once.
    const marked = await replayed(books, { returns: filedAs(own, { '2026-02': { R22_1: 1500 } }) });
    expect(explained(marked.open, '2026-02')).toEqual([
      ['R22_1', 'missing-evidence', 'MARKER_WITHOUT_BASE', false],
      ['R27_1', 'missing-evidence', 'ROW_TOTAL', false],
      ['totalPlata_A', 'missing-evidence', 'CONTROL_SUM', false],
    ]);
    // With a refused reversal of 20.00: 1,000.00 + 500.00 - 95.24 = 1,404.76, and 295 of VAT.
    const reversed = deferredBooks({ importMarkedTwice: true, taxLineReversal: true });
    const ownReversed = await replayed(reversed);
    expect(rows(ownReversed.xml('2026-02'))).toMatchObject({ R22_1: '1000', R22_2: '315' });
    const rebuilt = await replayed(reversed, {
      returns: filedAs(ownReversed, { '2026-02': { R22_1: 1405, R22_2: 295, R28_2: 306 } }),
    });
    expect(explained(rebuilt.open, '2026-02')).toEqual(
      [
        ['R22_1', 'unsupported', 'REFUSED:TAX_LINE_UNEXPLAINED', false],
        ['R22_2', 'unsupported', 'REFUSED:TAX_LINE_UNEXPLAINED', false],
        ['R27_1', 'unsupported', 'ROW_TOTAL', false],
        ...vatTotals('unsupported'),
        ['totalPlata_A', 'unsupported', 'CONTROL_SUM', false],
      ].sort((a, b) => order(String(a[0]), String(b[0]))),
    );
    // The reversal and its mirror net to nothing: the marker's base alone gives the base row,
    // which keeps the notes as refusals.
    const netting = deferredBooks({ importMarkedTwice: true, taxLineReversal: true });
    const mirror = copyOf(netting, 2, '122', '123');
    for (const line of mirror.lines) line.side = line.side === 'debit' ? 'credit' : 'debit';
    journalOf(netting, 2).transactions.push(mirror);
    const ownNetting = await replayed(netting);
    const markerOnly = await replayed(netting, {
      returns: filedAs(ownNetting, { '2026-02': { R22_1: 1500 } }),
    });
    expect(explained(markerOnly.open, '2026-02').find(([element]) => element === 'R22_1')).toEqual([
      'R22_1',
      'missing-evidence',
      'MARKER_WITHOUT_BASE',
      true,
    ]);
  }, 120_000);

  test('a refused reversal in a month without an import is rebuilt at the rate of the row it goes to, and at none when two import rows differ', async () => {
    const books = deferredBooks({ taxLineReversal: true });
    const own = await replayed(books);
    expect(own.summary.journal.transactions).toMatchObject({
      refused: 1,
      refusedByReason: { 'proposal:TAX_LINE_UNEXPLAINED': 1 },
    });
    // February's row 24 holds F-101's release alone: 1,000.00 and 210.00. With the reversal,
    // 1,000.00 - 95.24 = 904.76 and 190.00.
    expect(rows(own.xml('2026-02'))).toMatchObject({ R22_1: '1000', R22_2: '210', R28_2: '221' });
    const reversal = { R22_1: 905, R22_2: 190, R28_2: 201 };
    const { open } = await replayed(books, { returns: filedAs(own, { '2026-02': reversal }) });
    expect(explained(open, '2026-02')).toEqual(
      [
        ['R22_1', 'unsupported', 'REFUSED:TAX_LINE_UNEXPLAINED', false],
        ['R22_2', 'unsupported', 'REFUSED:TAX_LINE_UNEXPLAINED', false],
        ['R27_1', 'unsupported', 'ROW_TOTAL', false],
        ...vatTotals('unsupported'),
        ['totalPlata_A', 'unsupported', 'CONTROL_SUM', false],
      ].sort((a, b) => order(String(a[0]), String(b[0]))),
    );
    // Row 25 differing too: which import row the note went to is not known.
    const two = await replayed(books, {
      returns: filedAs(own, {
        '2026-02': { ...reversal, R23_2: Number(rows(own.xml('2026-02')).R23_2) + 1, R28_2: 202 },
      }),
    });
    expect(
      explained(two.open, '2026-02').filter(([element]) => String(element).startsWith('R22')),
    ).toEqual([
      ['R22_1', 'unclassified', null, true],
      ['R22_2', 'unclassified', null, true],
    ]);
    // A refused note of 4426 against the bank, which may touch every row, beside the reversal:
    // the rows are not rebuilt.
    const unrelated = deferredBooks({ taxLineReversal: true });
    const bank = copyOf(unrelated, 2, '122', '127');
    for (const item of bank.lines) if (item.side === 'debit') item.account = '5121';
    journalOf(unrelated, 2).transactions.push(bank);
    const ownUnrelated = await replayed(unrelated);
    expect(ownUnrelated.summary.journal.transactions).toMatchObject({ refused: 2 });
    const touched = await replayed(unrelated, {
      returns: filedAs(ownUnrelated, { '2026-02': reversal }),
    });
    expect(
      explained(touched.open, '2026-02').filter(([element]) => String(element).startsWith('R22')),
    ).toEqual([
      ['R22_1', 'unclassified', null, true],
      ['R22_2', 'unclassified', null, true],
    ]);
  }, 120_000);

  test('rows 5 and 7 a filing moved keep their cause beside a refused reversal, which reaches only the import rows, and their mirrors follow once row 24 takes it', async () => {
    const books = deferredBooks({ taxLineReversal: true, unionService: true });
    const own = await replayed(books);
    const engine = rows(own.xml('2026-02'));
    expect(engine).toMatchObject({ R7_1: '300', R7_2: '63', R20_1: '300', R22_2: '210' });
    // The filing has F-125 on row 5 and the reversal on row 24.
    const changes: Record<string, number> = { R22_1: 905, R22_2: 190, R28_2: 264 };
    for (const [seven, five] of [
      ['R7_1', 'R5_1'],
      ['R7_2', 'R5_2'],
      ['R7_1_1', 'R5_1_1'],
      ['R7_1_2', 'R5_1_2'],
    ] as const) {
      changes[five] = Number(engine[seven]);
      changes[seven] = 0;
    }
    expect(Number(engine.R28_2) - 20).toBe(changes.R28_2);
    const { open, summary } = await replayed(books, {
      returns: filedAs(own, { '2026-02': changes }),
    });
    const moved = [
      ...['R5_1', 'R5_2', 'R5_1_1', 'R5_1_2', 'R7_1', 'R7_2', 'R7_1_1', 'R7_1_2'],
      ...['R18_1', 'R18_2', 'R18_1_1', 'R18_1_2', 'R20_1', 'R20_2', 'R20_1_1', 'R20_1_2'],
    ].map((element) => [
      element,
      'source-inconsistency',
      'FILED_ROW_DIFFERS_FROM_SAFT_CODE',
      false,
    ]);
    expect(explained(open, '2026-02')).toEqual(
      [
        ...moved,
        ['R22_1', 'unsupported', 'REFUSED:TAX_LINE_UNEXPLAINED', false],
        ['R22_2', 'unsupported', 'REFUSED:TAX_LINE_UNEXPLAINED', false],
        ['R27_1', 'comparator', 'ROW_TOTAL', false],
        ...vatTotals('comparator'),
        ['totalPlata_A', 'comparator', 'CONTROL_SUM', false],
      ].sort((a, b) => order(String(a[0]), String(b[0]))),
    );
    expect(
      (summary.returns.list as { period: string; saftCodeRows?: unknown }[]).find(
        (item) => item.period === '2026-02',
      )!.saftCodeRows,
    ).toEqual({
      exact: true,
      cause: 'FILED_ROW_DIFFERS_FROM_SAFT_CODE',
      transactions: 1,
      moved: 1,
      combined: true,
    });
    // R28_2 follows R27_2 with the inputs R27_2 lists: rows 5 and 7, which it computes rows 20
    // and 22 from, and row 24.
    const moves = {
      class: 'source-inconsistency' as const,
      reason: 'FILED_ROW_DIFFERS_FROM_SAFT_CODE',
    };
    expect(causeAt(open, 'R27_2')?.inputs).toEqual([
      { element: 'R22_2', class: 'unsupported', reason: 'REFUSED:TAX_LINE_UNEXPLAINED' },
      { element: 'R5_2', ...moves },
      { element: 'R7_2', ...moves },
    ]);
    expect(causeAt(open, 'R28_2')).toEqual({
      ...causeAt(open, 'R27_2')!,
      reason: 'FOLLOWS_R27_2',
    });
    // The same move with row 24 as the engine's: the note reaches rows 5 and 7 no more than
    // before, and they keep their cause; their mirrors, which it reaches, keep it as a refusal.
    const onlyMoved = Object.fromEntries(
      Object.entries(changes).filter(([element]) => /^R[57]_/.test(element)),
    );
    const kept = await replayed(books, { returns: filedAs(own, { '2026-02': onlyMoved }) });
    expect(explained(kept.open, '2026-02')).toEqual(
      moved
        .map(([element]) =>
          /^R[57]_/.test(String(element))
            ? [element, 'source-inconsistency', 'FILED_ROW_DIFFERS_FROM_SAFT_CODE', false]
            : [element, 'unclassified', null, true],
        )
        .sort((a, b) => order(String(a[0]), String(b[0]))),
    );
  }, 120_000);

  test('a row whose refusals are refused notes and refused transactions whose stated share it holds is rebuilt as the filing has it, only for exactly that value', async () => {
    const books = deferredBooks({
      taxLineReversal: true,
      refusedPurchase: true,
      roundingSplit: true,
    });
    const own = await replayed(books);
    expect(own.summary.journal.transactions).toMatchObject({
      refused: 2,
      refusedByReason: {
        'proposal:TAX_LINE_UNEXPLAINED': 1,
        'translate:TAX_CODE_AMBIGUOUS': 1,
      },
    });
    // Row 24 without F-126 and the reversal: other shares 63.29 (F-112) and 301.38, releases
    // 315.47 and 1,502.24 (their bases the engine's).
    expect(rows(own.xml('2026-02'))).toMatchObject({ R22_1: '1804', R22_2: '379', R28_2: '390' });
    // With F-126's 200.00 + 42.00 and the reversal's -95.24 and -20.00: 1,908.38, and 400.76
    // rounded once (401) or 85.29 and 315.47 rounded apart (400).
    const filedWith = (vat: number) =>
      filedAs(own, { '2026-02': { R22_1: 1908, R22_2: vat, R28_2: 390 + vat - 379 } });
    const refusals = { 'proposal:TAX_LINE_UNEXPLAINED': 1, 'translate:TAX_CODE_AMBIGUOUS': 1 };
    const once = await replayed(books, { returns: filedWith(401) });
    expect(explained(once.open, '2026-02')).toEqual(
      [
        ['R22_1', 'unsupported', 'REFUSED:ROW_REBUILT', false],
        ['R22_2', 'unsupported', 'REFUSED:ROW_REBUILT', false],
        ['R27_1', 'unsupported', 'ROW_TOTAL', false],
        ...vatTotals('unsupported'),
        ['totalPlata_A', 'unsupported', 'CONTROL_SUM', false],
      ].sort((a, b) => order(String(a[0]), String(b[0]))),
    );
    expect(causeAt(once.open, 'R22_2')).toEqual({
      class: 'unsupported',
      reason: 'REFUSED:ROW_REBUILT',
      refusals,
    });
    // Rounded in two parts: the cause says so.
    const apart = await replayed(books, { returns: filedWith(400) });
    expect(causeAt(apart.open, 'R22_2')).toEqual({
      class: 'unsupported',
      reason: 'REFUSED:ROW_REBUILT',
      refusals,
      rounding: 'split',
    });
    // A leu from either rounding: the VAT row keeps its refusals, the base row its cause.
    const off = await replayed(books, { returns: filedWith(402) });
    expect(
      explained(off.open, '2026-02').filter(([element]) => String(element).startsWith('R22')),
    ).toEqual([
      ['R22_1', 'unsupported', 'REFUSED:ROW_REBUILT', false],
      ['R22_2', 'unclassified', null, true],
    ]);
    // Without F-126's share the filing is the reversal's alone: not this rule's value.
    const without = await replayed(books, {
      returns: filedAs(own, { '2026-02': { R22_1: 1709, R22_2: 359, R28_2: 370 } }),
    });
    expect(
      explained(without.open, '2026-02').filter(([element]) => String(element).startsWith('R22')),
    ).toEqual([
      ['R22_1', 'unclassified', null, true],
      ['R22_2', 'unclassified', null, true],
    ]);
  }, 120_000);

  test('row 30 follows its formula only over what the engine does not hold, and takes a refused transaction whose lines the formula counts', async () => {
    // F-140: an exempt purchase coded 308302 with its base, 400.00, against the second supplier.
    const exempt = (books: DeferredBooks) => {
      const item = copyOf(books, 1, '130', '140');
      for (const line of item.lines) {
        line.amount = { ...line.amount!, amount: '400.00' };
        if (line.side === 'debit')
          line.tax = [{ type: '300', code: '308302', base: '400.00', amount: '0.00' }];
      }
      journalOf(books, 1).transactions.push(item);
    };
    const row30 = async (books: DeferredBooks, values: number[]) => {
      const own = await replayed(books);
      const found: unknown[] = [];
      const opens: Record<number, Awaited<ReturnType<typeof replayed>>['open']> = {};
      for (const value of values) {
        const { open } = await replayed(books, {
          returns: filedAs(own, { '2026-01': { R26_1: value } }),
        });
        opens[value] = open;
        found.push([
          value,
          ...explained(open, '2026-01')
            .find(([element]) => element === 'R26_1')!
            .slice(1),
          causeAt(open, 'R26_1')?.refusals ?? null,
        ]);
      }
      return { own, found, opens };
    };
    // Posted, read as exempt: the engine holds 400.00 in row 30; the formula adds F-130's 150.00.
    const posted = deferredBooks({ uncoded: { month: 1, refusal: false } });
    exempt(posted);
    posted.readings.transactions.push({
      kind: 'tax-code-ambiguous',
      reference: '2026-01-01/J/140',
      taxCode: '308302',
      code: 'EX-IN',
      reason: 'Achiziție scutită, cu baza declarată.',
      statedBy: 'Laborator',
    });
    const held = await row30(posted, [150, 550, 551]);
    expect(rows(held.own.xml('2026-01')).R26_1).toBe('400');
    expect(held.found).toEqual([
      [150, 'unclassified', null, false, null],
      [550, 'source-inconsistency', 'UNCODED_PURCHASE_ROW_30', false, null],
      [551, 'unclassified', null, false, null],
    ]);
    expect(causeAt(held.opens[550]!, 'R26_1')?.inputs).toBeUndefined();
    // Refused (no reading of 308302): its stated base is the filing's, the refusal taken. The
    // formula and the refused share are both needed: two parts of different classes, each listed.
    const refused = deferredBooks({ uncoded: { month: 1, refusal: false } });
    exempt(refused);
    const taken = await row30(refused, [150, 550]);
    expect(taken.own.summary.journal.transactions).toMatchObject({
      refusedByReason: { 'translate:TAX_CODE_AMBIGUOUS': 1 },
    });
    expect(taken.found).toEqual([
      [150, 'unclassified', null, true, null],
      [550, 'comparator', 'UNCODED_PURCHASE_ROW_30', false, { 'translate:TAX_CODE_AMBIGUOUS': 1 }],
    ]);
    expect(causeAt(taken.opens[550]!, 'R26_1')?.inputs).toEqual([
      { element: 'R26_1', class: 'source-inconsistency', reason: 'UNCODED_PURCHASE_ROW_30' },
      { element: 'R26_1', class: 'unsupported', reason: 'REFUSED:ROW_REBUILT' },
    ]);
    // The refusal taken, the control sum follows the row.
    expect(explained(taken.opens[550]!, '2026-01')).toEqual([
      ['R26_1', 'comparator', 'UNCODED_PURCHASE_ROW_30', false],
      ['totalPlata_A', 'comparator', 'CONTROL_SUM', false],
    ]);
    // A purchase without a code the journal refuses for its 4426 line: its 6022 line counted.
    const uncoded = deferredBooks({ uncoded: { month: 1, refusal: false } });
    const purchase = copyOf(uncoded, 1, '132', '141');
    purchase.lines = purchase.lines.filter((line) => line.account !== '628');
    for (const line of purchase.lines) {
      if (line.account === '4426') line.amount = { ...line.amount!, amount: '6.30' };
      else if (line.side === 'credit') line.amount = { ...line.amount!, amount: '36.30' };
      line.tax = line.account === '6022' ? [{ type: '300', code: '000000', amount: '0.00' }] : [];
    }
    journalOf(uncoded, 1).transactions.push(purchase);
    expect((await row30(uncoded, [150, 180])).found).toEqual([
      [150, 'unclassified', null, true, null],
      [
        180,
        'source-inconsistency',
        'UNCODED_PURCHASE_ROW_30',
        false,
        { 'proposal:TAX_LINE_UNEXPLAINED': 1 },
      ],
    ]);
    // A refused note of 4426 against the bank, which may touch every row and no line of which the
    // formula counts: the rule does not hold.
    const unrelated = deferredBooks({ uncoded: { month: 1, refusal: false } });
    const note = copyOf(unrelated, 1, '131', '142');
    for (const line of note.lines) {
      line.account = line.side === 'debit' ? '4426' : '5121';
      line.amount = { ...line.amount!, amount: '7.00' };
      line.tax = [];
    }
    journalOf(unrelated, 1).transactions.push(note);
    expect((await row30(unrelated, [150])).found).toEqual([
      [150, 'unclassified', null, true, null],
    ]);
  }, 180_000);

  test('row 30 is the software’s only when the formula is needed: a refused exempt purchase alone, or beside a formula its rounding absorbs, is rebuilt; one the engine holds on no row stops the rule', async () => {
    // F-140: an exempt purchase coded 308302 with its base, 400.00, refused (no reading), with
    // F-130 (no VAT code, which the formula counts) left out or reduced to 0.30.
    const books = (uncoded: false | string) => {
      const own = deferredBooks({ uncoded: { month: 1, refusal: false } });
      const item = copyOf(own, 1, '130', '140');
      for (const line of item.lines) {
        line.amount = { ...line.amount!, amount: '400.00' };
        if (line.side === 'debit')
          line.tax = [{ type: '300', code: '308302', base: '400.00', amount: '0.00' }];
      }
      const journal = journalOf(own, 1);
      journal.transactions = journal.transactions.filter(
        (transaction) =>
          transaction.id !== '131' && (uncoded !== false || transaction.id !== '130'),
      );
      if (uncoded)
        for (const transaction of journal.transactions)
          if (transaction.id === '130')
            for (const line of transaction.lines)
              line.amount = { ...line.amount!, amount: uncoded };
      journal.transactions.push(item);
      return own;
    };
    for (const uncoded of [false, '0.30'] as const) {
      const own = await replayed(books(uncoded));
      expect(own.summary.journal.transactions).toMatchObject({
        refusedByReason: { 'translate:TAX_CODE_AMBIGUOUS': 1 },
      });
      expect(rows(own.xml('2026-01')).R26_1).toBeUndefined();
      const { open } = await replayed(books(uncoded), {
        returns: filedAs(own, { '2026-01': { R26_1: 400 } }),
      });
      // The refusal taken, the control sum follows the row.
      expect(explained(open, '2026-01')).toEqual([
        ['R26_1', 'unsupported', 'REFUSED:ROW_REBUILT', false],
        ['totalPlata_A', 'unsupported', 'CONTROL_SUM', false],
      ]);
      expect(causeAt(open, 'R26_1')?.refusals).toEqual({ 'translate:TAX_CODE_AMBIGUOUS': 1 });
    }
    // F-140 with lines of nothing, its base stated: kept as a memo, the engine holds it on no
    // row. Filed at the formula alone (F-130's 150.00), the row is not the software's.
    const memo = books('150.00');
    for (const line of journalOf(memo, 1).transactions.find((item) => item.id === '140')!.lines)
      line.amount = { ...line.amount!, amount: '0.00' };
    const ownMemo = await replayed(memo);
    expect(ownMemo.summary.journal.transactions).toMatchObject({ memo: 1, refused: 0 });
    const kept = await replayed(memo, { returns: filedAs(ownMemo, { '2026-01': { R26_1: 150 } }) });
    expect(explained(kept.open, '2026-01')).toEqual([
      ['R26_1', 'unclassified', null, false],
      ['totalPlata_A', 'unclassified', null, false],
    ]);
  }, 240_000);

  test('an import marker whose transaction books no import of its code keeps an unknown base, which neither explains the base row nor lets a reversal rebuild it', async () => {
    // A customs agent's statement (628 against 462, 400.00) marked 301204 on its 462 line, with
    // no 4426 line: the import's VAT is not booked here, its base not known.
    const books = deferredBooks({ taxLineReversal: true });
    const agent = copyOf(books, 2, '122', '127');
    agent.description = 'Decont comisionar vamal';
    const [expense, owed] = agent.lines;
    expense!.account = '628';
    expense!.side = 'debit';
    expense!.amount = { ...expense!.amount!, amount: '400.00' };
    expense!.tax = [];
    owed!.account = '462';
    owed!.side = 'credit';
    owed!.amount = { ...owed!.amount!, amount: '400.00' };
    owed!.tax = [{ type: '300', code: '301204', amount: '0.00' }];
    journalOf(books, 2).transactions.push(agent);
    const { session } = await replayedEntries(books);
    expect(session.baselessMarkers).toEqual([{ month: '2026-02', code: '301204', base: null }]);
    const own = await replayed(books);
    expect(own.summary.journal.transactions).toMatchObject({ posted: 9, refused: 1 });
    expect(rows(own.xml('2026-02'))).toMatchObject({ R22_1: '1000', R22_2: '210' });
    // The reversal rebuilds the VAT column; the base column, with a marker of unknown base, not.
    const rebuilt = await replayed(books, {
      returns: filedAs(own, { '2026-02': { R22_1: 905, R22_2: 190, R28_2: 201 } }),
    });
    expect(
      explained(rebuilt.open, '2026-02').filter(([element]) => String(element).startsWith('R22')),
    ).toEqual([
      ['R22_1', 'unclassified', null, true],
      ['R22_2', 'unsupported', 'REFUSED:TAX_LINE_UNEXPLAINED', false],
    ]);
    // Nor does the line's amount stand in for the base: 1,000.00 + 400.00 is not explained.
    const marked = await replayed(books, { returns: filedAs(own, { '2026-02': { R22_1: 1400 } }) });
    expect(explained(marked.open, '2026-02').find(([element]) => element === 'R22_1')).toEqual([
      'R22_1',
      'unclassified',
      null,
      true,
    ]);
  }, 240_000);

  test('refused notes that add nothing to a row rounded in two parts leave it without a cause, their refusals kept', async () => {
    // F-113 (1.43 + 0.30 at 21%) brings row 24's other shares to 368.09 beside releases of
    // 315.47: rounded once 684, apart 683.
    const books = (notes: boolean) => {
      const own = deferredBooks({ imports: true, roundingSplit: true, taxLineReversal: notes });
      const small = copyOf(own, 2, '112', '113');
      for (const line of small.lines) {
        const amount = line.account === '4426' ? '0.30' : line.side === 'credit' ? '1.73' : '1.43';
        line.amount = { ...line.amount!, amount };
        if (line.side === 'debit' && line.account !== '4426')
          line.tax = [{ type: '300', code: '301104', base: '1.43', amount: '0.30' }];
      }
      journalOf(own, 2).transactions.push(small);
      if (notes) {
        // The reversal's mirror: 4426 debit 20.00 against 462, no VAT code.
        const mirror = copyOf(own, 2, '122', '123');
        for (const line of mirror.lines) line.side = line.side === 'debit' ? 'credit' : 'debit';
        journalOf(own, 2).transactions.push(mirror);
      }
      return own;
    };
    const split = async (notes: boolean) => {
      const own = await replayed(books(notes));
      const engine = rows(own.xml('2026-02'));
      expect(engine.R22_2).toBe('684');
      const { open } = await replayed(books(notes), {
        returns: filedAs(own, { '2026-02': { R22_2: 683, R28_2: Number(engine.R28_2) - 1 } }),
      });
      return explained(open, '2026-02').find(([element]) => element === 'R22_2');
    };
    expect(await split(false)).toEqual([
      'R22_2',
      'accountant-choice',
      'ROUNDING_SPLIT:CASH_VAT',
      false,
    ]);
    expect(await split(true)).toEqual(['R22_2', 'unclassified', null, true]);
  }, 120_000);

  test('a row rounded in two parts is the accountant’s choice only when no month of the run has the filing round it once where the two differ', async () => {
    const books = deferredBooks({ roundingSplit: true, roundingSplitMarch: true });
    const own = await replayed(books);
    // February 273.29 + 105.47 and March 63.29 + 357.47 of VAT at 21%: each rounds to 379 and
    // 421 once, 378 and 420 apart.
    expect(rows(own.xml('2026-02'))).toMatchObject({ R22_2: '379', R28_2: '390' });
    expect(rows(own.xml('2026-03'))).toMatchObject({ R22_2: '421', R28_2: '487' });
    const february = { R22_2: 378, R28_2: 389 };
    const both = await replayed(books, {
      returns: filedAs(own, { '2026-02': february, '2026-03': { R22_2: 420, R28_2: 486 } }),
    });
    for (const period of ['2026-02', '2026-03'])
      expect(explained(both.open, period)).toEqual(
        [
          ['R22_2', 'accountant-choice', 'ROUNDING_SPLIT:CASH_VAT', false],
          ...vatTotals('accountant-choice'),
          ['totalPlata_A', 'accountant-choice', 'CONTROL_SUM', false],
        ].sort((a, b) => order(String(a[0]), String(b[0]))),
      );
    // March filed as the engine rounds it, once: February's two parts are no reading of the row.
    const once = await replayed(books, { returns: filedAs(own, { '2026-02': february }) });
    expect(explained(once.open, '2026-03')).toEqual([]);
    expect(explained(once.open, '2026-02').every(([, kind]) => kind === 'unclassified')).toBe(true);
  }, 120_000);

  test('an invoice settled by storno names the storno invoice its note books by the key the cash-VAT invoices use, and the two close each other', async () => {
    const books = deferredBooks({ storno: true });
    const { session } = await replayedEntries(books);
    const invoices = session.deferred!.invoices;
    const cancelled = invoices.find((invoice) => invoice.key === 'purchase:17')!;
    expect(cancelled.releases).toEqual([
      { date: '2026-03-12', vat: '84.00', storno: 'purchase:18' },
    ]);
    expect(invoices.find((invoice) => invoice.key === 'purchase:18')).toMatchObject({
      vat: '-84.00',
      bookingDate: '2026-03-12',
    });
    // At March's end the two leave nothing open between them; at February's, F-117 is open.
    expect(deferredOpen('purchase', '2026-03-31', [], invoices, '2026-01-01').counts).toMatchObject(
      {
        stornoNetted: 2,
      },
    );
    expect(
      deferredOpen('purchase', '2026-02-28', [], invoices, '2026-01-01').counts.stornoNetted,
    ).toBe(0);
  }, 120_000);
});
