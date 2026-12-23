import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { readD406 } from 'xfactura-core/ro/saft/read';
import { defaultRegister } from '../../xfactura-api/source/engine/engine';
import {
  mainSagaMonthCli,
  readFilings,
  writeMonthRun,
} from '../../../scripts/differential/saga-month';
import { compareEntry, compareLines, noteLines, type EntryLine } from '../src/month/compare';
import {
  readAccountOpenings,
  readPartnerAddresses,
  readSociety,
  readYearJournal,
} from '../src/month/dump';
import {
  filedAccounts,
  filedAncestor,
  filedBalance,
  partnerAccountTarget,
  statementBalances,
} from '../src/month/opening';
import { readSagaDocuments } from '../src/read/saga-documents';
import { openReplayEngine } from '../src/run/engine';
import { readSagaDump } from '../src/mapping/saga';
import { mappingSchema } from '../src/mapping/schema';
import { ReplayMapping } from '../src/run/view';
import {
  bookSagaMonth,
  type InvoiceRecord,
  type MonthFilings,
  type MonthRun,
  type MonthSummary,
  type OpeningRecord,
  type SettlementRecord,
  type StatementRecord,
} from '../src/month/driver';
import { MonthError, monthAssumptionsSchema } from '../src/month/assumptions';
import { cnpMarker, cnpsIn, redactCnps, redactCnpText } from '../src/month/redact';
import { deductsOn, zeroRateOf } from '../src/month/render';
import {
  edgeMonth,
  carryInvoice,
  carryMonth,
  discountCarryInvoice,
  discountCarryMonth,
  discountSale,
  halfPaidCarryInvoice,
  findingAdvances,
  findingSales,
  findings,
  findingsMonth,
  addAccounts,
  settlesRow,
  imputationInvoices,
  imputationMonth,
  renameInNotes,
  edgePurchases,
  partnerNames,
  purchases,
  registruNote,
  sales,
  syntheticAlias,
  syntheticCompany,
  syntheticIbans,
  writeMonthCorpus,
  writeMonthDump,
} from './fixtures/saga-month';

const directories: string[] = [];
afterAll(async () => {
  await Promise.all(directories.map((path) => rm(path, { recursive: true, force: true })));
});

/**
 * A repository of its own: the synthetic dump in `dump/` (and one without `SOCIET` in
 * `dump-without-societ/`), the company's filings and mapping under `.private/` (unless `corpus`
 * is false).
 */
async function repository(
  corpus: Parameters<typeof writeMonthCorpus>[1] | false = {},
  change?: Parameters<typeof writeMonthDump>[2],
) {
  const root = await mkdtemp(join(tmpdir(), 'xfactura-saga-month-'));
  directories.push(root);
  await writeMonthDump(join(root, 'dump'), true, change);
  await writeMonthDump(join(root, 'dump-without-societ'), false);
  await mkdir(join(root, '.private'), { recursive: true });
  if (corpus) await writeMonthCorpus(root, corpus);
  return root;
}

async function runMonth(
  root: string,
  out: string,
  assumptions: Record<string, unknown> | null,
  options: { path?: string; alias?: string | null; dump?: string; extra?: string[] } = {},
) {
  const path = options.path ?? `.private/${out.split('/').at(-1)}.assumptions.json`;
  const alias = options.alias === undefined ? syntheticAlias : options.alias;
  if (assumptions) await writeFile(join(root, path), JSON.stringify(assumptions));
  let stdout = '';
  let stderr = '';
  const code = await mainSagaMonthCli(
    [
      options.dump ?? 'dump',
      '--month',
      '2026-09',
      '--out',
      out,
      ...(assumptions ? ['--assumptions', path] : []),
      ...(alias ? ['--alias', alias] : []),
      ...(options.extra ?? []),
    ],
    {
      repository: root,
      stdout: (chunk) => void (stdout += chunk),
      stderr: (chunk) => void (stderr += chunk),
    },
  );
  return { code, stdout, stderr };
}

/** Every file a run wrote but the engine's own, by path, with its content. */
async function outputs(folder: string): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  const walk = async (path: string) => {
    const entries = await readdir(path, { withFileTypes: true });
    for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const full = join(path, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== 'engine') await walk(full);
      } else if (entry.name !== 'engine.key')
        files[relative(folder, full)] = await readFile(full, 'utf8');
    }
  };
  await walk(folder);
  return files;
}

/** The facts the dump does not hold: the company (which SOCIET also states), its VAT, the 0%
 * category and which SOCIET IBAN each bank analytic is; 5121.03 is left unmapped. */
const stated = {
  schemaVersion: 1,
  statedBy: 'test',
  company: syntheticCompany,
  vat: { status: 'normal_vat', period: 'monthly', cash: 'no' },
  zeroRate: { purchase: 'E' },
  banks: { '5121.01': 'C1', '5121.02': 'C2' },
};

type Run = Awaited<ReturnType<typeof runMonth>> & {
  files: Record<string, string>;
  invoice: (direction: 'purchase' | 'sale', id: string) => InvoiceRecord;
  note: (id: string) => SettlementRecord;
  opening: OpeningRecord;
  statement: (account: string) => StatementRecord;
  summary: MonthSummary;
};

async function booked(
  root: string,
  out: string,
  assumptions: Record<string, unknown>,
  options: Parameters<typeof runMonth>[3] = {},
) {
  const result = await runMonth(root, out, assumptions, options);
  const files = await outputs(join(root, out));
  const statements = Object.entries(files)
    .filter(([path]) => path.startsWith('statements'))
    .map(([, content]) => JSON.parse(content) as StatementRecord);
  const run: Run = {
    ...result,
    files,
    invoice: (direction, id) =>
      JSON.parse(files[join('invoices', `${direction}-${id}.json`)]!) as InvoiceRecord,
    note: (id) => JSON.parse(files[join('settlements', `note-${id}.json`)]!) as SettlementRecord,
    opening: JSON.parse(files['opening.json']!) as OpeningRecord,
    statement: (account) => statements.find((record) => record.account === account)!,
    summary: JSON.parse(files['summary.json']!) as MonthSummary,
  };
  return run;
}

/** A record's outcome on one line: state, codes and comparison. */
/**
 * The month of `dump` booked straight through the driver, with `filings` (none by default), on an
 * engine of its own whose every operation passes through `through` first (which may throw, or
 * note the body), and whose answers the driver gets through `answer`.
 */
async function bookDirect(
  dump: string,
  seed: string,
  options: {
    filings?: MonthFilings;
    through?: (operation: string, body: unknown) => void;
    answer?: (operation: string, body: unknown, result: unknown) => unknown;
    assumptions?: Record<string, unknown>;
  } = {},
) {
  const directory = await mkdtemp(join(tmpdir(), 'xfactura-saga-month-engine-'));
  directories.push(directory);
  return bookSagaMonth({
    documents: await readSagaDocuments(dump, { asOf: '2026-08-31' }),
    dump: await readSagaDump(dump),
    society: await readSociety(dump),
    journal: await readYearJournal(dump, '2026-01-01', '2026-09-01', '2026-09-30'),
    accountOpenings: await readAccountOpenings(dump),
    addresses: await readPartnerAddresses(dump),
    filings: options.filings ?? { status: 'none', code: 'OPENING_ALIAS_MISSING' },
    month: '2026-09',
    assumptions: monthAssumptionsSchema.parse(options.assumptions ?? stated),
    open: async (clock) => {
      const books = await openReplayEngine(directory, {
        secret: 'a'.repeat(64),
        seed,
        clock,
        register: defaultRegister(),
      });
      const { engine } = books;
      const watched = {
        companies: engine.companies,
        invoke: async (...args: Parameters<typeof engine.invoke>) => {
          options.through?.(args[1], args[3]);
          const result = await engine.invoke(...args);
          return options.answer ? options.answer(args[1], args[3], result) : result;
        },
      } as unknown as typeof engine;
      return { ...books, engine: watched };
    },
  });
}

const outcome = (record: InvoiceRecord | SettlementRecord) =>
  [
    record.state,
    record.codes.join(',') || '-',
    record.comparison.class === 'different'
      ? `different:${record.comparison.causes.join(',')}`
      : record.comparison.class === 'not-comparable'
        ? `not-comparable:${record.comparison.reason}`
        : record.comparison.class,
  ].join(' ');
const lines = (record: { entry: { lines: EntryLine[] } | null }) =>
  record.entry!.lines.map((line) => `${line.side} ${line.account} ${line.amount}`);

/** The engine's cash desk (5311) at the end of a day: the 5311 lines of every entry the run
 * posted up to it (the opening's, an invoice's, a settlement's), each entry once. */
function deskAt(run: Run, date: string) {
  const entries = new Map<string, NonNullable<SettlementRecord['entry']>>();
  const records = [
    run.opening,
    ...Object.entries(run.files)
      .filter(([path]) => path.startsWith('invoices') || path.startsWith('settlements'))
      .map(([, content]) => JSON.parse(content) as SettlementRecord),
  ];
  for (const { entry } of records)
    if (entry && entry.date <= date) entries.set(`${entry.journal} ${entry.number}`, entry);
  let bani = 0;
  for (const entry of entries.values())
    for (const line of entry.lines)
      if (line.account === '5311')
        bani += (line.side === 'D' ? 1 : -1) * Math.round(Number(line.amount) * 100);
  return (bani / 100).toFixed(2);
}

describe('one SAGA month through the engine', () => {
  let root: string;
  let invoiceRun: Run;
  let rerun: Run;
  let receiptRun: Run;
  beforeAll(async () => {
    root = await repository();
    invoiceRun = await booked(root, '.private/month', stated);
    rerun = await booked(root, '.private/again', stated);
    // The other reading of TIP C, without a 0% category and without the filings.
    receiptRun = await booked(
      root,
      '.private/receipt',
      { ...stated, zeroRate: {}, tipC: 'receipt' },
      { alias: null },
    );
  }, 120_000);

  test('every invoice of the month ends in one state, with its codes and comparison', () => {
    expect(invoiceRun.code).toBe(0);
    expect(invoiceRun.stderr).toBe('');
    const p = purchases;
    const s = sales;
    const expected: [InvoiceRecord['direction'], string, string][] = [
      // The engine books it on DATA_DOC, SAGA's note on DATA: another day, the same lines.
      ['purchase', p.standard.id, 'posted - different:date'],
      ['purchase', p.multiRate.id, 'posted - identical'],
      ['purchase', p.cashVat.id, 'posted - identical'],
      ['purchase', p.original.id, 'posted - identical'],
      ['purchase', p.storno.id, 'posted - identical'],
      [
        'purchase',
        p.stornoWithoutOriginal.id,
        'question driver:CREDIT_ORIGINAL_UNKNOWN not-comparable:not-posted',
      ],
      ['purchase', p.zeroTotal.id, 'gap engine:LINE_ZERO not-comparable:not-posted'],
      ['purchase', p.ambiguousBooking.id, 'posted - not-comparable:booking-ambiguous'],
      ['purchase', p.tipC.id, 'posted - identical'],
      ['purchase', p.paidInPart.id, 'posted - identical'],
      ['purchase', p.otherExpense.id, 'posted - different:account-choice'],
      ['purchase', p.vatSplit.id, 'posted - different:vat-split'],
      [
        'purchase',
        p.noTaxId.id,
        'question driver:PARTNER_TAX_ID_MISSING not-comparable:not-posted',
      ],
      ['purchase', p.creditOfEarlier.id, 'posted - identical'],
      ['sale', s.services.id, 'posted - identical'],
      ['sale', s.products.id, 'posted - identical'],
      ['sale', s.synthetic701.id, 'gap engine:ACCOUNT_NOT_POSTABLE not-comparable:not-posted'],
      // documents.record finds the person by the CNP: the party the driver created with it.
      ['sale', s.person.id, 'posted - identical'],
      // A person without an identifier is a party of its own, but documents.record still reads
      // the thirteen zeros as a company's code, which the engine refuses.
      [
        'sale',
        s.unidentified.id,
        'gap engine:ACCOUNTING_INVARIANT:party_cnp not-comparable:not-posted',
      ],
      ['sale', s.invalidCnp.id, 'gap driver:PARTNER_CNP_INVALID not-comparable:not-posted'],
    ];
    expect(
      Object.keys(invoiceRun.files)
        .filter((path) => path.startsWith('invoices'))
        .sort(),
    ).toEqual(
      expected.map(([direction, id]) => join('invoices', `${direction}-${id}.json`)).sort(),
    );
    for (const [direction, id, line] of expected)
      expect(`${direction} ${id} ${outcome(invoiceRun.invoice(direction, id))}`).toBe(
        `${direction} ${id} ${line}`,
      );
    // August's invoices are not the month's: they open as items.
    for (const invoice of [p.earlier, p.earlierByBank, p.earlierCredited, p.earlierInconsistent])
      expect(invoiceRun.files[join('invoices', `purchase-${invoice.id}.json`)]).toBeUndefined();
    for (const invoice of [s.earlierUnpaid, s.earlierPerson])
      expect(invoiceRun.files[join('invoices', `sale-${invoice.id}.json`)]).toBeUndefined();
    const standard = invoiceRun.invoice('purchase', p.standard.id).comparison;
    expect(standard.class === 'different' && standard.differences).toEqual([
      {
        cause: 'date',
        lines: [],
        dates: { engine: '2026-09-02', note: '2026-09-03', another: 'day' },
      },
    ]);
  });

  test('each document cites every field on its rendered line, and the engine verifies it', () => {
    let documents = 0;
    for (const [path, content] of Object.entries(invoiceRun.files)) {
      if (!path.startsWith('invoices')) continue;
      const record = JSON.parse(content) as InvoiceRecord;
      if (!record.checks) continue;
      documents++;
      expect(`${path} ${record.checks.find((check) => check.code === 'CITATIONS')?.status}`).toBe(
        `${path} passed`,
      );
      const text = record.input.evidence!.text;
      expect(text.startsWith('Text redat din exportul SAGA')).toBe(true);
      const shown = text.split('\n');
      for (const citation of Object.values(record.input.document!.citations))
        expect(shown[citation.line - 1]).toContain(citation.text);
    }
    // All but the questions the driver asked, the partner it cannot read (2006) and the party the
    // engine refused, before a document.
    expect(documents).toBe(16);
  });

  test('the document date is DATA_DOC, or DATA when SAGA leaves DATA_DOC empty', () => {
    const p = purchases;
    const withDate = invoiceRun.invoice('purchase', p.standard.id);
    expect(withDate.assumptions).toEqual([]);
    expect(withDate.input.document!.body.issueDate).toBe('2026-09-02');
    expect(withDate.input.evidence!.text).toContain(
      'Data documentului este cea din câmpul DATA_DOC al facturii în SAGA',
    );
    const without = invoiceRun.invoice('purchase', p.otherExpense.id);
    expect(without.assumptions).toEqual(['documentDate=DATA']);
    expect(without.input.document!.body.issueDate).toBe(p.otherExpense.date);
    expect(without.input.evidence!.text).toContain(
      'Data documentului este cea din câmpul DATA al facturii în SAGA; câmpul DATA_DOC este gol',
    );
    expect(invoiceRun.summary.assumptions.documentDate).toBe('DATA_DOC, else DATA');
  });

  test('the treatments book the lines on the accounts SAGA names', () => {
    const p = purchases;
    const multi = invoiceRun.invoice('purchase', p.multiRate.id);
    expect(multi.treatment).toBe('invoices.recognize');
    expect(multi.assumptions).toEqual(['documentDate=DATA', 'zeroRate.purchase=E']);
    expect(multi.acknowledged).toContain('REDUCED_RATE');
    expect(lines(multi)).toEqual([
      'D 6022 100.00',
      'D 6028 50.00',
      'D 628 30.00',
      'D 4426 21.00',
      'D 4426 5.50',
      'C 401 206.50',
    ]);
    // VAT on collection: deferred on 4428, released by the cash payment.
    expect(lines(invoiceRun.invoice('purchase', p.cashVat.id))).toEqual([
      'D 6022 200.00',
      'D 4428 42.00',
      'C 401 242.00',
    ]);
    const paid = invoiceRun.note('9003');
    expect(outcome(paid)).toBe('posted - identical');
    expect(paid.treatment).toBe('cash.record');
    expect(lines(paid)).toEqual(['C 5311 242.00', 'D 401 242.00', 'D 4426 42.00', 'C 4428 42.00']);
    // A negative invoice is a credit note of the original its storno link names.
    const storno = invoiceRun.invoice('purchase', p.storno.id);
    expect(storno.treatment).toBe('invoices.credit');
    expect(storno.input.document!.kind).toBe('creditNote.received');
    expect(storno.input.document!.body.originalInvoiceNumber).toBe(p.original.number);
    expect(lines(storno)).toEqual(['D 6022 -50.00', 'D 4426 -10.50', 'C 401 -60.50']);
    expect(lines(invoiceRun.invoice('purchase', p.paidInPart.id))[0]).toBe('D 628.01 300.00');
    expect(invoiceRun.invoice('purchase', p.tipC.id).assumptions).toEqual([
      'tipC=invoice',
      'documentDate=DATA',
    ]);
    expect(invoiceRun.invoice('purchase', p.zeroTotal.id).bookingNote).toBeNull();
    const otherExpense = invoiceRun.invoice('purchase', p.otherExpense.id).comparison;
    expect(otherExpense.class === 'different' && otherExpense.differences).toEqual([
      {
        cause: 'account-choice',
        lines: [
          { account: '6022', side: 'D', engine: '100.00', note: null },
          { account: '6028', side: 'D', engine: null, note: '100.00' },
        ],
      },
    ]);
    // A storno invoice of an August invoice credits the original's opening item.
    const credit = invoiceRun.invoice('purchase', p.creditOfEarlier.id);
    expect(credit.treatment).toBe('invoices.credit');
    expect(credit.input.document!.body.originalInvoiceNumber).toBe(p.earlierCredited.number);
    expect(lines(credit)).toEqual(['D 6022 -100.00', 'D 4426 -21.00', 'C 401 -121.00']);
  });

  test('a person buyer is a party known by the CNP, sealed; thirteen zeros, an individual without one', () => {
    const s = sales;
    const person = invoiceRun.invoice('sale', s.person.id);
    // The document names the CNP where the engine reads the counterparty's code; the record the
    // run writes has it replaced, as every record has.
    expect(person.input.document!.body.customer).toMatchObject({
      name: 'Ion Sintetic',
      taxId: cnpMarker,
      country: 'RO',
    });
    // documents.record finds the party the driver created with the CNP: the entry is on the
    // analytic SAGA books that partner on, as only the driver's party of C03 maps to it.
    expect(person.state).toBe('posted');
    expect(person.refusal).toBeNull();
    expect(person.entry!.lines.find((line) => line.account === '4111')?.partner).toBe('4111.00003');
    // Thirteen zeros: as the invoicer's import, an individual without an identifier, one for the
    // record, whose details are the name and CLIENTI's address; the document keeps the zeros. The
    // company itself is the party of the cash desk's side of the withdrawal.
    expect(invoiceRun.summary.setup.parties).toEqual({
      created: 13,
      cnpRecorded: 1,
      details: { recorded: 1, missing: 0 },
      refused: {},
    });
    const unidentified = invoiceRun.invoice('sale', s.unidentified.id);
    expect(unidentified.input.document!.body.customer).toMatchObject({
      taxId: '0000000000000',
      country: 'RO',
    });
    expect(unidentified.refusal).toMatchObject({
      stage: 'document',
      code: 'engine:ACCOUNTING_INVARIANT:party_cnp',
    });
    expect(invoiceRun.invoice('sale', s.invalidCnp.id).input.evidence).toBeNull();
  });

  test("the books open with August's filed balances, unpaid invoices as items", () => {
    const opening = invoiceRun.opening;
    expect(opening.mode).toBe('year-start-shortcut');
    expect(opening.date).toBe('2026-01-01');
    // ledger.general refuses only the VAT not yet exigible on 4428: the journal replay's
    // treatment opens it, its VAT carried.
    expect(opening.treatment).toBe('migration.journal');
    expect(opening.refusals).toEqual([
      {
        treatment: 'ledger.general',
        stage: 'proposal',
        code: 'engine:TAX_LINE_UNEXPLAINED',
        message: 'Linia pe contul 4428 cere intrări fiscale.',
        issues: ['TAX_LINE_UNEXPLAINED'],
        // The refused proposal is withdrawn: its subject is free.
        withdrawn: true,
      },
    ]);
    expect(opening.entry!.date).toBe('2026-01-01');
    expect(opening.entry!.taxEntries).toEqual([
      {
        code: 'CARRIED',
        direction: 'input',
        base: '0.00',
        amount: '0.00',
        deductible: '34.20',
        exigibility: null,
        taxPeriod: null,
      },
    ]);
    // Each bank analytic opens on its own account; the partners' balances as their items, and
    // the 50.00 of C01's balance no invoice explains as an item without one.
    expect(
      opening.lines.map(
        (line) =>
          `${line.side} ${line.account} ${line.amount} ${
            line.item === null ? '-' : line.item === 'unallocated' ? 'unallocated' : line.item.id
          }`,
      ),
    ).toEqual([
      'D 628 500.00 -',
      'C 704 300.00 -',
      'C 1012 3502.00 -',
      'D 4428 34.20 -',
      'D 5311 1000.00 -',
      'D 6022 320.00 -',
      'D 5121.01 2000.00 -',
      'D 5121.02 500.00 -',
      'D 5121.03 50.00 -',
      'D 5125.01 75.00 -',
      'C 4423 100.00 -',
      `C 401 24.20 ${purchases.earlier.id}`,
      `C 401 119.00 ${purchases.earlierInconsistent.id}`,
      `D 4111 60.50 ${sales.earlierPerson.id}`,
      `C 401 605.00 ${purchases.earlierByBank.id}`,
      `C 401 242.00 ${purchases.earlierCredited.id}`,
      `D 4111 302.50 ${sales.earlierUnpaid.id}`,
      'D 4111 50.00 unallocated',
    ]);
    // The filing holds each treasury account itself: SAGA's balances are not needed.
    expect(opening.lines.some((line) => line.saga)).toBe(false);
    expect(opening.treasury).toEqual([]);
    expect(opening.codes).toEqual(['driver:OPENING_PARTNER_UNALLOCATED']);
    // An invoice whose document does not add up opens as an item without it; the others keep
    // theirs.
    // The person's invoice opens with its document: documents.record finds the party known by
    // the CNP, the item's.
    expect(opening.invoices.map((item) => `${item.id} ${item.unpaid} ${item.document}`)).toEqual([
      `${sales.earlierUnpaid.id} 302.50 true`,
      `${sales.earlierPerson.id} 60.50 true`,
      `${purchases.earlier.id} 24.20 true`,
      `${purchases.earlierInconsistent.id} 119.00 false`,
      `${purchases.earlierByBank.id} 605.00 true`,
      `${purchases.earlierCredited.id} 242.00 true`,
    ]);
    const of = (id: string) => opening.invoices.find((item) => item.id === id)!;
    expect(of(sales.earlierPerson.id).codes).toEqual([]);
    // The journal carries 4428 as one tax entry: FA-114's VAT on collection is not its own, so
    // its payment releases none, and the payment's comparison names why.
    expect(of(purchases.earlier.id).codes).toEqual(['driver:OPENING_DEFERRED_VAT_CARRIED']);
    const inconsistent = of(purchases.earlierInconsistent.id);
    // The driver's own finding, from the engine's checks.
    expect(inconsistent.codes).toEqual(['driver:OPENING_DOCUMENT_CHECK_FAILED']);
    expect(inconsistent.refusal?.code).toBe('driver:OPENING_DOCUMENT_CHECK_FAILED');
    expect(
      inconsistent.checks!.filter((check) => check.status === 'failed').map((check) => check.code),
    ).toEqual(['VAT_CATEGORIES']);
    expect(invoiceRun.summary.opening).toEqual({
      mode: 'year-start-shortcut',
      treatment: 'migration.journal',
      refused: { 'ledger.general': 'engine:TAX_LINE_UNEXPLAINED' },
      byCode: {
        'driver:OPENING_DEFERRED_VAT_CARRIED': 1,
        'driver:OPENING_DOCUMENT_CHECK_FAILED': 1,
        'driver:OPENING_PARTNER_UNALLOCATED': 1,
      },
      unread: {},
      lines: 18,
      fromSaga: 0,
      treasury: { used: 0, refused: {} },
      // Every account SAGA keeps that the filing holds itself agrees with SAGA's books.
      sagaCheck: { compared: 12, disagreed: 0 },
      items: { invoices: 6, withDocument: 5, unallocated: 1, carried: 0 },
      outsideDoubleEntry: 0,
      unknown: 0,
    });
  });

  test('a statement rendered from the journal for each mapped bank account', () => {
    const current = invoiceRun.statement('5121.01');
    expect(current.state).toBe('recorded');
    expect(current.field).toBe('C1');
    // The balances as the filings state them, on the account the mapping links to SAGA's 5121.01
    // (AccountID 51211: SAGA's code is in no filing).
    expect([current.balances, current.balanceRefusal, current.opening, current.closing]).toEqual([
      { source: 'filed', accounts: ['51211'] },
      null,
      '2000',
      '2101',
    ]);
    // SAGA pads the account on its rows: the statement finds them trimmed.
    expect(current.entries).toEqual([
      { noteId: '9201', date: '2026-09-10', amount: '-610.00' },
      { noteId: '9061', date: '2026-09-19', amount: '-500.00' },
      { noteId: '9101', date: '2026-09-25', amount: '1210.00' },
      { noteId: '9203', date: '2026-09-28', amount: '1.00' },
    ]);
    const text = current.evidence!.text.split('\n');
    expect(text[0]).toBe(
      'Extras de cont redat din jurnalul SAGA (tabela REGISTRU, contul 5121.01); nu este extrasul emis de bancă.',
    );
    expect(text[1]).toBe(
      `Contul bancar: ${syntheticIbans.C1} (câmpul C1 din tabela SOCIET), banca: Banca Sintetică`,
    );
    expect(text).toContain(
      'Sold inițial, din declarația D406 depusă pentru luna anterioară: 2000.00',
    );
    expect(text).toContain('Mișcarea 1: Nota contabilă SAGA 9201 din 2026-09-10, suma -610.00');
    expect(text).toContain(
      'Sold final, din declarația D406 depusă pentru luna extrasului: 2101.00',
    );
    // The filing pays 50.00 from 5121.02 (AccountID 51212) where SAGA's row pays 100.00.
    const other = invoiceRun.statement('5121.02');
    expect([other.state, other.codes, other.balances, other.evidence]).toEqual([
      'gap',
      ['driver:STATEMENT_UNBALANCED'],
      { source: 'filed', accounts: ['51212'] },
      null,
    ]);
    expect(invoiceRun.statement('5121.03')).toMatchObject({
      state: 'question',
      codes: ['driver:BANK_STATEMENT_MISSING'],
      field: null,
    });
    expect(invoiceRun.summary.bank).toEqual({
      accounts: 3,
      statements: {
        recorded: 1,
        byCode: { 'driver:BANK_STATEMENT_MISSING': 1, 'driver:STATEMENT_UNBALANCED': 1 },
        balances: { filed: 2, saga: 0, refused: {} },
      },
      movements: { recorded: 4, settled: 3 },
    });
  });

  test('a filed balance is read through the mapping, never by SAGA’s code', async () => {
    const august = readD406(
      new Uint8Array(await readFile(join(root, '.private/corpus/d406/2026-08.xml'))),
    );
    const mapping = mappingSchema.parse(
      JSON.parse(await readFile(join(root, `.private/mapping/${syntheticAlias}.json`), 'utf8')),
    );
    const chart = new Map(
      (await readSagaDump(join(root, 'dump'))).accounts.map((row) => [row.code, row.name]),
    );
    const links = (edit: (copy: typeof mapping) => void = () => {}, unsettled: string[] = []) => {
      const copy = structuredClone(mapping);
      edit(copy);
      return { view: new ReplayMapping(copy), chart, unsettled: new Set(unsettled) };
    };
    const entry = (copy: typeof mapping, id: string) =>
      copy.accounts.find((item) => item.sourceId === id)!;
    // No filed account has SAGA's code: only the mapping says which one is 5121.01.
    expect(filedAccounts(august, '5121.01')).toEqual([]);
    expect(filedBalance(august, '5121.01', links())).toEqual({ net: '2000', sources: ['51211'] });
    expect(filedBalance(august, '5311', links())).toEqual({ net: '1000', sources: ['5311'] });
    // Two filed accounts the mapping links to one SAGA account add up.
    const both = links((copy) => {
      const card = entry(copy, '51213');
      if (card.target.status === 'mapped') card.target.account.code = '5121.01';
    });
    expect(filedBalance(august, '5121.01', both)).toEqual({
      net: '2050',
      sources: ['51211', '51213'],
    });
    // A link a blocker names, or a filed account the mapping leaves unresolved, is not read.
    expect(filedBalance(august, '5121.01', links(undefined, ['51211']))).toEqual({
      code: 'FILED_MAPPING_UNCONFIRMED',
    });
    const unresolved = links((copy) => {
      entry(copy, '5311').target = { status: 'unresolved', reason: 'ACCOUNT_NOT_POSTABLE' };
    });
    expect(filedBalance(august, '5311', unresolved)).toEqual({ code: 'FILED_MAPPING_UNRESOLVED' });
    // No filed account is it: the statement looks for a filed synthetic instead.
    expect(filedBalance(august, '5121.09', links())).toBeNull();
  });

  test("the month's settlements go through the payment treatments, earlier invoices' too", () => {
    const run = invoiceRun;
    expect(
      Object.keys(run.files)
        .filter((path) => path.startsWith('settlements'))
        .sort(),
    ).toEqual(
      ['9003', '9009', '9010', '9014', '9061', '9062', '9101', '9102', '9201', '9204', '9205'].map(
        (id) => join('settlements', `note-${id}.json`),
      ),
    );
    expect(outcome(run.note('9009'))).toBe('posted - identical');
    const part = run.note('9010');
    expect(outcome(part)).toBe('posted - identical');
    expect(part.invoices).toEqual([
      {
        id: purchases.paidInPart.id,
        direction: 'purchase',
        amount: '200.00',
        opening: false,
        booked: true,
        leftOut: null,
        why: [],
      },
    ]);
    // August's invoice paid in cash, against its opening item. SAGA's note also releases its VAT
    // on collection, which the opening carried without it: the difference names that.
    const earlier = run.note('9014');
    expect(outcome(earlier)).toBe('posted - different:missing-line');
    expect(earlier.comparison).toMatchObject({ known: ['driver:OPENING_DEFERRED_VAT_CARRIED'] });
    expect(earlier.invoices.map((item) => [item.id, item.opening, item.booked])).toEqual([
      [purchases.earlier.id, true, true],
    ]);
    // Cash withdrawn from the bank: each note through 581, the bank's side from the statement.
    const withdrawn = run.note('9061');
    expect([withdrawn.purpose, withdrawn.kind, withdrawn.treatment, outcome(withdrawn)]).toEqual([
      'transfer',
      'bank',
      'bank.settle',
      'posted - identical',
    ]);
    expect(lines(withdrawn)).toEqual(['C 5121.01 500.00', 'D 581 500.00']);
    const deposited = run.note('9062');
    expect([deposited.purpose, deposited.kind, deposited.treatment, outcome(deposited)]).toEqual([
      'transfer',
      'cash',
      'cash.record',
      'posted - identical',
    ]);
    expect(lines(deposited)).toEqual(['D 5311 500.00', 'C 581 500.00']);
    expect(run.summary.settlements.byPurpose).toEqual({ invoices: 9, transfer: 2 });
    // A receipt by bank, settled from the rendered statement.
    const receipt = run.note('9101');
    expect(outcome(receipt)).toBe('posted - identical');
    expect([receipt.kind, receipt.treatment]).toEqual(['bank', 'bank.settle']);
    expect(lines(receipt)).toEqual(['D 5121.01 1210.00', 'C 4111 1210.00']);
    // August's invoice paid by bank, with the bank's fee on the same movement.
    const fee = run.note('9201');
    expect(outcome(fee)).toBe('posted - identical');
    expect(fee.invoices.map((item) => [item.id, item.opening])).toEqual([
      [purchases.earlierByBank.id, true],
    ]);
    expect(lines(fee)).toEqual(['C 5121.01 610.00', 'D 401 605.00', 'D 627 5.00']);
    expect(outcome(run.note('9204'))).toBe(
      'gap driver:STATEMENT_UNBALANCED not-comparable:not-posted',
    );
    // Whatever stops a settlement, an invoice the books hold no item of says why.
    const unmapped = run.note('9205');
    expect(outcome(unmapped)).toBe(
      'question driver:BANK_STATEMENT_MISSING not-comparable:not-posted',
    );
    expect(unmapped.invoices.map((item) => [item.id, item.leftOut, item.why])).toEqual([
      [sales.synthetic701.id, 'driver:INVOICE_NOT_POSTED', []],
    ]);
    expect(outcome(run.note('9102'))).toBe('posted - identical');
    expect(run.note('9102').direction).toBe('receipt');
    // The storno links: counted and left out; no earlier invoice is left out.
    expect(run.summary.settlements.leftOut).toEqual({ storno: 2 });
  });

  test('a purchase of TIP C is a receipt under the other assumption; without filings, no opening', () => {
    expect(receiptRun.code).toBe(0);
    const tipC = receiptRun.invoice('purchase', purchases.tipC.id);
    expect(tipC.assumptions).toEqual(['tipC=receipt', 'documentDate=DATA']);
    expect(tipC.input.document!.kind).toBe('receipt.received');
    expect(tipC.treatment).toBe('receipts.recognize');
    expect(outcome(tipC)).toBe('gap engine:DEDUCTION not-comparable:not-posted');
    expect(outcome(receiptRun.note('9009'))).toBe(
      'gap driver:INVOICE_NOT_POSTED not-comparable:not-posted',
    );
    // Without a stated category for 0%, the line at 0% is a question.
    expect(outcome(receiptRun.invoice('purchase', purchases.multiRate.id))).toBe(
      'question driver:ZERO_RATE_CATEGORY not-comparable:not-posted',
    );
    expect(receiptRun.summary.assumptions).toMatchObject({
      tipC: 'receipt',
      'zeroRate.purchase': 'unstated',
    });
    // No alias: no filing, so no opening and no balances for the statements.
    expect(receiptRun.summary.opening).toMatchObject({
      mode: 'none',
      treatment: null,
      byCode: { 'driver:OPENING_ALIAS_MISSING': 1 },
    });
    expect(receiptRun.statement('5121.01').codes).toEqual(['driver:STATEMENT_BALANCE_UNFILED']);
    // The balances' refusal names the filing missing first: August's, which opens the statement.
    expect(receiptRun.statement('5121.01').balanceRefusal).toEqual({
      code: 'driver:STATEMENT_BALANCE_UNFILED',
      date: '2026-08-31',
    });
    expect(outcome(receiptRun.note('9101'))).toBe(
      'gap driver:STATEMENT_BALANCE_UNFILED not-comparable:not-posted',
    );
    expect(outcome(receiptRun.invoice('purchase', purchases.creditOfEarlier.id))).toBe(
      'gap driver:CREDIT_ORIGINAL_OUTSIDE_MONTH not-comparable:not-posted',
    );
    // Without an opening, August's invoices have no item to settle: each says why.
    const earlier = receiptRun.note('9014');
    expect(outcome(earlier)).toBe(
      'gap driver:EARLIER_INVOICE_NOT_OPEN,driver:OPENING_ALIAS_MISSING not-comparable:not-posted',
    );
    expect(earlier.invoices.map((item) => [item.id, item.leftOut, item.why])).toEqual([
      [purchases.earlier.id, 'driver:EARLIER_INVOICE_NOT_OPEN', ['driver:OPENING_ALIAS_MISSING']],
    ]);
    expect(receiptRun.note('9201').invoices.map((item) => [item.leftOut, item.why])).toEqual([
      ['driver:EARLIER_INVOICE_NOT_OPEN', ['driver:OPENING_ALIAS_MISSING']],
    ]);
    // The storno links, August's one too: counted and left out.
    expect(receiptRun.summary.settlements.leftOut).toEqual({ storno: 2 });
  });

  test('stdout prints counts and codes only', () => {
    const summary = JSON.parse(invoiceRun.stdout) as MonthSummary;
    expect(summary).toEqual(invoiceRun.summary);
    expect(summary.assumptions).toMatchObject({ company: 'societ+stated', banks: 'stated' });
    expect(summary.invoices.byState).toEqual({ gap: 4, posted: 14, question: 2 });
    expect(summary.invoices.byCode).toEqual({
      'driver:CREDIT_ORIGINAL_UNKNOWN': 1,
      'driver:PARTNER_CNP_INVALID': 1,
      'driver:PARTNER_TAX_ID_MISSING': 1,
      'engine:ACCOUNTING_INVARIANT:party_cnp': 1,
      'engine:ACCOUNT_NOT_POSTABLE': 1,
      'engine:LINE_ZERO': 1,
    });
    expect(summary.invoices.byDirection).toEqual({
      purchase: { total: 14, byState: { gap: 1, posted: 11, question: 2 } },
      sale: { total: 6, byState: { gap: 3, posted: 3 } },
    });
    expect(summary.invoices.comparison).toEqual({
      byClass: { different: 3, identical: 10, 'not-comparable': 7 },
      byCause: { 'account-choice': 1, date: 1, 'vat-split': 1 },
      notComparable: { 'booking-ambiguous': 1, 'not-posted': 6 },
    });
    expect(summary.settlements.byState).toEqual({ gap: 1, posted: 9, question: 1 });
    expect(summary.settlements.byCode).toEqual({
      'driver:BANK_STATEMENT_MISSING': 1,
      'driver:STATEMENT_UNBALANCED': 1,
    });
    // No number, name, tax id, amount or account: no digit anywhere but in the counts.
    const strings = (value: unknown, keys: boolean): string[] =>
      typeof value === 'string'
        ? [value]
        : value && typeof value === 'object'
          ? Object.entries(value).flatMap(([key, inner]) => [
              ...(keys ? [key] : []),
              ...strings(inner, keys),
            ])
          : [];
    const printed = strings(summary, true);
    expect(printed.filter((value) => /\d/.test(value))).toEqual([]);
    // Nor a name, a partner code, a document number or an IBAN of the dump, in any case.
    const sources = strings(
      [purchases, sales, syntheticCompany, syntheticIbans, partnerNames],
      false,
    ).filter((source) => source.length > 3);
    const lower = invoiceRun.stdout.toLowerCase();
    expect(sources.filter((source) => lower.includes(source.toLowerCase()))).toEqual([]);
  });

  test('no record under --out carries a CNP, in any form', async () => {
    // The fixture's CNP with anything but a digit between any two of its digits (up to six
    // characters, a JSON escape included), also inside a longer number.
    const loose = new RegExp('1800101400016'.split('').join('[^0-9]{0,6}'));
    const leaks = (run: Run) => [
      ...Object.keys(run.files).filter((path) => loose.test(run.files[path]!)),
      ...(loose.test(run.stdout) ? ['stdout'] : []),
    ];
    expect(leaks(invoiceRun)).toEqual([]);
    // Where it was: the person's document and evidence, and the opening's invoice of the person.
    expect(invoiceRun.files[join('invoices', `sale-${sales.person.id}.json`)]).toContain(cnpMarker);
    // As SAGA may write the person's code, name or SAF-T id: the driver reads the person in each,
    // and no record keeps the CNP, the code as SAGA wrote it, or the fifteen digits of the SAF-T
    // id (03 and the CNP), the SAF-T id written as SAGA's own partner code included: no
    // identifier field holds that code, so only the codes the driver read hide it, SAGA's alone
    // in a run without filings. A code in groups that slashes or en dashes separate is no
    // person to the driver (nor to `cnpOfCode`), and its record still keeps no CNP.
    const unread = 'question driver:PARTNER_KIND_UNSUPPORTED';
    const forms: [string, Record<string, string>, ('none' | undefined)?, string?][] = [
      ['two spaces', { COD_FISCAL: '1800  1014  00016' }],
      ['spaced hyphens', { COD_FISCAL: '1800 - 1014 - 00016' }],
      ['tabs', { COD_FISCAL: '1800\t1014\t00016' }],
      ['no-break spaces', { COD_FISCAL: '1800\u00a01014\u00a000016' }],
      ['a line break between groups', { COD_FISCAL: '1800 1014\n00016' }],
      ['slashes', { COD_FISCAL: '1800/1014/00016' }, undefined, unread],
      ['en dashes', { COD_FISCAL: '1800\u20131014\u201300016' }, undefined, unread],
      ['a number before it in the name', { DENUMIRE: 'Ion Sintetic ap 2 1800101400016' }],
      ['the name, between slashes', { DENUMIRE: 'Ion Sintetic 1800/1014/00016' }],
      ['the name, between en dashes', { DENUMIRE: 'Ion Sintetic 1800\u20131014\u201300016' }],
      ['the name, a zero-width space inside', { DENUMIRE: 'Ion Sintetic 1800101\u200b400016' }],
      ['the SAF-T id', { C_SAFT: '031800101400016' }],
      ['the SAF-T id in groups between slashes', { C_SAFT: '03/1800/1014/00016' }],
      ['the SAF-T id, a zero-width space inside', { C_SAFT: '031800101\u200b400016' }],
      ['the SAF-T id as the partner code', { COD: '031800101400016' }],
      ['the same, without filings', { COD: '031800101400016' }, 'none'],
      [
        'the SAF-T id as the partner code, in groups between en dashes',
        { COD: '03\u20131800\u20131014\u201300016' },
      ],
    ];
    for (const [label, change, filings, expected = 'posted -'] of forms) {
      const variant = await repository({}, (data) => {
        Object.assign(
          data.CLIENTI!.find((row) => row.COD === 'C03')!,
          change,
        );
        // The invoice's head repeats the partner's code and name.
        for (const head of data.IESIRI!)
          if (head.COD === 'C03')
            Object.assign(
              head,
              change.COD ? { COD: change.COD } : {},
              change.DENUMIRE ? { DENUMIRE: change.DENUMIRE } : {},
            );
      });
      const run = await booked(
        variant,
        '.private/forms',
        stated,
        filings === 'none' ? { alias: null } : {},
      );
      const record = run.invoice('sale', sales.person.id);
      expect(`${label}: ${record.state} ${record.codes.join(',') || '-'} ${leaks(run)}`).toBe(
        `${label}: ${expected} `,
      );
    }
    // Every form `cnpOfCode` reads, line breaks between groups or inside one included, invisible
    // format characters (a zero-width space, a soft hyphen), and one after a number in a name.
    expect(
      [
        '1800101400016',
        '1 800101 400016',
        '1.800101.400016',
        '1800101-400016',
        '1800  1014  00016',
        '1800 - 1014 - 00016',
        '1800\t1014\t00016',
        '1800\u00a01014\u00a000016',
        '1800 1014\n00016',
        '1800101\r\n400016',
        '1800101\u200b400016',
        '1800\u00ad1014\u00ad00016',
        'Ion Sintetic ap 2 1800101400016',
      ].map((text) => redactCnpText(text)),
    ).toEqual([...Array<string>(12).fill(cnpMarker), `Ion Sintetic ap 2 ${cnpMarker}`]);
    // Thirteen digits that are no CNP stay, and in free text digits written together in a longer
    // number keep their place; groups of a longer number that are a CNP go. A slash or an en dash
    // separates two numbers in free text (a date, a range): a CNP written with them there stays,
    // unless it is a code the driver keeps out.
    const kept =
      '1234567890123 0000000000000 18001014000161 Factura 21800101400016 RO49 SINT 1800 1014 0001 6000 Cod 1800/1014/00016 1800\u20131014\u201300016';
    expect(redactCnpText(kept)).toBe(kept);
    expect(
      ['FV-1800101400016-2', '1800101400016/2026', 'CH93 0076 1800 1014 0001 6'].map((text) =>
        redactCnpText(text),
      ),
    ).toEqual([`FV-${cnpMarker}-2`, `${cnpMarker}/2026`, `CH93 0076 ${cnpMarker}`]);
    // An identifier field loses a CNP even inside a longer number and whatever separates its
    // groups: any character that is neither a letter nor a digit. A key is redacted too.
    expect(
      [
        '1800_1014_00016',
        '1800,1014,00016',
        '(1800) 1014 00016',
        '1800:1014:00016',
        '1800|1014|00016',
        '1800\u00b71014\u00b700016',
        '1800\u22121014\u221200016',
        '031800101\u200b400016',
      ].map((taxId) => redactCnps({ taxId }).taxId),
    ).toEqual([
      ...Array<string>(2).fill(cnpMarker),
      `(${cnpMarker}`,
      ...Array<string>(4).fill(cnpMarker),
      `03${cnpMarker}`,
    ]);
    expect(
      redactCnps<unknown>({
        '1800 1014 00016': { saftId: '031800101400016', number: '031800101400016' },
        citations: { 'customer.taxId': { text: 'Cod 031800101400016' } },
        partner: {
          taxId: '1800/1014/00016',
          printedTaxId: 'RO 1800 \u2013 1014 \u2013 00016',
          saftId: '03/1800/1014/00016',
          partnerCode: '03\u20131800\u20131014\u201300016',
          name: 'Cod 1800/1014/00016',
        },
      }),
    ).toEqual({
      [cnpMarker]: { saftId: `03${cnpMarker}`, number: '031800101400016' },
      citations: { 'customer.taxId': { text: `Cod 03${cnpMarker}` } },
      partner: {
        taxId: cnpMarker,
        printedTaxId: `RO ${cnpMarker}`,
        saftId: `03/${cnpMarker}`,
        partnerCode: `03\u2013${cnpMarker}`,
        name: 'Cod 1800/1014/00016',
      },
    });
    // A CNP the driver keeps out goes however a text writes it, free text included; one held by
    // a code as SAGA wrote it too.
    expect(
      redactCnps(
        {
          name: 'Ion Sintetic 1800/1014/00016',
          details: 'Ion Sintetic 1800 \u2013 1014 \u2013 00016',
        },
        ['1800101400016'],
      ),
    ).toEqual({ name: `Ion Sintetic ${cnpMarker}`, details: `Ion Sintetic ${cnpMarker}` });
    expect(redactCnps(['Ion Sintetic 1800\u20131014\u201300016'], ['RO 1800/1014/00016'])).toEqual([
      `Ion Sintetic ${cnpMarker}`,
    ]);
    // Every time it stands in a text, with any character that is neither a letter nor a digit
    // between its digits; and inside a longer number too.
    const known = ['1800101400016'];
    expect(
      [
        'A 1800/1014/00016 B 1800/1014/00016',
        'Ion Sintetic 1800_1014_00016',
        'Ion Sintetic 1800101\u200b400016',
        'Factura 21800101400016',
      ].map((text) => redactCnpText(text, false, known)),
    ).toEqual([
      `A ${cnpMarker} B ${cnpMarker}`,
      `Ion Sintetic ${cnpMarker}`,
      `Ion Sintetic ${cnpMarker}`,
      `Factura 2${cnpMarker}`,
    ]);
    // The codes the driver keeps out are read as identifier fields are.
    expect(
      ['03/1800/1014/00016', '1800\u20131014\u201300016', 'RO 1800/1014/0001'].map(cnpsIn),
    ).toEqual([['1800101400016'], ['1800101400016'], []]);
    // The codes the driver read as a person's go whole, as SAGA wrote them.
    expect(redactCnps(['Cod: CNP 1800/1014/00016.'], ['CNP 1800/1014/00016'])).toEqual([
      `Cod: ${cnpMarker}.`,
    ]);
  }, 120_000);

  test('every file under --out is the owner’s alone, the engine’s too', async () => {
    const out = join(root, '.private/month');
    const wrong: string[] = [];
    const walk = async (path: string) => {
      for (const entry of await readdir(path, { withFileTypes: true })) {
        const full = join(path, entry.name);
        const mode = (await lstat(full)).mode & 0o777;
        if (mode !== (entry.isDirectory() ? 0o700 : 0o600))
          wrong.push(`${relative(out, full)} ${mode.toString(8)}`);
        if (entry.isDirectory()) await walk(full);
      }
    };
    await walk(out);
    expect(wrong).toEqual([]);
    expect((await stat(out)).mode & 0o777).toBe(0o700);
    expect((await readdir(join(out, 'engine'))).length).toBeGreaterThan(0);
  });

  test('--out holding files is refused, unless --replace', async () => {
    expect(await runMonth(root, '.private/again', stated)).toEqual({
      code: 1,
      stdout: '',
      stderr: 'SAGA_MONTH_OUTPUT_NOT_EMPTY\n',
    });
    const replaced = await runMonth(root, '.private/again', stated, { extra: ['--replace'] });
    expect([replaced.code, replaced.stdout]).toEqual([0, rerun.stdout]);
  });

  test('--out, the dump or the assumptions reached through a symlink are refused', async () => {
    await mkdir(join(root, '.private/real'), { recursive: true });
    await symlink(join(root, '.private/real'), join(root, '.private/linked'));
    expect((await runMonth(root, '.private/linked', stated)).stderr).toBe(
      'MAPPING_OUTPUT_UNSAFE\n',
    );
    // The dump named by a link to the folder the output would be in.
    await cp(join(root, 'dump'), join(root, '.private/dump-copy'), { recursive: true });
    await symlink(join(root, '.private/dump-copy'), join(root, 'dump-link'));
    expect(
      (await runMonth(root, '.private/dump-copy/out', stated, { dump: 'dump-link' })).stderr,
    ).toBe('SAGA_MONTH_OUTPUT_OVERLAP\n');
    await writeFile(join(root, '.private/real.json'), JSON.stringify(stated));
    await symlink(join(root, '.private/real.json'), join(root, '.private/link.json'));
    expect(
      (await runMonth(root, '.private/t', null, { extra: ['--assumptions', '.private/link.json'] }))
        .stderr,
    ).toBe('ASSUMPTION_FILE_UNSAFE\n');
  });

  test('a SAGA id that is no safe file name stops the records', async () => {
    const out = join(root, '.private/unsafe');
    await mkdir(out, { recursive: true, mode: 0o700 });
    const records = {
      opening: {},
      statements: [],
      invoices: [{ id: '../1001', direction: 'purchase' }],
      settlements: [],
      summary: {},
    } as unknown as MonthRun;
    await expect(writeMonthRun(out, records)).rejects.toThrow(
      new MonthError('SAGA_MONTH_ID_UNSAFE'),
    );
  });

  test('a proposal is a question only when every block asks one', async () => {
    // The month with the products sold on 7588, an account invoices.recognize refuses for a sale
    // (ACCOUNT, a block that asks nothing), next to the VAT status nobody stated.
    await writeMonthDump(join(root, 'dump-no-status'), true, (data) => {
      const line = data.IES_DET!.find((row) => row.ID_IESIRE === sales.products.id)!;
      line.CONT = '7588';
    });
    const run = await booked(
      root,
      '.private/no-status',
      { ...stated, vat: { period: 'monthly', cash: 'no' } },
      { dump: 'dump-no-status' },
    );
    expect(outcome(run.invoice('sale', sales.services.id))).toBe(
      'question engine:DETERMINATION_MISSING not-comparable:not-posted',
    );
    expect(outcome(run.invoice('sale', sales.person.id))).toBe(
      'question engine:DETERMINATION_MISSING not-comparable:not-posted',
    );
    // Answering the question would not let it through: the invoice is a gap.
    expect(outcome(run.invoice('sale', sales.products.id))).toBe(
      'gap engine:ACCOUNT,engine:DETERMINATION_MISSING not-comparable:not-posted',
    );
  });

  test('a failure the engine does not type stops the run: it is no outcome', async () => {
    const running = bookDirect(join(root, 'dump'), 'saga-month:defect', {
      through: (operation) => {
        if (operation === 'parties.create') throw new Error('defect');
      },
    });
    await expect(running).rejects.toThrow('defect');
  });

  test('an opening item keeps no document the engine records under another party', async () => {
    // As the engine recorded a person's document before it found the person by the CNP: without
    // a party.
    const filings = await readFilings(root, syntheticAlias, undefined, syntheticCompany.cui, {
      previousMonth: '2026-08',
      month: '2026-09',
      previousEnd: '2026-08-31',
      last: '2026-09-30',
    });
    const run = await bookDirect(join(root, 'dump'), 'saga-month:another-party', {
      filings,
      answer: (operation, body, result) =>
        operation === 'documents.record' &&
        (body as { body: { number: string } }).body.number === sales.earlierPerson.number
          ? { ...(result as object), partyId: null }
          : result,
    });
    const item = run.opening.invoices.find((invoice) => invoice.id === sales.earlierPerson.id)!;
    expect([item.document, item.codes]).toEqual([false, ['driver:OPENING_DOCUMENT_PARTY']]);
    expect(run.summary.opening.items.withDocument).toBe(4);
  });

  test('two runs give byte-identical output', () => {
    expect(rerun.stdout).toBe(invoiceRun.stdout);
    expect(Object.keys(rerun.files)).toEqual(Object.keys(invoiceRun.files));
    for (const [path, content] of Object.entries(invoiceRun.files))
      expect(`${path}\n${rerun.files[path]}`).toBe(`${path}\n${content}`);
  });

  test('--out outside .private/, or an assumptions file outside it, is refused', async () => {
    const outside = await runMonth(root, 'month', stated);
    expect(outside).toEqual({ code: 1, stdout: '', stderr: 'MAPPING_OUTPUT_OUTSIDE_PRIVATE\n' });
    await expect(lstat(join(root, 'month'))).rejects.toThrow();
    expect((await runMonth(root, '.private', stated)).stderr).toBe(
      'MAPPING_OUTPUT_OUTSIDE_PRIVATE\n',
    );
    expect((await runMonth(root, '.private/y', stated, { path: 'assumptions.json' })).stderr).toBe(
      'ASSUMPTION_FILE_OUTSIDE_PRIVATE\n',
    );
    expect(
      (
        await runMonth(root, '.private/w', stated, {
          alias: null,
          extra: ['--lab-assumptions', '.private/lab.json'],
        })
      ).stderr,
    ).toBe('SAGA_MONTH_USAGE\n');
    expect((await runMonth(root, '.private/v', stated, { alias: 'altul' })).stderr).toBe(
      'MAPPING_MISSING\n',
    );
  });

  test('the company is SOCIET’s: a stated one must agree, and a dump without SOCIET needs one', async () => {
    const other = { ...stated, company: { ...syntheticCompany, name: 'Altă Companie SRL' } };
    expect(await runMonth(root, '.private/x', other)).toEqual({
      code: 1,
      stdout: '',
      stderr: 'MONTH_COMPANY_MISMATCH\n',
    });
    expect((await runMonth(root, '.private/z', null, { dump: 'dump-without-societ' })).stderr).toBe(
      'MONTH_COMPANY_UNSTATED\n',
    );
  });

  test('a mapping with decisions unconfirmed opens nothing', async () => {
    const blocked = await repository({ confirmed: false });
    const run = await booked(blocked, '.private/blocked', stated);
    expect(run.code).toBe(0);
    expect(run.summary.opening).toMatchObject({
      mode: 'none',
      byCode: { 'driver:OPENING_MAPPING_BLOCKED': 1 },
    });
    // The filed bank accounts' link to SAGA's is a person's decision not yet confirmed: their
    // balances are not read.
    for (const account of ['5121.01', '5121.02'])
      expect([run.statement(account).codes, run.statement(account).balanceRefusal]).toEqual([
        ['driver:STATEMENT_BALANCE_UNFILED'],
        { code: 'driver:FILED_MAPPING_UNCONFIRMED', date: '2026-08-31' },
      ]);
    expect(run.summary.bank.statements.balances).toEqual({
      filed: 0,
      saga: 0,
      refused: { 'driver:FILED_MAPPING_UNCONFIRMED': 2 },
    });
    expect(outcome(run.note('9014'))).toBe(
      'gap driver:EARLIER_INVOICE_NOT_OPEN,driver:OPENING_MAPPING_BLOCKED not-comparable:not-posted',
    );
    expect(run.summary.settlements.leftOut).toEqual({ storno: 2 });
  }, 60_000);
});

describe('bank and cash filed only as their synthetics', () => {
  let exactRoot: string;
  let exact: Run;
  let off: Run;
  beforeAll(async () => {
    exactRoot = await repository({ treasury: 'synthetic' });
    exact = await booked(exactRoot, '.private/month', stated);
    off = await booked(await repository({ treasury: 'synthetic-off' }), '.private/month', stated);
  }, 120_000);

  test("SAGA's balance at the year's start is DEB_INIT less CRED_INIT; PREC is never added", async () => {
    const openings = (await readAccountOpenings(join(exactRoot, 'dump')))!;
    // CONTURI repeats each balance in DEB_PREC and CRED_PREC: adding them would count it twice.
    expect(
      ['5121.01', '5121.02', '5121.03', '5311', '1012', '6022'].map((code) =>
        openings.balances.get(code),
      ),
    ).toEqual(['2000', '500', '0', '1050', '-3502', '0']);
    // The one row whose PREC differs from its INIT has no balance, and says why.
    expect(openings.balances.has('5125.01')).toBe(false);
    expect([...openings.refused]).toEqual([['5125.01', 'SAGA_OPENING_AMBIGUOUS']]);
  });

  test("SAGA's own accounts open the banks and the cash desk when they sum to the filing", () => {
    expect(exact.code).toBe(0);
    // 531 takes no entries and 5121 holds three accounts: each opens at SAGA's balance.
    expect(
      exact.opening.lines
        .filter((line) => line.saga)
        .map((line) => `${line.side} ${line.account} ${line.amount}`),
    ).toEqual(['D 5311 1000.00', 'D 5121.01 2000.00', 'D 5121.02 500.00', 'D 5121.03 50.00']);
    // 5125.01's CONTURI row is ambiguous: its synthetic opens whole, on 5125.
    expect(exact.opening.lines.filter((line) => line.account.startsWith('5125'))).toEqual([
      { account: '5125', side: 'D', amount: '75.00', item: null, saga: false },
    ]);
    expect(exact.opening.codes).toEqual([
      'driver:OPENING_PARTNER_UNALLOCATED',
      'driver:OPENING_TREASURY_UNSPLIT',
    ]);
    expect(exact.opening.treasury).toEqual([
      { account: '5121.01', synthetic: '5121', outcome: 'used' },
      { account: '5121.02', synthetic: '5121', outcome: 'used' },
      { account: '5121.03', synthetic: '5121', outcome: 'used' },
      { account: '5125.01', synthetic: '5125', outcome: 'driver:SAGA_OPENING_AMBIGUOUS' },
      { account: '5311', synthetic: '531', outcome: 'used' },
    ]);
    // SAGA's year-start formula is trusted because every account SAGA keeps that the filing holds
    // itself agrees with SAGA's books.
    expect(exact.summary.opening).toMatchObject({
      treatment: 'migration.journal',
      fromSaga: 4,
      treasury: { used: 4, refused: { 'driver:SAGA_OPENING_AMBIGUOUS': 1 } },
      sagaCheck: { compared: 8, disagreed: 0 },
      byCode: {
        'driver:OPENING_DEFERRED_VAT_CARRIED': 1,
        'driver:OPENING_DOCUMENT_CHECK_FAILED': 1,
        'driver:OPENING_PARTNER_UNALLOCATED': 1,
        'driver:OPENING_TREASURY_UNSPLIT': 1,
      },
    });
    // August's invoice paid in cash, against its item, from the cash desk SAGA opened.
    expect(exact.note('9014').state).toBe('posted');
  });

  test("each statement's balances are SAGA's, checked against the filed synthetic", () => {
    const current = exact.statement('5121.01');
    expect([current.state, current.balances, current.opening, current.closing]).toEqual([
      'recorded',
      { source: 'saga', synthetic: '5121' },
      '2000',
      '2101',
    ]);
    const text = current.evidence!.text.split('\n');
    expect(text).toContain(
      'Sold inițial, calculat din evidența SAGA (soldul de la începutul anului din tabela CONTURI și rândurile tabelei REGISTRU) și confruntat cu soldul contului 5121 din declarația D406 depusă pentru luna anterioară: 2000.00',
    );
    expect(text).toContain(
      'Sold final, calculat din evidența SAGA (soldul de la începutul anului din tabela CONTURI și rândurile tabelei REGISTRU) și confruntat cu soldul contului 5121 din declarația D406 depusă pentru luna extrasului: 2101.00',
    );
    // 5121.02 closes at SAGA's row: the filing no longer says otherwise.
    const other = exact.statement('5121.02');
    expect([other.state, other.opening, other.closing, other.balanceRefusal]).toEqual([
      'recorded',
      '500',
      '400',
      null,
    ]);
    expect(outcome(exact.note('9204'))).toBe('posted - identical');
    expect(exact.summary.bank.statements).toEqual({
      recorded: 2,
      byCode: { 'driver:BANK_STATEMENT_MISSING': 1 },
      balances: { filed: 0, saga: 2, refused: {} },
    });
  });

  test('a filed synthetic SAGA does not sum to keeps its balance, and the statements none', () => {
    expect(off.code).toBe(0);
    // 10.00 apart on both dates: 5121 opens whole on the synthetic; the cash desk still splits.
    expect(off.opening.codes).toEqual([
      'driver:OPENING_PARTNER_UNALLOCATED',
      'driver:OPENING_TREASURY_UNSPLIT',
      'driver:OPENING_TREASURY_UNSPLIT',
    ]);
    expect(
      off.opening.lines
        .filter((line) => line.account.startsWith('5'))
        .map((line) => `${line.side} ${line.account} ${line.amount} ${line.saga}`),
    ).toEqual(['D 5311 1000.00 true', 'D 5121 2560.00 false', 'D 5125 75.00 false']);
    expect(off.summary.opening.treasury).toEqual({
      used: 1,
      refused: { 'driver:SAGA_OPENING_AMBIGUOUS': 1, 'driver:SAGA_SPLIT_UNEQUAL': 3 },
    });
    // Each statement says why: SAGA's accounts do not make up the filed 5121 at the month's start.
    for (const account of ['5121.01', '5121.02'])
      expect([
        off.statement(account).state,
        off.statement(account).codes,
        off.statement(account).balanceRefusal,
      ]).toEqual([
        'gap',
        ['driver:STATEMENT_BALANCE_UNFILED'],
        { code: 'driver:SAGA_SPLIT_UNEQUAL', date: '2026-08-31' },
      ]);
    expect(off.summary.bank.statements.balances).toEqual({
      filed: 0,
      saga: 0,
      refused: { 'driver:SAGA_SPLIT_UNEQUAL': 2 },
    });
    expect(outcome(off.note('9101'))).toBe(
      'gap driver:STATEMENT_BALANCE_UNFILED not-comparable:not-posted',
    );
  });
});

describe('the comparison of an entry with its note', () => {
  const entry = (...items: string[]): EntryLine[] =>
    items.map((item) => {
      const [side, account, amount] = item.split(' ') as ['D' | 'C', string, string];
      return { side, account, amount };
    });
  const causes = (engine: EntryLine[], note: EntryLine[]) => {
    const result = compareLines(engine, note);
    return result.class === 'different' ? result.causes : result.class;
  };
  const invoice = ['D 6022 100.00', 'D 4426 21.00', 'C 401 121.00'];

  test("a partner's control account compares at the SAGA analytic its party is booked on", () => {
    const note = entry('D 6022 100.00', 'C 401.00001 100.00', 'D 4426 21.00', 'C 401.00001 21.00');
    const onPartner = (partner: string | null) =>
      entry(...invoice).map((line) => (line.account === '401' ? { ...line, partner } : line));
    expect(causes(onPartner('401.00001'), note)).toBe('identical');
    // Booked on another partner, or on one SAGA books on no analytic of 401: not the same.
    expect(causes(onPartner('401.00002'), note)).toEqual(['analytic']);
    expect(causes(onPartner(null), note)).toEqual(['analytic']);
    // A VAT account is compared as booked, analytic included.
    expect(
      causes(entry('D 4426.01 21.00', 'C 401 21.00'), entry('D 4426 21.00', 'C 401 21.00')),
    ).toEqual(['analytic']);
  });

  test('each cause on its own: rounding to 0.05, zero sums, sides, the VAT split, the date', () => {
    expect(
      causes(entry(...invoice), entry('D 6022 100.10', 'D 4426 21.00', 'C 401 121.10')),
    ).toEqual(['amount']);
    // Lines that add up to nothing are none.
    expect(causes(entry(...invoice, 'D 635 1.00', 'D 635 -1.00'), entry(...invoice))).toBe(
      'identical',
    );
    // A difference is paired only with one on its own side.
    expect(
      causes(entry('D 6022 100.00', 'C 401 100.00'), entry('D 6028 100.00', 'C 401 100.00')),
    ).toEqual(['account-choice']);
    expect(
      causes(
        entry('D 6022 100.00', 'C 401 100.00'),
        entry('D 6022 100.00', 'C 401 100.00', 'D 6028 5.00', 'C 6029 -5.00'),
      ),
    ).toEqual(['missing-line']);
    // VAT moved to another expense account is not only a VAT split.
    expect(
      causes(entry(...invoice), entry('D 6028 110.50', 'D 4426 10.50', 'C 401 121.00')),
    ).toEqual(['account-choice', 'vat-split']);
    // A row SAGA's note cannot be read from: no lines.
    expect(noteLines([{ debitAccount: null, creditAccount: '401', amount: '1.00' }])).toBeNull();
    const lines = entry(...invoice);
    expect(
      compareEntry({ date: '2026-09-02', lines }, { dates: ['2026-09-02'], lines }, 'monthly'),
    ).toMatchObject({ class: 'identical' });
    expect(
      compareEntry({ date: '2026-08-28', lines }, { dates: ['2026-09-02'], lines }, 'quarterly'),
    ).toMatchObject({
      class: 'different',
      causes: ['date'],
      differences: [
        { cause: 'date', dates: { engine: '2026-08-28', note: '2026-09-02', another: 'month' } },
      ],
    });
  });

  test('each cause of the closed list', () => {
    expect(
      causes(entry(...invoice), entry('C 6022 -100.00', 'C 4426 -21.00', 'D 401 -121.00')),
    ).toEqual(['side']);
    expect(
      causes(entry(...invoice), entry('D 6022 100.00', 'D 4428 21.00', 'C 401 121.00')),
    ).toEqual(['cash-vat-timing']);
    expect(
      causes(entry('D 628.01 100.00', 'C 401 100.00'), entry('D 628.02 100.00', 'C 401 100.00')),
    ).toEqual(['analytic']);
    expect(
      causes(entry(...invoice), entry('D 6028 100.00', 'D 4426 21.00', 'C 401 121.00')),
    ).toEqual(['account-choice']);
    expect(
      causes(entry(...invoice), entry('D 6022 110.50', 'D 4426 10.50', 'C 401 121.00')),
    ).toEqual(['vat-split']);
    expect(
      causes(entry(...invoice), entry('D 6022 100.01', 'D 4426 21.00', 'C 401 121.01')),
    ).toEqual(['rounding']);
    expect(causes(entry(...invoice, 'D 635 1.00', 'C 401 1.00'), entry(...invoice))).toEqual([
      'extra-line',
      'amount',
    ]);
    expect(causes(entry(...invoice), entry(...invoice, 'D 6588 3.00', 'C 462 3.00'))).toEqual([
      'missing-line',
    ]);
    expect(
      causes(entry(...invoice), entry('D 6022 90.00', 'D 4426 21.00', 'C 401 111.00')),
    ).toEqual(['amount']);
  });
});

describe('the edge of each rule the driver keeps', () => {
  let edge: Run;
  let receipts: Run;
  beforeAll(async () => {
    const root = await repository({}, edgeMonth);
    edge = await booked(root, '.private/edge', stated);
    receipts = await booked(root, '.private/edge-receipts', { ...stated, tipC: 'receipt' });
  }, 120_000);
  const e = edgePurchases;

  test('an invoice the driver cannot read for certain is a question, never a guess', () => {
    expect(edge.code).toBe(0);
    const expected: [string, string][] = [
      // Two invoices whose storno links name the same credit note.
      [e.storno.id, 'question driver:CREDIT_ORIGINAL_AMBIGUOUS not-comparable:not-posted'],
      [e.partnerTwice.id, 'question driver:PARTNER_AMBIGUOUS not-comparable:not-posted'],
      [e.typeZ.id, 'question driver:DOCUMENT_TYPE_UNREAD not-comparable:not-posted'],
      [e.unknownAccount.id, 'question driver:ACCOUNT_NOT_IN_CHART not-comparable:not-posted'],
      // Booked in September on a document of August: the lines agree, the day and the VAT
      // period do not.
      [e.augustDocument.id, 'posted - different:date'],
    ];
    for (const [id, line] of expected)
      expect(`${id} ${outcome(edge.invoice('purchase', id))}`).toBe(`${id} ${line}`);
    const dated = edge.invoice('purchase', e.augustDocument.id).comparison;
    expect(dated.class === 'different' && dated.differences).toEqual([
      {
        cause: 'date',
        lines: [],
        dates: { engine: '2026-08-28', note: '2026-09-02', another: 'vat-period' },
      },
    ]);
  });

  test('a settlement the driver cannot book whole is refused whole, with its reason', () => {
    const expected: [string, string][] = [
      // One cash note for a posted invoice and one of TIP Z: neither is settled.
      ['9031', 'question driver:INVOICE_NOT_POSTED not-comparable:not-posted'],
      ['9035', 'gap driver:MOVEMENT_UNEXPLAINED not-comparable:not-posted'],
      ['9036', 'gap driver:MOVEMENT_UNEXPLAINED not-comparable:not-posted'],
      ['9037', 'gap driver:MOVEMENT_AMBIGUOUS not-comparable:not-posted'],
      ['9038', 'gap driver:SETTLEMENT_SEVERAL_PARTIES not-comparable:not-posted'],
      ['9040', 'question driver:CASH_DOCUMENT_NUMBER_MISSING not-comparable:not-posted'],
      ['9045', 'gap driver:SETTLEMENT_NEGATIVE not-comparable:not-posted'],
      ['9046', 'question driver:SETTLEMENT_ACCOUNT_AMBIGUOUS not-comparable:not-posted'],
      ['9055', 'posted - not-comparable:note-shared-outside'],
      ['9056', 'posted - not-comparable:note-shared-outside'],
      ['9057', 'gap driver:BANK_ACCOUNT_UNSUPPORTED not-comparable:not-posted'],
      ['9058', 'posted - identical'],
      ['9059', 'gap driver:MOVEMENT_UNEXPLAINED not-comparable:not-posted'],
    ];
    for (const [id, line] of expected)
      expect(`${id} ${outcome(edge.note(id))}`).toBe(`${id} ${line}`);
    expect(edge.note('9031').invoices.map((item) => [item.id, item.booked, item.leftOut])).toEqual([
      [e.typeZ.id, false, 'driver:INVOICE_NOT_POSTED'],
      [e.paidWithTypeZ.id, false, null],
    ]);
    // The desk's fee on the payment's note is booked with it.
    expect(lines(edge.note('9058'))).toEqual(['C 5311 123.00', 'D 401 121.00', 'D 627 2.00']);
    // An October invoice the note also settles is left out, and named.
    expect(edge.note('9055').leftOut).toEqual([
      { id: e.bankLater.id, direction: 'purchase', reason: 'later-invoice' },
    ]);
  });

  test("the engine's cash desk below zero where SAGA's is not: the inflows the run did not book", () => {
    const paid = edge.note('9054');
    expect(outcome(paid)).toBe(
      'gap driver:CASH_INFLOW_NOT_BOOKED,engine:CASH_NEGATIVE not-comparable:not-posted',
    );
    // SAGA's notes that took money into the desk up to that day: the deposit from 4551, and the
    // customer's money on a payment's note the run refused.
    expect(paid.inflows).toEqual([
      { kind: 'Registru casa', debit: '5311', credit: '4111.00001', notes: 1, amount: '5.00' },
      { kind: 'Registru casa', debit: '5311', credit: '4551', notes: 1, amount: '6000.00' },
    ]);
  });

  test('a partner whose filed balance its unpaid invoices exceed opens at the balance alone', () => {
    const unfiled = edge.opening.invoices.find((item) => item.id === e.augustUnfiled.id)!;
    expect([unfiled.item, unfiled.document, unfiled.codes]).toEqual([
      false,
      false,
      ['driver:OPENING_PARTNER_CONFLICT'],
    ]);
    expect(
      edge.opening.lines.some(
        (line) =>
          line.account === '401' &&
          line.item !== null &&
          line.item !== 'unallocated' &&
          line.item.id === e.augustUnfiled.id,
      ),
    ).toBe(false);
    expect(outcome(edge.note('9030'))).toBe(
      'gap driver:EARLIER_INVOICE_NOT_OPEN,driver:OPENING_PARTNER_CONFLICT not-comparable:not-posted',
    );
    // SAGA's 5121.1 has the digits of the filed 51211, which a person linked to 5121.01: the
    // link holds, and the driver says it saw both.
    expect(edge.opening.codes).toContain('driver:OPENING_MAPPING_DIGITS_CONFLICT');
    expect(edge.opening.lines.filter((line) => line.account.startsWith('5121'))).toEqual([
      { account: '5121.01', side: 'D', amount: '2000.00', item: null, saga: false },
      { account: '5121.02', side: 'D', amount: '500.00', item: null, saga: false },
      { account: '5121.03', side: 'D', amount: '50.00', item: null, saga: false },
    ]);
    // August's invoice moves SAGA's 6022 away from the filing's.
    expect(edge.summary.opening.sagaCheck).toEqual({ compared: 12, disagreed: 1 });
  });

  test('cash SAGA takes from the bank without 581 is one entry, and pays what needs it', () => {
    // SAGA books the withdrawal as 5311 = 5121.01: the bank's side settles the statement's
    // movement with the desk on its line, the same entry as SAGA's note.
    const withdrawn = edge.note('9067');
    expect([
      withdrawn.purpose,
      withdrawn.kind,
      withdrawn.direction,
      withdrawn.treatment,
      outcome(withdrawn),
    ]).toEqual(['transfer', 'bank', 'payment', 'bank.settle', 'posted - identical']);
    expect(lines(withdrawn)).toEqual(['C 5121.01 1000.00', 'D 5311 1000.00']);
    // The engine's desk could not pay 6000.00 that day without it.
    const paid = edge.note('9066');
    expect([outcome(paid), paid.acknowledged]).toEqual(['posted - identical', ['CASH_LIMIT']]);
  });

  test('a conflicted invoice paid while the opening is refused names both', async () => {
    const root = await repository(
      { variant: { august: { '4427': '-63.00', '1012': '-3439.00' } } },
      edgeMonth,
    );
    const run = await booked(root, '.private/refused', stated);
    expect(run.opening.codes).toContain('driver:OPENING_REFUSED');
    expect(outcome(run.note('9030'))).toBe(
      'gap driver:EARLIER_INVOICE_NOT_OPEN,driver:OPENING_PARTNER_CONFLICT,driver:OPENING_REFUSED not-comparable:not-posted',
    );
  }, 60_000);

  test("a deposit SAGA books directly is not booked when it would empty the engine's desk", async () => {
    // 6000.00 taken from the desk to the bank on the 19th, the day the 4551 money came into
    // SAGA's desk on a note the run does not book (9053), after 100.00 withdrawn on the 18th; the
    // bank pays out the rest on the 26th.
    const root = await repository({}, (data) => {
      edgeMonth(data);
      data.REGISTRU!.push(
        ...registruNote('9077', '2026-09-18', 'RT-77', 'Banca', [['5311', '5121.01', '100.00']]),
        ...registruNote('9068', '2026-09-19', 'DN-68', 'Banca', [['5121.01', '5311', '6000.00']]),
        ...registruNote('9069', '2026-09-26', 'OP-69', 'Extras banca', [
          ['627', '5121.01', '5900.00'],
        ]),
      );
    });
    const run = await booked(root, '.private/deposit', stated);
    const deposit = run.note('9068');
    // bank.settle would book it and leave the engine's desk below zero; cash.record would not.
    expect([deposit.purpose, deposit.kind, deposit.direction, outcome(deposit)]).toEqual([
      'transfer',
      'bank',
      'receipt',
      'gap driver:CASH_INFLOW_NOT_BOOKED,driver:DEPOSIT_DESK_NEGATIVE not-comparable:not-posted',
    ]);
    // The 4551 deposit and the customer's money on a payment's note the run refused; not the
    // withdrawal, which the run booked.
    expect(outcome(run.note('9077'))).toBe('posted - identical');
    expect(deposit.inflows).toEqual([
      { kind: 'Registru casa', debit: '5311', credit: '4111.00001', notes: 1, amount: '5.00' },
      { kind: 'Registru casa', debit: '5311', credit: '4551', notes: 1, amount: '6000.00' },
    ]);
  }, 60_000);

  test("a deposit is checked against the engine's desk at its day's end, whatever the notes' order", async () => {
    // The engine's desk ends the 17th at 5269.30, pays 9010's 200.00 on the 18th and takes
    // 9062's 500.00 from 581 on the 19th. Each deposit is more than the desk holds when its day
    // starts and fits only with that day's money into the desk: a withdrawal on the same day,
    // its note's id before or after the deposit's, or 581's cash side. The bank pays out on the
    // 26th what the added notes bring into it, so that its statement still reaches the filing.
    const deposits = async (rows: ReturnType<typeof registruNote>) => {
      const root = await repository({}, (data) => {
        edgeMonth(data);
        data.REGISTRU!.push(...rows);
      });
      return booked(root, '.private/deposit-day', stated);
    };
    const bank = (id: string, date: string, debit: string, credit: string, amount: string) =>
      registruNote(id, date, `DN-${id.slice(2)}`, 'Banca', [[debit, credit, amount]]);
    for (const [deposit, withdrawal] of [
      ['9078', '9079'],
      ['9079', '9078'],
    ] as const) {
      const run = await deposits([
        ...bank(deposit, '2026-09-18', '5121.01', '5311', '5500.00'),
        ...bank(withdrawal, '2026-09-18', '5311', '5121.01', '1000.00'),
        ...bank('9069', '2026-09-26', '627', '5121.01', '4500.00'),
      ]);
      expect([
        `deposit ${deposit}: ${outcome(run.note(deposit))}`,
        `withdrawal ${withdrawal}: ${outcome(run.note(withdrawal))}`,
        deskAt(run, '2026-09-18'),
      ]).toEqual([
        `deposit ${deposit}: posted - identical`,
        `withdrawal ${withdrawal}: posted - identical`,
        '569.30',
      ]);
    }
    // The deposit's id comes before 9062's: the cash side through 581 still goes first.
    const through581 = await deposits([
      ...bank('9060', '2026-09-19', '5121.01', '5311', '5300.00'),
      ...bank('9069', '2026-09-26', '627', '5121.01', '5300.00'),
    ]);
    expect([outcome(through581.note('9060')), deskAt(through581, '2026-09-19')]).toEqual([
      'posted - identical',
      '269.30',
    ]);
  }, 120_000);

  test("SAGA's desk must cover the payment for the shortfall to be the run's", async () => {
    // A cash expense SAGA pays on the 19th and the run does not book, leaving SAGA's desk at 20.00
    // after 9054 on the 20th; then one that leaves it 101.70 below zero.
    const after9054 = async (spent: string) => {
      const root = await repository({}, (data) => {
        edgeMonth(data);
        data.REGISTRU!.push(
          ...registruNote('9070', '2026-09-19', 'DP-70', 'Registru casa', [['627', '5311', spent]]),
        );
      });
      return (await booked(root, '.private/spent', stated)).note('9054');
    };
    // From the filed opening, not from zero, and from the month's rows, not the year's: the
    // August rows are in the opening already.
    expect(outcome(await after9054('5378.30'))).toBe(
      'gap driver:CASH_INFLOW_NOT_BOOKED,engine:CASH_NEGATIVE not-comparable:not-posted',
    );
    const short = await after9054('5500.00');
    expect([outcome(short), short.inflows]).toEqual([
      'gap engine:CASH_NEGATIVE not-comparable:not-posted',
      null,
    ]);
  }, 120_000);

  test('a note between the bank and the desk is a transfer only when it is one, whole', async () => {
    // Each nets to nothing on the bank account, so that the statement still reaches the filing:
    // a withdrawal in red, rows both ways between the bank and the desk or through 581, and a
    // withdrawal to an analytic of the desk.
    const root = await repository({}, (data) => {
      edgeMonth(data);
      data.REGISTRU!.push(
        ...registruNote('9071', '2026-09-08', 'RT-71', 'Banca', [['5311', '5121.01', '-100.00']]),
        ...registruNote('9072', '2026-09-08', 'RT-72', 'Banca', [
          ['5311', '5121.01', '100.00'],
          ['5121.01', '5311', '30.00'],
        ]),
        ...registruNote('9073', '2026-09-08', 'RT-73', 'Banca', [
          ['581', '5121.01', '40.00'],
          ['5121.01', '581', '40.00'],
        ]),
        ...registruNote('9074', '2026-09-08', 'RT-74', 'Banca', [['5311.01', '5121.01', '30.00']]),
      );
    });
    const run = await booked(root, '.private/transfers', stated);
    expect(outcome(run.note('9071'))).toBe(
      'gap driver:MOVEMENT_UNEXPLAINED not-comparable:not-posted',
    );
    expect(outcome(run.note('9074'))).toBe(
      'gap driver:CASH_ACCOUNT_UNSUPPORTED not-comparable:not-posted',
    );
    // Rows both ways are no one transfer: the driver books neither note.
    for (const id of ['9072', '9073'])
      expect(run.files[join('settlements', `note-${id}.json`)]).toBeUndefined();
  }, 60_000);

  test('a cash note or a transfer moving the desk on two days is not booked as one entry', async () => {
    // The desk's fee on 9058's payment two days after the payment itself, and a transfer's cash
    // side on two days; a row of 9056 on the next day that does not move the desk counts no day.
    const root = await repository({}, (data) => {
      edgeMonth(data);
      const fee = data.REGISTRU!.find(
        (row) => row.ID_NOTA === '9058' && row.CONT_D!.trim() === '627',
      )!;
      fee.DATA = '2026-09-19';
      data.REGISTRU!.push(
        ...registruNote('9075', '2026-09-08', 'PV-75', 'Registru casa', [
          ['5311', '581', '100.00'],
        ]),
        ...registruNote('9075', '2026-09-09', 'PV-75', 'Registru casa', [['5311', '581', '50.00']]),
        ...registruNote('9056', '2026-09-18', 'DP-56', 'Registru casa', [['471', '472', '1.00']]),
      );
    });
    const run = await booked(root, '.private/two-days', stated);
    for (const id of ['9058', '9075'])
      expect(`${id} ${outcome(run.note(id))}`).toBe(
        `${id} gap driver:MOVEMENT_AMBIGUOUS not-comparable:not-posted`,
      );
    expect(outcome(run.note('9056'))).toBe('posted - not-comparable:note-shared-outside');
  }, 60_000);

  test('a desk short because the run paid before SAGA did is the engine’s finding alone', async () => {
    // No money comes into SAGA's desk on a note the run does not book, and 5500.00 of the
    // 6050.00 invoice is paid on its NOTE_FACTURI day, the 5th, while REGISTRU has it on the 20th.
    const root = await repository({}, (data) => {
      edgeMonth(data);
      data.REGISTRU = data.REGISTRU!.filter((row) => !['9053', '9059'].includes(row.ID_NOTA!));
      data.NOTE_FACTURI = data.NOTE_FACTURI!.filter((row) => row.ID_NOTA !== '9059');
      for (const row of data.REGISTRU) if (row.ID_NOTA === '9054') row.SUMA = '5500.00';
      Object.assign(
        data.NOTE_FACTURI.find((row) => row.ID_NOTA === '9054')!,
        {
          SUMA: '5500.00',
          DATA: '2026-09-05',
        },
      );
    });
    const run = await booked(root, '.private/early', stated);
    expect(outcome(run.note('9054'))).toBe('posted - different:date');
    for (const id of ['9058', '9010']) {
      const paid = run.note(id);
      expect(`${id} ${outcome(paid)} ${JSON.stringify(paid.inflows)}`).toBe(
        `${id} gap engine:CASH_NEGATIVE not-comparable:not-posted null`,
      );
    }
  }, 60_000);

  test('the summary counts the legal choices acknowledged and the facts filled in', () => {
    // The 6000.00 paid in cash to one supplier on one day is above the daily limit.
    expect(edge.summary.acknowledgedLegal).toEqual({
      records: 9,
      byCode: { CASH_LIMIT: 1, VEHICLE_UNNAMED: 8 },
    });
    expect(edge.summary.filled).toEqual({
      documentDate: 36,
      partnerCountry: 0,
      addressCountry: 0,
      accountOpeningZero: 0,
      filedPartnerZero: 0,
    });
    expect(edge.summary.settlements.byPurpose).toEqual({ invoices: 28, transfer: 3 });
  });

  test('a fiscal receipt is paid once, in full, or its payment is a question', () => {
    for (const id of [e.receiptPaidTwice.id, e.receiptPaidInPart.id])
      expect(outcome(receipts.invoice('purchase', id))).toBe(
        'question driver:RECEIPT_PAYMENT_UNKNOWN not-comparable:not-posted',
      );
  });
});

describe('filings the driver does not take as they come', () => {
  test('VAT other than 4428 in the opening: no fallback to the journal treatment', async () => {
    const root = await repository({
      variant: { august: { '4427': '-63.00', '1012': '-3439.00' } },
    });
    const run = await booked(root, '.private/vat', stated);
    expect([run.opening.mode, run.opening.treatment, run.opening.codes]).toEqual([
      'none',
      null,
      ['driver:OPENING_PARTNER_UNALLOCATED', 'driver:OPENING_REFUSED'],
    ]);
    expect(run.opening.refusals.map((refusal) => refusal.treatment)).toEqual(['ledger.general']);
  }, 60_000);

  test("partners' balances that do not add up to their account's: the account's is opened", async () => {
    const root = await repository({ variant: { partners: { F01: '-100.00' } } });
    const run = await booked(root, '.private/partners', stated);
    expect(
      run.opening.lines
        .filter(
          (line) => line.account === '401' && line.item !== null && line.item !== 'unallocated',
        )
        .map((line) => `${line.side} ${line.amount}`),
    ).toEqual(['C 24.20', 'C 119.00', 'C 605.00', 'C 242.00']);
  }, 60_000);

  test("SAGA's year-start balances that disagree with the filing are not trusted", async () => {
    const root = await repository({ treasury: 'synthetic' }, (data) => {
      const row = data.CONTURI!.find((item) => item.CONT === '4423')!;
      row.CRED_INIT = '90.00';
      row.CRED_PREC = '90.00';
    });
    const run = await booked(root, '.private/unverified', stated);
    expect(run.summary.opening.sagaCheck).toEqual({ compared: 8, disagreed: 1 });
    expect(run.opening.treasury).toEqual([
      { account: '5311', synthetic: '531', outcome: 'driver:SAGA_OPENING_UNVERIFIED' },
    ]);
    expect(run.statement('5121.01').balanceRefusal).toEqual({
      code: 'driver:SAGA_OPENING_UNVERIFIED',
      date: '2026-08-31',
    });
  }, 60_000);

  test('a partner whose invoices exceed its filed balance opens at that balance, counted once', async () => {
    // F01 filed at 100.00 owed while its August invoices still unpaid are 143.20.
    const root = await repository({
      variant: { august: { '401.00001': '-100.00', '1012': '-3545.20' } },
    });
    const run = await booked(root, '.private/conflict', stated);
    // The partner opens at its filed balance, as one item marked as the conflict's; its
    // invoices have none, and a payment of one says why.
    expect(run.opening.entry).not.toBeNull();
    expect(
      run.opening.invoices
        .filter((item) =>
          [purchases.earlier.id, purchases.earlierInconsistent.id].includes(item.id),
        )
        .map((item) => [item.id, item.item, item.codes.at(-1)]),
    ).toEqual([
      [purchases.earlier.id, false, 'driver:OPENING_PARTNER_CONFLICT'],
      [purchases.earlierInconsistent.id, false, 'driver:OPENING_PARTNER_CONFLICT'],
    ]);
    expect(run.opening.lines.filter((line) => line.conflict)).toEqual([
      {
        account: '401',
        side: 'C',
        amount: '100.00',
        saga: false,
        conflict: true,
        item: 'unallocated',
      },
    ]);
    // Counted once, as the conflict: C01's difference is the only unallocated item.
    expect(run.opening.codes).toEqual([
      'driver:OPENING_PARTNER_CONFLICT',
      'driver:OPENING_PARTNER_UNALLOCATED',
    ]);
    expect(run.summary.opening.items.unallocated).toBe(1);
    expect(outcome(run.note('9014'))).toBe(
      'gap driver:EARLIER_INVOICE_NOT_OPEN,driver:OPENING_PARTNER_CONFLICT not-comparable:not-posted',
    );
  }, 60_000);

  test('an empty balance column in CONTURI is zero, and counted', async () => {
    const root = await repository(false, (data) => {
      data.CONTURI!.find((item) => item.CONT === '6022')!.CRED_PREC = '';
    });
    const openings = (await readAccountOpenings(join(root, 'dump')))!;
    expect([openings.balances.get('6022'), openings.refused.get('6022'), openings.filled]).toEqual([
      '0',
      undefined,
      1,
    ]);
  });
});

describe("the mapping's lookups", () => {
  let root: string;
  let synthetic: string;
  beforeAll(async () => {
    root = await repository();
    synthetic = await repository({ treasury: 'synthetic' });
  });
  const read = async (folder: string, month: '08' | '09') =>
    readD406(
      new Uint8Array(await readFile(join(folder, `.private/corpus/d406/2026-${month}.xml`))),
    );
  const linksOf = async (
    folder: string,
    edit: (mapping: ReturnType<typeof mappingSchema.parse>) => void = () => {},
  ) => {
    const mapping = mappingSchema.parse(
      JSON.parse(await readFile(join(folder, `.private/mapping/${syntheticAlias}.json`), 'utf8')),
    );
    edit(mapping);
    const chart = new Map(
      (await readSagaDump(join(folder, 'dump'))).accounts.map((row) => [row.code, row.name]),
    );
    return { view: new ReplayMapping(mapping), chart, unsettled: new Set<string>() };
  };

  test('a filed account is SAGA’s code or its digits; an ancestor, the one longest', async () => {
    const august = await read(root, '08');
    expect(filedAccounts(august, '5121.1').map((item) => item.id)).toEqual(['51211']);
    const twice = {
      ...august,
      masterFiles: { ...august.masterFiles, accounts: [{ id: '5121' }, { id: '5121' }] },
    } as typeof august;
    expect(filedAncestor(twice, '5121.01')).toBeNull();
    const once = {
      ...august,
      masterFiles: { ...august.masterFiles, accounts: [{ id: '512' }, { id: '5121' }] },
    } as typeof august;
    expect(filedAncestor(once, '5121.01')?.id).toBe('5121');
  });

  test("a partner's account with filed accounts of several targets has none", async () => {
    const august = await read(root, '08');
    const links = await linksOf(root);
    expect(partnerAccountTarget(august, '401.00002', links).target?.code).toBe('401');
    // SAGA's code and its digits both filed, the second account linked to nothing.
    const both = {
      ...august,
      masterFiles: {
        ...august.masterFiles,
        accounts: [
          ...august.masterFiles.accounts,
          {
            ...august.masterFiles.accounts.find((item) => item.id === '40100002')!,
            id: '401.00002',
          },
        ],
      },
    };
    const found = partnerAccountTarget(both, '401.00002', links);
    expect([found.filed.map((item) => item.id), found.target]).toEqual([
      ['40100002', '401.00002'],
      undefined,
    ]);
  });

  test('a statement reads SAGA’s balance only under the same filed synthetic in both filings', async () => {
    const previous = await read(synthetic, '08');
    const current = await read(synthetic, '09');
    const links = await linksOf(synthetic);
    const input = {
      previous,
      current,
      account: '5121.01',
      links,
      dates: { start: '2026-08-31', end: '2026-09-30' },
      split: () => ({ ok: true as const, parts: [{ code: '5121.01', net: '1' }] }),
    };
    expect(statementBalances(input).balances).toEqual({ source: 'saga', synthetic: '5121' });
    const renamed = {
      ...current,
      masterFiles: {
        ...current.masterFiles,
        accounts: current.masterFiles.accounts.map((item) =>
          item.id === '5121' ? { ...item, id: '512' } : item,
        ),
      },
    };
    expect(statementBalances({ ...input, current: renamed }).refusal).toEqual({
      code: 'SAGA_SYNTHETIC_UNFILED',
      date: null,
    });
  });
});

describe('persons as SAGA may write them', () => {
  test("a name that is only a CNP, in SAGA's rows or in the filing, does not stop the other's", async () => {
    // SAGA names the person by the CNP alone, the filing by its name; then the other way round.
    const inSaga = await repository({}, (data) => {
      data.CLIENTI!.find((row) => row.COD === 'C03')!.DENUMIRE = '1800101400016';
    });
    const inFiling = await repository({ variant: { names: { C03: '1800101400016' } } });
    for (const [label, root] of [
      ['SAGA', inSaga],
      ['filing', inFiling],
    ] as const) {
      const run = await booked(root, '.private/names', stated);
      const item = run.opening.invoices.find((invoice) => invoice.id === sales.earlierPerson.id)!;
      expect([
        label,
        outcome(run.invoice('sale', sales.person.id)),
        item.item,
        item.document,
        run.summary.setup.parties.refused,
      ]).toEqual([label, 'posted - identical', true, true, {}]);
    }
  }, 120_000);

  test('a CNP with a label or in groups is the person; one among other characters, or a name that is only one, is a gap', async () => {
    const root = await repository(false, (data) => {
      const customer = (code: string) => data.CLIENTI!.find((row) => row.COD === code)!;
      // The person's CNP with a label and in groups, and once more after the name.
      Object.assign(customer('C03'), {
        COD_FISCAL: 'CNP 1800-1014-00016',
        DENUMIRE: 'Ion Sintetic, CNP 1800101400016',
      });
      // A person who gave no code, named with a CNP in parentheses; a company whose name is
      // nothing but a CNP; a code that holds one among other characters.
      customer('C04').DENUMIRE = 'Persoană neidentificată (CNP 2900101400014)';
      customer('C02').DENUMIRE = '2900101400014';
      // A code that holds one among other characters, without a country: Romanian, as SAGA
      // leaves it.
      Object.assign(customer('C05'), { COD_FISCAL: '2900101400014/2026', TARA: null });
    });
    // Every name a party is created or detailed under.
    const names: string[] = [];
    const run = await bookDirect(join(root, 'dump'), 'saga-month:persons', {
      through: (operation, body) => {
        if (operation === 'parties.create') names.push((body as { name: string }).name);
        if (operation === 'parties.recordDetails')
          names.push((body as { details: { name: string } }).details.name);
      },
    });
    const sale = (id: string) =>
      run.invoices.find((record) => record.direction === 'sale' && record.id === id)!;
    const person = sale(sales.person.id);
    expect(outcome(person)).toBe('posted - identical');
    // The document names the CNP where the engine reads the counterparty's code, and its
    // evidence prints it as SAGA wrote it.
    expect(person.input.document!.body.customer).toMatchObject({ taxId: '1800101400016' });
    expect(person.input.evidence!.text).toContain('CNP 1800-1014-00016');
    // Each party is named as documents.record would record it: without the CNP.
    expect(names.filter((name) => /Ion Sintetic|neidentificat/.test(name))).toEqual([
      'Ion Sintetic',
      'Persoană neidentificată',
      'Persoană neidentificată',
    ]);
    expect(names.filter((name) => /\d{4}/.test(name))).toEqual([]);
    for (const invoice of [sales.products, sales.synthetic701])
      expect(outcome(sale(invoice.id))).toBe(
        'gap driver:PARTNER_NAME_IS_CNP not-comparable:not-posted',
      );
    expect(outcome(sale(sales.invalidCnp.id))).toBe(
      'gap driver:PARTNER_CODE_HOLDS_CNP not-comparable:not-posted',
    );
    expect(run.summary.setup.parties.refused).toEqual({ 'driver:PARTNER_NAME_IS_CNP': 1 });
  }, 60_000);

  test("a foreign partner's thirteen digits are no CNP; a person's SAF-T id needs one", async () => {
    const root = await repository(false, (data) => {
      Object.assign(
        data.CLIENTI!.find((row) => row.COD === 'C05')!,
        {
          COD_FISCAL: '2900101400014',
          TARA: 'DE',
        },
      );
      // A person by SAGA's SAF-T id (03), whose code is no CNP: no party the engine would take.
      Object.assign(
        data.CLIENTI!.find((row) => row.COD === 'C02')!,
        {
          COD_FISCAL: '12345',
          C_SAFT: '0312345',
        },
      );
    });
    const run = await bookDirect(join(root, 'dump'), 'saga-month:foreign');
    const outcomeOf = (id: string) =>
      outcome(run.invoices.find((record) => record.direction === 'sale' && record.id === id)!);
    expect([outcomeOf(sales.invalidCnp.id), outcomeOf(sales.products.id)]).toEqual([
      'question driver:PARTNER_KIND_UNSUPPORTED not-comparable:not-posted',
      'gap driver:PARTNER_PARTIES_CREATE_REQUIRES_CNP not-comparable:not-posted',
    ]);
  }, 60_000);
});

describe('what the September and October runs found', () => {
  let root: string;
  let found: Run;
  // The 0% category stated by account: 6581 outside the scope of VAT, 612 and its subdivisions
  // exempt, no default.
  const byAccount = {
    ...stated,
    zeroRate: { purchase: { byAccount: { '6581': 'O', '612': 'E' } } },
  };
  beforeAll(async () => {
    root = await repository({}, findingsMonth);
    found = await booked(root, '.private/found', byAccount);
  }, 120_000);
  const f = findings;

  test('an account the engine’s chart lacks is an analytic of its synthetic naming SAGA’s code', () => {
    expect(found.code).toBe(0);
    const water = found.invoice('purchase', f.subdivision.id);
    expect(outcome(water)).toBe('posted - identical');
    expect(water.entry!.lines.find((line) => line.account === '605.6052')).toEqual({
      account: '605.6052',
      side: 'D',
      amount: '100.00',
      saga: '6052',
    });
    expect(lines(water)).toEqual(['D 605.6052 100.00', 'D 4426 11.00', 'C 401 111.00']);
    expect(outcome(found.invoice('purchase', f.noStandard.id))).toBe(
      'question driver:ACCOUNT_NOT_IN_ENGINE_CHART not-comparable:not-posted',
    );
  });

  test('the 0% category is stated by account or prefix; an account without one is a question', () => {
    const mixed = found.invoice('purchase', f.zeroByAccount.id);
    expect(outcome(mixed)).toBe('posted - identical');
    expect(mixed.assumptions).toEqual(['documentDate=DATA', 'zeroRate.purchase.byAccount.6581=O']);
    const body = mixed.input.document!.body as { lines: { vatCategory: string }[] };
    expect(body.lines.map((line) => line.vatCategory)).toEqual(['S', 'O']);
    const rent = found.invoice('purchase', f.zeroByPrefix.id);
    expect(outcome(rent)).toBe('posted - identical');
    expect(rent.assumptions).toEqual(['documentDate=DATA', 'zeroRate.purchase.byAccount.612=E']);
    expect((rent.input.document!.body as { lines: { vatCategory: string }[] }).lines).toMatchObject(
      [{ vatCategory: 'E' }],
    );
    expect(lines(rent)).toEqual(['D 612.6123 200.00', 'C 401 200.00']);
    // 628 at 0%: no account of the statement names it, and it has no default.
    expect(outcome(found.invoice('purchase', purchases.multiRate.id))).toBe(
      'question driver:ZERO_RATE_CATEGORY not-comparable:not-posted',
    );
    expect(found.summary.assumptions['zeroRate.purchase']).toBe('byAccount');
    // The longest prefix that begins the account; a default for the accounts none names.
    const choice = monthAssumptionsSchema.parse({
      ...byAccount,
      zeroRate: { purchase: { default: 'E', byAccount: { '65': 'E', '6581': 'O' } } },
    }).zeroRate.purchase;
    expect(
      ['6581', '6588', '628'].map((account) => zeroRateOf(choice, account, 'purchase')),
    ).toEqual([
      { category: 'O', used: 'zeroRate.purchase.byAccount.6581=O' },
      { category: 'E', used: 'zeroRate.purchase.byAccount.65=E' },
      { category: 'E', used: 'zeroRate.purchase.default=E' },
    ]);
    expect(zeroRateOf({ byAccount: { '6581': 'O' } }, '628', 'purchase')).toBeNull();
  });

  test('an advance deducted on 7015 is proposed on the partner’s open advance, which a person confirms, or else is a question', () => {
    const s = findingSales;
    expect(outcome(found.invoice('sale', s.advanceOnRevenue.id))).toBe('posted - identical');
    expect(outcome(found.invoice('sale', s.finalOnRevenue.id))).toBe(
      'question driver:ADVANCE_NOT_OPEN not-comparable:not-posted',
    );
    expect(found.invoice('sale', s.finalOnRevenue.id).input.proposal).toBeNull();
    expect(outcome(found.invoice('sale', s.advanceOn419.id))).toBe('posted - identical');
    // A line of the advance's amount may deduct it or be a discount: a person says which.
    const byAmount = found.invoice('sale', s.byAmountOn419.id);
    expect(outcome(byAmount)).toBe('question driver:ADVANCE_BY_AMOUNT not-comparable:not-posted');
    expect(byAmount.advances).toEqual([
      { openItem: expect.any(String), document: s.advanceOn419.number, amount: '100.00' },
    ]);
    expect(byAmount.input.proposal).toBeNull();
    const final = found.invoice('sale', s.finalOn419.id);
    // SAGA nets the deduction into 7015 and leaves 419 to a later note; the driver proposes the
    // partner's one open advance, and the engine, which ties a deduction without a person only to
    // an advance the document names, asks a person to confirm it.
    expect(outcome(final)).toBe('question engine:ADVANCE_UNIDENTIFIED not-comparable:not-posted');
    expect(final.input.proposal).toMatchObject({
      body: {
        allocations: [
          { account: '7015', vat: 'S-21', amount: '100.00' },
          {
            account: '419',
            vat: 'S-21',
            amount: '-100.00',
            advance: byAmount.advances![0]!.openItem,
          },
          { account: '704', vat: 'S-21', amount: '50.00' },
        ],
      },
      result: {
        status: 'blocked',
        issues: expect.arrayContaining([
          expect.objectContaining({ code: 'ADVANCE_UNIDENTIFIED', question: true }),
        ]),
      },
    });
    // FX-075 waits for its answer, so the advance is still open: deducted again, it is proposed
    // and asked the same way.
    expect(outcome(found.invoice('sale', s.againOn419.id))).toBe(
      'question engine:ADVANCE_UNIDENTIFIED not-comparable:not-posted',
    );
    // A discount before FX-075 deducts none of C02's advance: neither its amount nor netting 7015
    // to nothing, it stays on 7015.
    const discounted = found.invoice('sale', discountSale.id);
    expect(outcome(discounted)).toBe('posted - identical');
    expect(discounted.input.proposal).toMatchObject({
      allocations: [{ account: '7015', vat: 'S-21', amount: '190.00' }],
    });
    expect(discounted.advances).toBeUndefined();
    // F01's two advances of 100.00 on 4091: a discount deducts neither; a line of 100.00 may be
    // either's, and one netting 6022 to nothing could deduct either. A correction on another
    // account nets no account: it stays on 6028, which the engine refuses as a negative
    // allocation.
    const a = findingAdvances;
    expect(outcome(found.invoice('purchase', a.otherAccount.id))).toBe(
      'gap engine:ALLOCATION not-comparable:not-posted',
    );
    for (const invoice of [a.first, a.second, a.discount])
      expect([invoice.number, outcome(found.invoice('purchase', invoice.id))]).toEqual([
        invoice.number,
        'posted - identical',
      ]);
    expect(found.invoice('purchase', a.discount.id).input.proposal).toMatchObject({
      allocations: [{ account: '6022', vat: 'S-21', amount: '190.00' }],
    });
    const either = found.invoice('purchase', a.eitherByAmount.id);
    expect(outcome(either)).toBe('question driver:ADVANCE_BY_AMOUNT not-comparable:not-posted');
    expect(either.advances!.map((advance) => [advance.document, advance.amount])).toEqual([
      [a.first.number, '100.00'],
      [a.second.number, '100.00'],
    ]);
    expect(outcome(found.invoice('purchase', a.eitherNetting.id))).toBe(
      'question driver:ADVANCE_AMBIGUOUS not-comparable:not-posted',
    );
    // A negative line on the commercial discounts' accounts deducts no advance.
    expect(
      [
        ['sale', '7015'],
        ['sale', '709'],
        ['purchase', '6022'],
        ['purchase', '609'],
        ['purchase', '419'],
      ].map(([direction, account]) => deductsOn(direction as 'sale' | 'purchase', account!)),
    ).toEqual([true, false, true, false, false]);
  });

  test('the engine’s 4428 compares at the one 4428 analytic SAGA uses for the direction', async () => {
    const vat = found.invoice('purchase', purchases.cashVat.id);
    expect(outcome(vat)).toBe('posted - identical');
    expect(vat.comparison).toMatchObject({ known: ['driver:VAT_DEFERRED_AT_SAGA_ANALYTIC'] });
    expect(vat.comparison.class === 'identical' && vat.comparison.engine).toContainEqual({
      account: '4428.TP',
      side: 'D',
      amount: '42.00',
    });
    expect(lines(vat)).toContain('D 4428 42.00');
    const paid = found.note('9003');
    expect(outcome(paid)).toBe('posted - identical');
    expect(paid.comparison).toMatchObject({ known: ['driver:VAT_DEFERRED_AT_SAGA_ANALYTIC'] });
    // Another 4428 analytic on a purchase note of the month: which one is not known.
    const twoRoot = await repository({}, (data) => {
      findingsMonth(data);
      renameInNotes(data, '4428.TP', '4428.TX', ['9003']);
    });
    const two = await booked(twoRoot, '.private/found-two', byAccount);
    const both = two.invoice('purchase', purchases.cashVat.id);
    expect(outcome(both)).toBe('posted - different:analytic');
    expect(both.comparison).not.toHaveProperty('known');
    expect(outcome(two.note('9003'))).toBe('posted - different:analytic');
  }, 120_000);

  test('a bank statement without the month’s filing names it as the balance missing', async () => {
    const augustOnly = await repository({ months: [8] });
    const run = await booked(augustOnly, '.private/august-only', stated);
    for (const account of ['5121.01', '5121.02'])
      expect([run.statement(account).codes, run.statement(account).balanceRefusal]).toEqual([
        ['driver:STATEMENT_BALANCE_UNFILED'],
        { code: 'driver:STATEMENT_BALANCE_UNFILED', date: '2026-09-30' },
      ]);
    expect(run.summary.bank.statements.balances.refused).toEqual({
      'driver:STATEMENT_BALANCE_UNFILED': 2,
    });
  }, 120_000);

  test('a proposal the run gives up on is withdrawn, so its subject stays free', () => {
    // DP-90 pays more than the desk holds; the next day's DP-90, the same supplier's, posts.
    const above = found.note('9090');
    expect(outcome(above)).toBe('gap engine:CASH_NEGATIVE not-comparable:not-posted');
    expect(above.refusal).toMatchObject({ stage: 'proposal', withdrawn: true });
    expect(outcome(found.note('9091'))).toBe('posted - identical');
    expect(found.summary.withdrawn.refused).toEqual({});
    // Every refusal of a proposal says it was withdrawn: the records', and the opening's.
    const refusals = Object.values(found.files).flatMap((content) => {
      const record = JSON.parse(content) as {
        refusal?: { withdrawn?: boolean } | null;
        refusals?: { withdrawn?: boolean }[];
      };
      return [...(record.refusal ? [record.refusal] : []), ...(record.refusals ?? [])];
    });
    expect(found.summary.withdrawn.proposals).toBe(
      refusals.filter((refusal) => refusal.withdrawn === true).length,
    );
    expect(found.opening.refusals).toMatchObject([
      { treatment: 'ledger.general', code: 'engine:TAX_LINE_UNEXPLAINED', withdrawn: true },
    ]);
  });

  test('a partner’s balance below its unpaid invoices covers the newest ones, by assumption', async () => {
    const i = imputationInvoices;
    const oldestFirst = { ...stated, openingImputation: 'oldest-first' };
    // F03 filed at what it is owed for FO-083 alone, then for FO-083 and FO-082, then for less
    // than FO-083; capital takes the difference.
    const run = async (owed: string, capital: string, assumptions: typeof stated = oldestFirst) =>
      booked(
        await repository(
          { variant: { august: { '401.00003': `-${owed}`, '1012': `-${capital}` } } },
          imputationMonth,
        ),
        `.private/imputed-${owed}`,
        assumptions,
      );
    const items = (opened: Run) =>
      opened.opening.invoices
        .filter((entry) => Object.values(i).some((invoice) => invoice.id === entry.id))
        .map((entry) => `${entry.id} ${entry.item} ${entry.codes.join(',') || '-'}`);
    const ids = Object.values(i).map((invoice) => invoice.id);
    const f03 = (opened: Run) =>
      opened.opening.lines.flatMap((line) => {
        const item = line.item === null || line.item === 'unallocated' ? line.item : line.item.id;
        return line.account === '401' && (item === 'unallocated' || ids.includes(item ?? ''))
          ? [`${line.side} ${line.amount} ${item}`]
          : [];
      });

    const newest = await run('363.00', '3139.00');
    expect(newest.summary.assumptions.openingImputation).toBe('oldest-first');
    expect(items(newest)).toEqual([
      '1081 false driver:OPENING_INVOICE_IMPUTED_PAID',
      '1082 false driver:OPENING_INVOICE_IMPUTED_PAID',
      '1083 true -',
    ]);
    expect(f03(newest)).toContain('C 363.00 1083');
    expect(newest.opening.codes.filter((code) => code.includes('IMPUTED'))).toHaveLength(2);
    expect(newest.opening.codes).not.toContain('driver:OPENING_PARTNER_CONFLICT');
    expect(outcome(newest.note('9083'))).toBe('posted - identical');
    // Unstated, the same balance is the conflict.
    const unstated = await run('363.00', '3139.00', stated);
    expect(items(unstated).map((item) => item.split(' ').slice(1).join(' '))).toEqual([
      'false driver:OPENING_PARTNER_CONFLICT',
      'false driver:OPENING_PARTNER_CONFLICT',
      'false driver:OPENING_PARTNER_CONFLICT',
    ]);
    expect(unstated.summary.assumptions.openingImputation).toBe('unstated');

    const two = await run('605.00', '2897.00');
    expect(items(two)).toEqual([
      '1081 false driver:OPENING_INVOICE_IMPUTED_PAID',
      '1082 true -',
      '1083 true -',
    ]);
    expect(outcome(two.note('9083'))).toBe('posted - identical');

    // Between the two: FO-083 and the rest as one unallocated item.
    const part = await run('400.00', '3102.00');
    expect(items(part).map((item) => item.split(' ')[1])).toEqual(['false', 'false', 'true']);
    expect(f03(part).filter((line) => line.endsWith('unallocated'))).toContain(
      'C 37.00 unallocated',
    );

    // Below FO-083: the conflict, as without the assumption.
    const below = await run('300.00', '3202.00');
    expect(items(below)).toEqual([
      '1081 false driver:OPENING_PARTNER_CONFLICT',
      '1082 false driver:OPENING_PARTNER_CONFLICT',
      '1083 false driver:OPENING_PARTNER_CONFLICT',
    ]);
    expect(outcome(below.note('9083'))).toBe(
      'gap driver:EARLIER_INVOICE_NOT_OPEN,driver:OPENING_PARTNER_CONFLICT not-comparable:not-posted',
    );
  }, 240_000);

  test('an earlier invoice’s deferred VAT is carried per invoice, and its payment releases it', async () => {
    // FT-091, F03's December purchase under VAT on collection, unpaid at September's start, and
    // FT-092, half paid: the filing holds their 181.50 and their 31.50 on 4428 beside FA-114's
    // August 4.20 and the rest.
    const root = await repository(
      { variant: { august: { '401.00003': '-181.50', '4428': '65.70', '1012': '-3352.00' } } },
      carryMonth,
    );
    const run = await booked(root, '.private/carry', {
      ...stated,
      vat: { ...stated.vat, from: '2025-12-01' },
    });
    const { opening } = run;
    expect([opening.mode, opening.treatment, opening.refusals]).toEqual([
      'year-start-shortcut',
      'ledger.general',
      [],
    ]);
    // The general opening holds no 4428 and no FT-091: their 65.70 - 121.00 on 473.
    expect(opening.entry!.lines.filter((line) => /^(4428|473)/.test(line.account))).toEqual([
      { account: '473', side: 'C', amount: '55.30' },
    ]);
    expect(opening.entry!.taxEntries).toEqual([]);
    // The carry: FT-091's item and deferred VAT, the rest of 4428 unitemized, 473 cleared.
    expect(lines({ entry: opening.carry })).toEqual([
      'C 401 121.00',
      'D 4428 21.00',
      'D 4428 44.70',
      'D 473 55.30',
    ]);
    expect(opening.carry!.taxEntries.map((entry) => entry.code)).toEqual([
      expect.any(String),
      'VAT-CARRY-UNITEMIZED',
    ]);
    const entry = (id: string) => opening.invoices.find((item) => item.id === id)!;
    expect([entry(carryInvoice.id).item, entry(carryInvoice.id).codes]).toEqual([true, []]);
    // FA-114, of August, and FT-092, half paid, are not carried per invoice: their VAT is in the
    // unitemized balance.
    for (const id of [purchases.earlier.id, halfPaidCarryInvoice.id])
      expect([entry(id).item, entry(id).codes]).toEqual([
        true,
        ['driver:OPENING_DEFERRED_VAT_CARRIED'],
      ]);
    expect(run.summary.opening.items.carried).toBe(1);
    expect(run.summary.acknowledged).toMatchObject({ VAT_CARRIED_UNITEMIZED: 1 });
    // Paid by bank in September, with SAGA's note releasing its VAT.
    const paid = run.note('9095');
    expect(outcome(paid)).toBe('posted - identical');
    expect(lines(paid)).toEqual(
      expect.arrayContaining(['D 401 121.00', 'D 4426 21.00', 'C 4428 21.00']),
    );
    expect(outcome(run.note('9014'))).toBe('posted - different:missing-line');

    // With the VAT registration stated from January only, December's invoice is not carried per
    // invoice: the books open as without the carry, 4428 through the journal.
    const unstated = await booked(root, '.private/carry-unstated', stated);
    expect(unstated.opening.refusals).toMatchObject([
      { treatment: 'ledger.general', code: 'engine:TAX_LINE_UNEXPLAINED', withdrawn: true },
    ]);
    expect([unstated.opening.treatment, unstated.opening.carry, unstated.opening.reversal]).toEqual(
      ['migration.journal', null, null],
    );
    expect(unstated.opening.codes).not.toContain('driver:OPENING_VAT_CARRY_REFUSED');
    const journaled = unstated.opening.invoices.find((item) => item.id === carryInvoice.id)!;
    expect([journaled.item, journaled.codes]).toEqual([
      true,
      ['driver:OPENING_DEFERRED_VAT_CARRIED'],
    ]);
    expect(unstated.summary.opening.items.carried).toBe(0);
    // Its payment releases none of the deferred VAT the journal carries as one balance.
    expect(outcome(unstated.note('9095'))).toBe('posted - different:missing-line');
  }, 120_000);

  test('no invoice is carried per invoice beside a filed 473 balance, nor for a company outside VAT', async () => {
    const proposed = (run: Run) =>
      run.opening.refusals.filter((refusal) => refusal.treatment !== 'ledger.general');
    // A filed 473 balance the general opening holds as it stands: the carry would clear another.
    const settling = await repository(
      {
        variant: {
          august: { '401.00003': '-181.50', '4428': '65.70', '473': '-20.00', '1012': '-3332.00' },
        },
      },
      carryMonth,
    );
    const filed = await booked(settling, '.private/carry-473', {
      ...stated,
      vat: { ...stated.vat, from: '2025-12-01' },
    });
    expect([filed.opening.treatment, filed.opening.carry, filed.opening.reversal]).toEqual([
      'migration.journal',
      null,
      null,
    ]);
    expect(proposed(filed)).toEqual([]);
    expect(lines({ entry: filed.opening.entry })).toContain('C 473 20.00');
    // A company not registered for VAT: none of its invoices' VAT is deferred.
    const root = await repository(
      { variant: { august: { '401.00003': '-181.50', '4428': '65.70', '1012': '-3352.00' } } },
      carryMonth,
    );
    const outside = await booked(root, '.private/carry-non-vat', {
      ...stated,
      vat: { ...stated.vat, status: 'non_vat', from: '2025-12-01' },
    });
    expect([outside.opening.carry, outside.opening.reversal]).toEqual([null, null]);
    expect(proposed(outside)).toEqual([]);
  }, 180_000);

  /** FT-093, December's purchase under VAT on collection with a discount line, which the engine
   * does not carry per invoice, beside FT-091 and FT-092: 108.90 more on 401, 18.90 on 4428. */
  const discountCarryRoot = () =>
    repository(
      { variant: { august: { '401.00003': '-290.40', '4428': '84.60', '1012': '-3262.00' } } },
      discountCarryMonth,
    );
  /** The filings of September's run under `root`. */
  const monthFilings = async (root: string) => {
    const filings = await readFilings(root, syntheticAlias, undefined, syntheticCompany.cui, {
      previousMonth: '2026-08',
      month: '2026-09',
      previousEnd: '2026-08-31',
      last: '2026-09-30',
    });
    if (filings.status !== 'read') throw new Error('filings');
    return filings;
  };

  test('a refused carry reverses the general opening, and the books open as without it', async () => {
    const root = await discountCarryRoot();
    const refused = await booked(root, '.private/carry-refused', {
      ...stated,
      vat: { ...stated.vat, from: '2025-12-01' },
    });
    const { opening } = refused;
    expect(opening.refusals).toMatchObject([
      { treatment: 'vat.carryDeferred', code: 'engine:VAT_CARRY_BREAKDOWN', withdrawn: true },
      { treatment: 'ledger.general', code: 'engine:TAX_LINE_UNEXPLAINED', withdrawn: true },
    ]);
    expect(opening.codes).toContain('driver:OPENING_VAT_CARRY_REFUSED');
    expect([opening.mode, opening.treatment, opening.carry]).toEqual([
      'year-start-shortcut',
      'migration.journal',
      null,
    ]);
    // The general opening, which held FT-091's, FT-093's and 4428's balances on 473, is reversed
    // in full, on its day.
    expect(opening.reversal!.date).toBe('2026-01-01');
    const reversal = lines({ entry: opening.reversal });
    expect(reversal).toContain('C 473 -145.30');
    expect(reversal.filter((line) => /^[DC] 4428 /.test(line))).toEqual([]);
    // The books then hold what they hold without the carry: the same opening, invoices and
    // payments as a run that never proposed it.
    const without = await booked(root, '.private/carry-without', stated);
    expect(without.opening.carry).toBeNull();
    expect(without.opening.reversal).toBeNull();
    expect(opening.lines).toEqual(without.opening.lines);
    expect(lines({ entry: opening.entry })).toEqual(lines({ entry: without.opening.entry }));
    expect(opening.entry!.taxEntries).toEqual(without.opening.entry!.taxEntries);
    expect(opening.invoices).toEqual(without.opening.invoices);
    for (const id of ['9014', '9095'])
      expect(outcome(refused.note(id))).toBe(outcome(without.note(id)));
    expect(refused.summary.opening.items).toEqual(without.summary.opening.items);
  }, 180_000);

  test('a document the engine refused at the general opening stays off it when it opens again', async () => {
    const root = await discountCarryRoot();
    const filings = await monthFilings(root);
    // The engine refuses the first item's document on the general opening; the carry is then
    // refused as above, and the books open again without that document.
    let refusedDocument: string | undefined;
    const run = await bookDirect(join(root, 'dump'), 'saga-month:carry-document-refused', {
      filings,
      assumptions: { ...stated, vat: { ...stated.vat, from: '2025-12-01' } },
      answer: (operation, body, result) => {
        if (operation !== 'ledger.general.propose') return result;
        const items = (body as { newItems: { documentId?: string }[] }).newItems;
        refusedDocument ??= items.find((item) => item.documentId)?.documentId;
        const index = items.findIndex((item) => item.documentId === refusedDocument);
        if (index < 0) return result;
        const proposal = result as { issues: unknown[] };
        return {
          ...proposal,
          status: 'blocked',
          issues: [
            ...proposal.issues,
            {
              code: 'DOCUMENT_REFUSED',
              severity: 'block',
              message: 'Documentul nu poate fi atașat poziției.',
              path: `newItems.${index}.documentId`,
            },
          ],
        };
      },
    });
    const { opening } = run;
    expect(refusedDocument).toBeDefined();
    expect([opening.treatment, opening.reversal === null]).toEqual(['migration.journal', false]);
    expect(opening.codes).not.toContain('driver:OPENING_REFUSED');
    const withoutDocument = opening.invoices.filter((entry) =>
      entry.codes.includes('driver:OPENING_DOCUMENT_REFUSED'),
    );
    expect(withoutDocument.map((entry) => [entry.item, entry.document])).toEqual([[true, false]]);
  }, 180_000);

  test('a refused carry whose reversal is refused too leaves 473, and says so on each invoice', async () => {
    const root = await discountCarryRoot();
    const run = await bookDirect(join(root, 'dump'), 'saga-month:carry-reversal-refused', {
      filings: await monthFilings(root),
      assumptions: { ...stated, vat: { ...stated.vat, from: '2025-12-01' } },
      answer: (operation, _body, result) => {
        if (operation !== 'ledger.reverse.propose') return result;
        const proposal = result as { issues: unknown[] };
        return {
          ...proposal,
          status: 'blocked',
          issues: [
            ...proposal.issues,
            { code: 'REVERSAL_REFUSED', severity: 'block', message: 'Stornarea este refuzată.' },
          ],
        };
      },
    });
    const { opening } = run;
    expect(opening.refusals).toMatchObject([
      { treatment: 'vat.carryDeferred', code: 'engine:VAT_CARRY_BREAKDOWN' },
      { treatment: 'ledger.reverse', code: 'engine:REVERSAL_REFUSED' },
    ]);
    expect([opening.treatment, opening.carry, opening.reversal]).toEqual([
      'ledger.general',
      null,
      null,
    ]);
    expect(opening.entry!.lines.filter((line) => /^(4428|473)/.test(line.account))).toEqual([
      { account: '473', side: 'C', amount: '145.30' },
    ]);
    const entry = (id: string) => opening.invoices.find((item) => item.id === id)!;
    // The invoices the carry would have taken have no item.
    for (const id of [carryInvoice.id, discountCarryInvoice.id])
      expect([entry(id).item, entry(id).codes]).toEqual([
        false,
        ['driver:OPENING_VAT_CARRY_REFUSED'],
      ]);
    // The other invoices under VAT on collection have their items, and the engine none of their
    // deferred VAT, which 473 holds: their payments release none.
    for (const id of [purchases.earlier.id, halfPaidCarryInvoice.id])
      expect([entry(id).item, entry(id).codes]).toEqual([
        true,
        ['driver:OPENING_VAT_CARRY_REFUSED'],
      ]);
    const paid = run.settlements.find((record) => record.noteId === '9014')!;
    expect(paid.state).toBe('posted');
    expect(paid.comparison).toMatchObject({ known: ['driver:OPENING_VAT_CARRY_REFUSED'] });
    expect(outcome(run.settlements.find((record) => record.noteId === '9095')!)).toBe(
      'gap driver:EARLIER_INVOICE_NOT_OPEN,driver:OPENING_VAT_CARRY_REFUSED not-comparable:not-posted',
    );
  }, 180_000);

  test('the mapping’s target of such an account comes first, created naming SAGA’s code', async () => {
    const filings = await readFilings(root, syntheticAlias, undefined, syntheticCompany.cui, {
      previousMonth: '2026-08',
      month: '2026-09',
      previousEnd: '2026-08-31',
      last: '2026-09-30',
    });
    if (filings.status !== 'read') throw new Error('filings');
    const mapping = mappingSchema.parse(
      JSON.parse(await readFile(join(root, `.private/mapping/${syntheticAlias}.json`), 'utf8')),
    );
    // A person's decision: SAGA's 6052 is the company's analytic 605.01.
    mapping.accounts.push({
      sourceId: '6052',
      standardId: '6052',
      controlKind: null,
      confirmedByPerson: true,
      decidedBy: 'person',
      target: {
        status: 'mapped',
        account: { kind: 'analytic', action: 'create', code: '605.01', name: 'Apă' },
        party: null,
        requiresOpenItem: false,
      },
    });
    const created: unknown[] = [];
    const run = await bookDirect(join(root, 'dump'), 'saga-month:mapped-subdivision', {
      filings: { ...filings, view: new ReplayMapping(mapping) },
      through: (operation, body) => {
        if (operation === 'accounts.create' && (body as { code: string }).code.startsWith('605'))
          created.push(body);
      },
    });
    expect(created).toEqual([
      { code: '605.01', name: 'Apă', validFrom: '2026-01-01', saftAccount: '6052' },
    ]);
    const water = run.invoices.find((record) => record.id === f.subdivision.id)!;
    expect(outcome(water)).toBe('posted - identical');
    expect(lines(water)[0]).toBe('D 605.01 100.00');
  });

  test('an engine account SAGA books in a note of the month is read as itself', async () => {
    // SAGA's 6052 is the engine's 605, which SAGA books too: FU-071 paid by bank with 5.00 more
    // on 605; the interest the bank pays back on the 29th leaves the statement at the filed
    // balance.
    const books605 = await repository({}, (data) => {
      findingsMonth(data);
      addAccounts(data, [['605', 'Cheltuieli privind energia și apa']]);
      data.REGISTRU!.push(
        ...registruNote('9097', '2026-09-12', 'OP-97', 'Extras banca', [
          ['401.00001', '5121.01', '111.00'],
          ['605', '5121.01', '5.00'],
        ]),
        ...registruNote('9098', '2026-09-29', 'OP-98', 'Extras banca', [
          ['5121.01', '766', '116.00'],
        ]),
      );
      data.NOTE_FACTURI!.push(settlesRow('9097', f.subdivision.id, '2026-09-12', '111.00'));
    });
    const filings = await readFilings(books605, syntheticAlias, undefined, syntheticCompany.cui, {
      previousMonth: '2026-08',
      month: '2026-09',
      previousEnd: '2026-08-31',
      last: '2026-09-30',
    });
    if (filings.status !== 'read') throw new Error('filings');
    const mapping = mappingSchema.parse(
      JSON.parse(await readFile(join(books605, `.private/mapping/${syntheticAlias}.json`), 'utf8')),
    );
    mapping.accounts.push({
      sourceId: '6052',
      standardId: '6052',
      controlKind: null,
      confirmedByPerson: true,
      decidedBy: 'person',
      target: {
        status: 'mapped',
        account: { kind: 'synthetic', code: '605', name: 'Cheltuieli privind energia și apa' },
        party: null,
        requiresOpenItem: false,
      },
    });
    const run = await bookDirect(join(books605, 'dump'), 'saga-month:605-in-notes', {
      filings: { ...filings, view: new ReplayMapping(mapping) },
    });
    const paid = run.settlements.find((record) => record.noteId === '9097')!;
    expect(lines(paid)).toContain('D 605 5.00');
    expect(outcome(paid)).toBe('posted - identical');
    // The invoice's line on the engine's 605 is then SAGA's 6052 under another code.
    const water = run.invoices.find((record) => record.id === f.subdivision.id)!;
    expect(lines(water)[0]).toBe('D 605 100.00');
    expect(outcome(water)).toBe('posted - different:account-choice');
  });
});
