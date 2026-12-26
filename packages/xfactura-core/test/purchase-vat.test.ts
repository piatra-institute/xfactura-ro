import { describe, expect, test } from 'bun:test';
import {
  type AssetState,
  type Evaluation,
  type Loaded,
  type OpenItemState,
  type PostedEntry,
  type ProfileFact,
} from '../src/kernel';
import { questionKinds, questionOf } from '../src/questions/kinds';
import { roRegister } from '../src/ro/register';
import { emptyLoaded, saleInvoice } from '../src/ro/reviews/specs/world';
import {
  creditInput,
  creditRecognition,
  invoiceKinds,
  invoiceRecognition,
  recognitionInput,
} from '../src/ro/treatments/invoices';
import { readsAsRebate } from '../src/ro/treatments/invoice-references';
import { reversal, reversalInput } from '../src/ro/treatments/ledger';
import { prorataYear } from '../src/ro/treatments/prorata';
import { RuleContext } from '../src/rules';
import type { LocalDate } from '../src/time';
import { invoiceDocumentSchema, type InvoiceDocument } from '../src/ubl/invoice-document';

// Synthetic purchases. When their VAT is deducted, by hand from Codul fiscal art. 299 alin. (1)
// lit. a), 301 alin. (2) and 323 alin. (2); what a credit note takes back of it, from art. 304
// alin. (1) lit. b) and the norms' pct. 78 alin. (5) lit. a).

const register = roRegister();
const day = (value: string) => value as LocalDate;
const INVOICE = '00000000-0000-4000-8000-0000000000d1';
const NOTE = '00000000-0000-4000-8000-0000000000d2';
const SECOND = '00000000-0000-4000-8000-0000000000d3';
const PARTY = '00000000-0000-4000-8000-0000000000c1';
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

/** The company as the buyer: the sample sale with its parties swapped. */
const bought = (options: Parameters<typeof saleInvoice>[0]): InvoiceDocument => {
  const body = saleInvoice(options);
  return invoiceDocumentSchema.parse({ ...body, supplier: body.customer, customer: body.supplier });
};

function world(
  documents: [id: string, kind: string, body: InvoiceDocument, extra?: object][],
  facts: [axis: string, value: string, from?: string][] = [['vat.status', 'normal_vat']],
): Loaded {
  const loaded = emptyLoaded(
    facts.map(([axis, value, from]): ProfileFact => ({
      axis,
      value,
      effectiveFrom: day(from ?? '2020-01-01'),
    })),
  );
  for (const [id, kind, body, extra] of documents)
    (loaded.documents as Map<string, unknown>).set(id, {
      id,
      kind,
      schema: 'invoice',
      body,
      bodyHash: id,
      docDate: body.issueDate,
      partyId: PARTY,
      currency: 'RON',
      number: body.number,
      evidenceId: null,
      ...extra,
    });
  return loaded;
}

const recognize = (loaded: Loaded, input: Record<string, unknown>, documentId = INVOICE) =>
  invoiceRecognition.evaluate(
    recognitionInput.parse({ documentId, ...input }),
    loaded,
    new RuleContext(register, 'preview'),
  );
const issues = (evaluation: Evaluation) =>
  evaluation.issues.map((issue) => `${issue.severity} ${issue.code}`);
const lines = (evaluation: Evaluation) =>
  evaluation.effect?.lines.map((line) => `${line.side} ${line.account} ${line.bani}`);

describe('when a purchase deducts its VAT', () => {
  /** Tax point, period, the day held on the entry, and the issues. */
  const when = (
    invoice: Parameters<typeof saleInvoice>[0],
    input: Record<string, unknown> = {},
    record: object = {},
    facts?: [string, string, string?][],
  ) => {
    const evaluation = recognize(
      world([[INVOICE, invoiceKinds.purchase, bought(invoice), record]], facts),
      { account: '628', ...input },
    );
    const entry = evaluation.effect?.taxEntries[0];
    return [
      entry?.taxPoint,
      entry?.taxPeriod,
      entry?.attributes.heldOn ?? null,
      issues(evaluation),
    ] as unknown[];
  };
  const july = { issueDate: '2026-09-05', deliveryDate: '2026-07-31', net: '1000.00', rate: '21' };

  test('supplied in July and invoiced in September, in September at the rate of July', () => {
    const at = [['2026-07-31', '2026-09', '2026-09-05', ['info LATE_DEDUCTION']]];
    expect([when(july)]).toEqual(at);
    // The amounts and the exigibility are the supply's; a supply before August 2025 keeps 19%.
    const evaluation = recognize(
      world([
        [
          INVOICE,
          invoiceKinds.purchase,
          bought({ ...july, issueDate: '2025-08-20', deliveryDate: '2025-07-31', rate: '19' }),
        ],
      ]),
      { account: '628' },
    );
    expect(evaluation.effect?.taxEntries[0]).toMatchObject({
      code: 'S-19',
      exigibility: '2025-07-31',
      taxPeriod: '2025-08',
      deductibleBani: 19000n,
    });
    expect(lines(evaluation)).toEqual(['D 628 100000', 'D 4426 19000', 'C 401 119000']);
  });

  test('the same month, or an invoice before the supply: the tax point, nothing recorded', () => {
    expect(when({ issueDate: '2026-09-05', net: '1000.00', rate: '21' })).toEqual([
      '2026-09-05',
      '2026-09',
      null,
      [],
    ]);
    expect(when({ ...july, deliveryDate: '2026-10-10' })[1]).toBe('2026-09');
  });

  const end = { issueDate: '2026-09-30', net: '1000.00', rate: '21' };
  test('SPV’s date decides, even before the return of the month is filed', () => {
    expect(when(end, {}, { receivedOn: '2026-10-03' })).toEqual([
      '2026-09-30',
      '2026-10',
      '2026-10-03',
      ['info LATE_DEDUCTION'],
    ]);
    // A person does not override it, but may repeat it.
    expect(when(end, { heldOn: '2026-09-30' }, { receivedOn: '2026-10-03' })[3]).toContain(
      'block HELD_DATE',
    );
    expect(when(end, { heldOn: '2026-10-03' }, { receivedOn: '2026-10-03' })[1]).toBe('2026-10');
  });

  test('a person’s date is confirmed when it moves the period, and never precedes the issue', () => {
    expect(when(end, { heldOn: '2026-10-03' })).toEqual([
      '2026-09-30',
      '2026-10',
      '2026-10-03',
      ['ack LATE_DEDUCTION'],
    ]);
    expect(when(end, { heldOn: '2026-09-30' })[3]).toEqual([]);
    expect(when(end, { heldOn: '2026-09-29' })[3]).toEqual(['block HELD_DATE']);
    // Nor is it after the engine's day.
    const today = (heldOn: string) => {
      const loaded = world([[INVOICE, invoiceKinds.purchase, bought(end)]]);
      return issues(recognize({ ...loaded, today: day('2026-10-05') }, { account: '628', heldOn }));
    };
    expect(today('2026-10-05')).toEqual(['ack LATE_DEDUCTION']);
    expect(today('2026-10-06')).toContain('block HELD_DATE');
    const sale = recognize(world([[INVOICE, invoiceKinds.sale, saleInvoice(end)]]), {
      account: '704',
      heldOn: '2026-10-03',
    });
    expect(issues(sale)).toEqual(['block HELD_DATE']);
  });

  test('without a date of receipt, asked when the file came after the period ended', () => {
    const recorded = (recordedOn: string, input = {}, extra = {}, facts?: [string, string][]) =>
      when(end, input, { recordedOn, ...extra }, facts).slice(1);
    // Added in September, it was received by then; later, a person confirms it or says when.
    expect(recorded('2026-09-30')).toEqual(['2026-09', null, []]);
    expect(recorded('2026-10-05')).toEqual(['2026-09', null, ['ack HELD_DATE_ASSUMED']]);
    expect(recorded('2026-10-05', { heldOn: '2026-09-30' })).toEqual(['2026-09', null, []]);
    expect(recorded('2026-10-05', { heldOn: '2026-10-02' })).toEqual([
      '2026-10',
      '2026-10-02',
      ['ack LATE_DEDUCTION'],
    ]);
    // SPV's date answers it, a quarter ends later, and nothing deducted has no period to choose.
    expect(recorded('2026-10-05', {}, { receivedOn: '2026-09-30' })).toEqual(['2026-09', null, []]);
    const quarterly: [string, string][] = [
      ['vat.status', 'normal_vat'],
      ['vat.period', 'quarterly'],
    ];
    expect(recorded('2026-09-30', {}, {}, quarterly)[2]).toEqual([]);
    expect(recorded('2026-10-05', {}, {}, quarterly)[2]).toEqual(['ack HELD_DATE_ASSUMED']);
    expect(recorded('2026-10-05', { deduction: 'none' })[2]).toEqual([]);
  });

  test('a sale stays in its tax point’s period', () => {
    const sale = recognize(world([[INVOICE, invoiceKinds.sale, saleInvoice(july)]]), {
      account: '704',
    });
    expect(sale.effect?.taxEntries[0]?.taxPeriod).toBe('2026-07');
    expect(issues(sale)).toEqual([]);
  });

  test('quarterly: only another quarter is later', () => {
    const quarterly: [string, string][] = [
      ['vat.status', 'normal_vat'],
      ['vat.period', 'quarterly'],
    ];
    expect(when(july, {}, {}, quarterly).slice(1)).toEqual(['2026-Q3', null, []]);
    expect(when(end, {}, { receivedOn: '2026-10-03' }, quarterly)[1]).toBe('2026-Q4');
  });

  test('VAT on collection defers from the period the invoice is held; its payment deducts', () => {
    const evaluation = recognize(
      world(
        [[INVOICE, invoiceKinds.purchase, bought(july), { receivedOn: '2026-09-07' }]],
        [
          ['vat.status', 'normal_vat'],
          ['vat.cash', 'yes'],
        ],
      ),
      { account: '628' },
    );
    expect(evaluation.effect?.taxEntries[0]).toMatchObject({
      taxPoint: '2026-07-31',
      exigibility: null,
      taxPeriod: '2026-09',
      attributes: { heldOn: '2026-09-07' },
    });
    expect(lines(evaluation)).toEqual(['D 628 100000', 'D 4428 21000', 'C 401 121000']);
    expect(issues(evaluation)).toEqual(['info LATE_DEDUCTION']);
    expect(evaluation.issues[0]!.message).toContain('se deduce la plată (TVA la încasare)');
  });

  test('a pro-rata follows its year, and is not carried into the next', () => {
    const facts: [string, string, string?][] = [
      ['vat.status', 'normal_vat'],
      ['vat.prorata', '50', '2026-01-01'],
    ];
    expect(when(july, { deduction: 'prorata' }, {}, facts).slice(0, 2)).toEqual([
      '2026-07-31',
      '2026-09',
    ]);
    const december = { ...july, deliveryDate: '2026-12-31', issueDate: '2027-01-08' };
    expect(when(december, { deduction: 'prorata' }, {}, facts)[3]).toContain(
      'block PRORATA_LATE_YEAR',
    );
  });

  test('nothing deducted, nothing to say, and the entry still leaves the declared period', () => {
    expect(when(july, { deduction: 'none' })).toEqual(['2026-07-31', '2026-09', '2026-09-05', []]);
  });
});

/** The kernel's posting of a recognition or a note into `loaded`: its lines, its tax entries and
 * what moved on the invoice's payable. */
function post(loaded: Loaded, evaluation: Evaluation, n: number, itemId: string, document: string) {
  const effect = evaluation.effect!;
  const entryId = uuid(900 + n);
  const booked = effect.lines.map((line) =>
    line.openItem === 'counterparty' ? { ...line, openItem: itemId } : line,
  );
  (loaded.entries as Map<string, PostedEntry>).set(entryId, {
    id: entryId,
    number: n,
    date: effect.date,
    journalCode: effect.journalCode,
    description: effect.description,
    lines: booked,
    taxEntries: effect.taxEntries,
  });
  const moved = booked
    .filter((line) => line.openItem === itemId)
    .reduce((sum, line) => sum + (line.side === 'C' ? line.bani : -line.bani), 0n);
  const before = loaded.openItems.get(itemId);
  const balance = (before?.balanceBani ?? 0n) + moved;
  (loaded.openItems as Map<string, OpenItemState>).set(itemId, {
    id: itemId,
    kind: 'payable',
    controlAccount: '401',
    partyId: PARTY,
    currency: 'RON',
    normalSide: 'C',
    mayReverse: false,
    balanceBani: balance,
    balanceMinor: balance,
    documentId: document,
    dueDate: null,
    originEntryId: before?.originEntryId ?? entryId,
    movements: (before?.movements ?? 0) + 1,
    history: [...(before?.history ?? []), entryId],
  } as OpenItemState);
}

describe('a credit note takes back only the VAT the invoice deducted', () => {
  const ITEM = uuid(801);
  const invoice = bought({ issueDate: '2026-09-05', net: '1000.00', rate: '21' });
  const noteOf = (net: string, id = NOTE, number = 'CN-1'): [string, string, InvoiceDocument] => [
    id,
    invoiceKinds.purchaseCredit,
    invoiceDocumentSchema.parse({
      ...bought({ issueDate: '2026-10-05', net, rate: '21' }),
      documentType: 'credit_note',
      number,
      originalInvoiceNumber: 'EX-1',
    }),
  ];
  const credit = (loaded: Loaded, input: Record<string, unknown>, documentId = NOTE) =>
    creditRecognition.evaluate(
      creditInput.parse({ documentId, originalDocumentId: INVOICE, ...input }),
      loaded,
      new RuleContext(register, 'preview'),
    );
  /** The invoice of 1,000 + 210 booked with `input`, and the notes it is credited with. */
  const booked = (
    input: Record<string, unknown>,
    notes = [noteOf('100.00')],
    facts?: [string, string, string?][],
  ) => {
    const loaded = world([[INVOICE, invoiceKinds.purchase, invoice], ...notes], facts);
    const first = recognize(loaded, input);
    expect(first.effect).not.toBeNull();
    post(loaded, first, 1, ITEM, INVOICE);
    return loaded;
  };

  test('read from the invoice when not stated: nothing, half, all of it', () => {
    const cases: [string, string[]][] = [
      ['none', ['D 6022 -12100', 'C 401 -12100']],
      ['limited', ['D 6022 -11050', 'D 4426 -1050', 'C 401 -12100']],
      ['full', ['D 6022 -10000', 'D 4426 -2100', 'C 401 -12100']],
    ];
    for (const [deduction, expected] of cases) {
      const evaluation = credit(booked({ account: '6022', deduction }), { account: '6022' });
      expect([deduction, lines(evaluation), issues(evaluation)]).toEqual([deduction, expected, []]);
    }
  });

  test('a company outside VAT deducted nothing, and a pro-rata takes back its share', () => {
    const outside = booked({ account: '6022', deduction: 'none' }, undefined, [
      ['vat.status', 'non_vat'],
    ]);
    expect(lines(credit(outside, { account: '6022' }))).toEqual(['D 6022 -12100', 'C 401 -12100']);
    expect(issues(credit(outside, { account: '6022', deduction: 'full' }))).toEqual([
      'block CREDIT_DEDUCTION',
    ]);
    const mixed = booked({ account: '628', deduction: 'prorata' }, undefined, [
      ['vat.status', 'normal_vat'],
      ['vat.prorata', '40', '2026-01-01'],
    ]);
    // 40% of 21.00 lei.
    expect(lines(credit(mixed, { account: '628' }))).toEqual([
      'D 628 -11260',
      'D 4426 -840',
      'C 401 -12100',
    ]);
  });

  test('stated larger, it is refused; stated smaller, confirmed', () => {
    const half = booked({ account: '6022', deduction: 'limited' });
    expect(issues(credit(half, { account: '6022', deduction: 'full' }))).toEqual([
      'block CREDIT_DEDUCTION',
    ]);
    expect(issues(credit(half, { account: '6022', deduction: 'none' }))).toEqual([
      'ack CREDIT_DEDUCTION_LESS',
    ]);
    const nothing = booked({ account: '6022', deduction: 'none' });
    expect(issues(credit(nothing, { account: '6022', deduction: 'limited' }))).toEqual([
      'block CREDIT_DEDUCTION',
    ]);
  });

  test('notes on parts of an invoice take back its deduction to the ban, never more', () => {
    // 210.00 of VAT, 105.00 deducted. Notes of 333.30, 333.30 and 333.40: VAT 69.99, 69.99 and
    // 70.01, whose halves round to 35.00, 35.00 and 35.01, one ban over.
    const notes = [
      noteOf('333.30', NOTE, 'CN-1'),
      noteOf('333.30', SECOND, 'CN-2'),
      noteOf('333.40', uuid(4), 'CN-3'),
    ];
    const loaded = booked({ account: '6022', deduction: 'limited' }, notes);
    const taken = notes.map(([id], n) => {
      const evaluation = credit(loaded, { account: '6022' }, id);
      post(loaded, evaluation, n + 2, ITEM, INVOICE);
      return evaluation.effect!.taxEntries[0]!.deductibleBani;
    });
    expect(taken).toEqual([-3500n, -3500n, -3500n]);
    // The invoice is credited whole: another note has no deduction left to take back.
    const more = world([noteOf('100.00', uuid(5), 'CN-4')]).documents.get(uuid(5))!;
    (loaded.documents as Map<string, unknown>).set(uuid(5), more);
    expect(issues(credit(loaded, { account: '6022' }, uuid(5)))).toContain(
      'block CREDIT_DEDUCTION',
    );
  });

  test('an invoice deducted in full on one part and not on another is asked, never averaged', () => {
    const loaded = booked({
      allocations: [
        { account: '628', vat: 'S-21', amount: '500.00' },
        { account: '623', vat: 'S-21', amount: '500.00', deduction: 'none' },
      ],
    });
    // Half of its VAT is deducted, as a car's would be: still two parts, not a limited share.
    expect(issues(credit(loaded, { account: '628' }))).toEqual(['block CREDIT_DEDUCTION']);
    expect(lines(credit(loaded, { account: '628', deduction: 'full' }))).toEqual([
      'D 628 -10000',
      'D 4426 -2100',
      'C 401 -12100',
    ]);
    expect(lines(credit(loaded, { account: '623', deduction: 'none' }))).toEqual([
      'D 623 -12100',
      'C 401 -12100',
    ]);
    // 600.00 credited with all its VAT is more than the 105.00 lei deducted.
    const large = booked(
      {
        allocations: [
          { account: '628', vat: 'S-21', amount: '500.00' },
          { account: '623', vat: 'S-21', amount: '500.00', deduction: 'none' },
        ],
      },
      [noteOf('600.00')],
    );
    expect(issues(credit(large, { account: '628', deduction: 'full' }))).toEqual([
      'block CREDIT_DEDUCTION',
    ]);
  });

  test('a discount granted later asks about 609', () => {
    const [id, kind, body] = noteOf('100.00');
    const rebate = {
      ...body,
      lines: body.lines.map((line) => ({ ...line, description: 'Discount de volum trim. III' })),
    };
    const loaded = booked({ account: '628' }, [[id, kind, rebate]]);
    expect(issues(credit(loaded, { account: '628' }))).toEqual(['ack DISCOUNT_ACCOUNT']);
    const own = credit(loaded, { account: '609' });
    expect(issues(own)).toEqual([]);
    expect(lines(own)).toEqual(['D 609 -10000', 'D 4426 -2100', 'C 401 -12100']);
  });

  test('without the invoice’s VAT in the books, a VAT payer is asked', () => {
    const loaded = booked({ account: '628' });
    const entry = [...loaded.entries.values()][0]!;
    (loaded.entries as Map<string, PostedEntry>).set(entry.id, { ...entry, taxEntries: [] });
    expect(issues(credit(loaded, { account: '628' }))).toEqual(['block CREDIT_DEDUCTION']);
    expect(issues(credit(loaded, { account: '628', deduction: 'full' }))).toEqual([]);
  });

  test('a note on several invoices takes back what each deducted', () => {
    const other = invoiceDocumentSchema.parse({ ...invoice, number: 'EX-2' });
    const single = noteOf('200.00')[2];
    const row = single.lines[0]!;
    const note = invoiceDocumentSchema.parse({
      ...single,
      originalInvoiceNumber: 'EX-1',
      invoiceReferences: [
        { number: 'EX-1', issueDate: null },
        { number: 'EX-2', issueDate: null },
      ],
      lines: ['EX-1', 'EX-2'].map((number, i) => ({
        ...row,
        id: String(i + 1),
        net: '100.00',
        invoiceReferences: [{ number, issueDate: null }],
      })),
    });
    const loaded = world([
      [INVOICE, invoiceKinds.purchase, invoice],
      [SECOND, invoiceKinds.purchase, other],
      [NOTE, invoiceKinds.purchaseCredit, note],
    ]);
    post(loaded, recognize(loaded, { account: '628' }), 1, ITEM, INVOICE);
    post(
      loaded,
      recognize(loaded, { account: '628', deduction: 'none' }, SECOND),
      2,
      uuid(802),
      SECOND,
    );
    const evaluation = credit(loaded, { account: '628', otherOriginalDocumentIds: [SECOND] });
    expect(issues(evaluation)).toEqual([]);
    expect(lines(evaluation)).toEqual([
      'D 628 -10000',
      'D 4426 -2100',
      'C 401 -12100',
      'D 628 -12100',
      'C 401 -12100',
    ]);
  });
});

describe('a correction never takes VAT back before it was deducted', () => {
  const ITEM = uuid(803);
  const evidence = uuid(7);
  /** 1,000 + 210 of 30 September, downloadable from SPV on 2 October: deducted in October. */
  const late = (facts?: [string, string, string?][]) => {
    const invoice = bought({ issueDate: '2026-09-30', net: '1000.00', rate: '21' });
    const note = (id: string, issueDate: string): [string, string, InvoiceDocument] => [
      id,
      invoiceKinds.purchaseCredit,
      invoiceDocumentSchema.parse({
        ...bought({ issueDate, net: '1000.00', rate: '21' }),
        documentType: 'credit_note',
        number: `CN-${issueDate}`,
        originalInvoiceNumber: 'EX-1',
      }),
    ];
    const loaded = world(
      [
        [INVOICE, invoiceKinds.purchase, invoice, { receivedOn: '2026-10-02' }],
        note(NOTE, '2026-09-30'),
        note(SECOND, '2026-11-03'),
      ],
      facts,
    );
    (loaded.evidence as Map<string, unknown>).set(evidence, { id: evidence });
    post(loaded, recognize(loaded, { account: '628' }), 1, ITEM, INVOICE);
    return loaded;
  };
  const entries = (evaluation: Evaluation) =>
    evaluation.effect?.taxEntries.map((entry) => [
      entry.deductibleBani,
      entry.taxPeriod,
      entry.attributes.heldOn ?? null,
    ]);
  const credit = (loaded: Loaded, documentId: string) =>
    creditRecognition.evaluate(
      creditInput.parse({ documentId, originalDocumentId: INVOICE, account: '628' }),
      loaded,
      new RuleContext(register, 'preview'),
    );
  const storno = (loaded: Loaded, date: string) =>
    reversal.evaluate(
      reversalInput.parse({
        entryId: uuid(901),
        date,
        reason: 'Înregistrare greșită',
        evidenceId: evidence,
        method: 'red',
      }),
      loaded,
      new RuleContext(register, 'preview'),
    );

  test('a credit note: with the deduction when dated before it, later in its own period', () => {
    expect(entries(credit(late(), NOTE))).toEqual([[-21000n, '2026-10', '2026-10-02']]);
    expect(entries(credit(late(), SECOND))).toEqual([[-21000n, '2026-11', null]]);
  });

  test('a storno cancels the deduction on its own row, or corrects it later as any other', () => {
    expect(entries(storno(late(), '2026-09-30'))).toEqual([[-21000n, '2026-10', '2026-10-02']]);
    expect(entries(storno(late(), '2026-10-20'))).toEqual([[-21000n, '2026-10', '2026-10-02']]);
    expect(entries(storno(late(), '2026-11-20'))).toEqual([[-21000n, '2026-11', null]]);
    const quarterly: [string, string][] = [
      ['vat.status', 'normal_vat'],
      ['vat.period', 'quarterly'],
    ];
    expect(entries(storno(late(quarterly), '2026-09-30'))).toEqual([
      [-21000n, '2026-Q4', '2026-10-02'],
    ]);
  });

  test('under VAT on collection, a note takes the deferral back in the period it was recorded', () => {
    const cash = late([
      ['vat.status', 'normal_vat'],
      ['vat.cash', 'yes'],
    ]);
    // The item's balance as the ledger signs it: a payable is a credit.
    Object.assign(cash.openItems.get(ITEM)!, { balanceBani: -121000n, balanceMinor: -121000n });
    expect(credit(cash, NOTE).effect?.taxEntries).toMatchObject([
      { exigibility: null, deductibleBani: -21000n, taxPeriod: '2026-10' },
    ]);
  });
});

describe('the date of a supply invoiced without it', () => {
  /** A sale of 5 September to a customer with 500 lei on 418 since 31 August. */
  const accrued = (options: Partial<Parameters<typeof saleInvoice>[0]> = {}) => {
    const loaded = world([
      [
        INVOICE,
        invoiceKinds.sale,
        saleInvoice({ issueDate: '2026-09-05', net: '1000.00', rate: '21', ...options }),
      ],
    ]);
    (loaded.openItems as Map<string, unknown>).set(uuid(50), {
      id: uuid(50),
      kind: 'accrual.receivable',
      partyId: PARTY,
      balanceBani: 50000n,
      origin: { date: '2026-08-31' },
    });
    return loaded;
  };
  const answered = (loaded: Loaded, suppliedOn: string) => {
    const asked = questionOf(
      recognize(loaded, { account: '704' }).issues.find((issue) => issue.code === 'SUPPLY_DATE')!,
    )!;
    (loaded.answers as Map<string, unknown>).set(uuid(70), {
      questionId: uuid(70),
      answerId: uuid(71),
      ...asked,
      value: questionKinds['supply.date'].answer({}).parse({ suppliedOn }),
      evidenceId: uuid(72),
      answeredAt: '2026-09-06T10:00:00Z',
    });
    return loaded;
  };

  test('is asked as a date, and its answer gives the tax point', () => {
    const asking = recognize(accrued(), { account: '704' });
    expect(issues(asking)).toEqual(['block SUPPLY_DATE']);
    expect(questionOf(asking.issues[0]!)).toEqual({
      kind: 'supply.date',
      subject: { kind: 'document', id: INVOICE },
      params: { number: 'EX-1', issueDate: '2026-09-05' },
    });
    const august = recognize(answered(accrued(), '2026-08-31'), { account: '704' });
    // Another period than the invoice's: named, for a person to confirm.
    expect(issues(august)).toEqual(['ack SUPPLY_PERIOD']);
    expect(august.issues[0]!.message).toContain('TVA se colectează în perioada 2026-08');
    expect(august.effect?.taxEntries[0]).toMatchObject({
      taxPoint: '2026-08-31',
      taxPeriod: '2026-08',
    });
    // Supplied on the invoice's own day (rent due then): no accrued work of August is meant.
    const september = recognize(answered(accrued(), '2026-09-05'), { account: '704' });
    expect(issues(september)).toEqual([]);
    expect(september.effect?.taxEntries[0]?.taxPeriod).toBe('2026-09');
  });

  test('stated in another year is never taken in silence', () => {
    const stated = (serviceDate: string) =>
      recognize(accrued(), { account: '704', serviceDate }).issues.find(
        (issue) => issue.code === 'SUPPLY_PERIOD',
      );
    expect(stated('2025-08-31')?.message).toContain('perioada 2025-08');
    // After the invoice, the VAT stays chargeable when it was issued.
    expect(stated('2026-10-10')?.message).toContain('TVA se colectează în perioada 2026-09');
    expect(stated('2026-09-02')).toBeUndefined();
  });

  test('is not asked of an invoice for a period that begins after the accrued work', () => {
    const period = (start: string) =>
      issues(
        recognize(accrued({ invoicePeriod: { start, end: '2026-09-30' } }), { account: '704' }),
      );
    expect(period('2026-09-01')).toEqual([]);
    expect(period('2026-08-15')).toEqual(['block SUPPLY_DATE']);
  });
});

describe('a discount on the invoice', () => {
  /** An invoice of 950 net: 1,000 less a line of 50 with the text given. */
  const discounted = (text: string, currency = 'RON') => {
    const base = bought({ issueDate: '2026-09-10', net: '950.00', rate: '21' });
    const body = invoiceDocumentSchema.parse({
      ...base,
      currency,
      ...(currency === 'RON' ? {} : { vatCurrency: 'RON', vatAccountingTotal: '997.50' }),
      lines: [
        { ...base.lines[0]!, id: '1', description: 'Servicii', net: '1000.00' },
        { ...base.lines[0]!, id: '2', description: text, net: '-50.00' },
      ],
    });
    return world([[INVOICE, invoiceKinds.purchase, body]]);
  };
  const asks = (text: string) =>
    issues(recognize(discounted(text), { account: '628' })).includes('block DISCOUNT_KIND');

  test('is asked about when its text speaks of a discount for paying early', () => {
    const early = [
      'Scont 2%',
      'Reducere pentru plata în avans',
      'Reducere pentru achitare în 10 zile',
      'Discount 2% plata la 10 zile',
      'Reducere plată cash',
      'Early payment discount',
      'Discount pentru plata în primele 10 zile',
      'Reducere pt. plata în max. 5 zile',
      'Discount pentru plata în cel mult 7 zile',
      'Remiză pentru plată promptă',
      'Reducere 5% achitat până la 15.10',
    ];
    const other = [
      'Plata în termen',
      'Retur platformă anticipată',
      'Regularizare plată anticipată chirie',
      'Discount volum',
      'Reducere comercială',
      'Discount comercial plata în termen de 30 zile',
      'Discount comercial 5%. Plata la 30 zile',
      'Discount 3% - plata prin OP în termen de 60 de zile',
      'Discount comercial, plata cash',
      'Discount 5%. Plată numerar',
      'Reducere preț, plata până la 30 de zile',
    ];
    expect(early.filter((text) => !asks(text))).toEqual([]);
    expect(other.filter(asks)).toEqual([]);
  });

  test('that is none, by the answer, lowers the account of the invoice', () => {
    const loaded = discounted('Reducere pentru plata în avans');
    const issue = recognize(loaded, { account: '628' }).issues.find(
      (item) => item.code === 'DISCOUNT_KIND',
    )!;
    const question = questionOf(issue)!;
    expect((question.params.options as { value: string }[]).map((option) => option.value)).toEqual([
      'financial',
      'trade',
      'other',
    ]);
    const answer = (value: string) => {
      (loaded.answers as Map<string, unknown>).set(uuid(70), {
        questionId: uuid(70),
        answerId: uuid(71),
        ...question,
        value: { value },
        evidenceId: uuid(72),
        answeredAt: '2026-09-11T10:00:00Z',
      });
      return lines(recognize(loaded, { account: '628' }));
    };
    expect(answer('other')).toEqual(['D 628 95000', 'D 4426 19950', 'C 401 114950']);
    expect(answer('financial')).toEqual([
      'D 628 100000',
      'C 767 5000',
      'D 4426 19950',
      'C 401 114950',
    ]);
  });

  test('in a foreign currency is refused', () => {
    const euro = discounted('Scont 2%', 'EUR');
    (euro.fxRates as Map<string, unknown>).set('EUR', [
      {
        id: 'EUR/2026-09-09',
        source: 'BNR',
        currency: 'EUR',
        date: '2026-09-09',
        rate: '5.0000',
        multiplier: 1,
      },
    ]);
    const refused = recognize(euro, {
      allocations: [
        { account: '628', vat: 'S-21', amount: '1000.00' },
        { account: '767', vat: 'S-21', amount: '-50.00' },
      ],
    });
    expect(issues(refused)).toContain('block DISCOUNT_CURRENCY');
  });
});

describe('a discount granted after the invoice', () => {
  test('is read from the words for one, never from goods that carry them', () => {
    const reads = (description: string) =>
      readsAsRebate({ lines: [{ description }] } as Pick<InvoiceDocument, 'lines'>);
    const rebates = [
      'Reducere 2 x 50 lei',
      'Risturn trim. III',
      'Discount volum',
      'Bonificație',
      'Remiză',
      'Reducere comercială',
      'Reducere preț oțel beton',
      'Bonus de volum',
    ];
    const goods = [
      'Masă rabatabilă',
      'Reducer de presiune',
      'Reducere PVC 110/75 retur',
      'Bonus Pack',
      'Retur parfum Bonus Pack',
    ];
    expect(rebates.filter((text) => !reads(text))).toEqual([]);
    expect(goods.filter(reads)).toEqual([]);
  });
});

describe('a fixed asset sold', () => {
  const ASSET = uuid(60);
  const ITEM = uuid(804);
  /** The company's sale of an asset for 1,000 + 210, and its credit note. */
  const sold = () => {
    const sale = saleInvoice({ issueDate: '2026-09-05', net: '1000.00', rate: '21' });
    const loaded = world([
      [INVOICE, invoiceKinds.sale, sale],
      [
        NOTE,
        invoiceKinds.saleCredit,
        invoiceDocumentSchema.parse({
          ...saleInvoice({ issueDate: '2026-09-20', net: '1000.00', rate: '21' }),
          documentType: 'credit_note',
          number: 'CN-1',
          originalInvoiceNumber: 'EX-1',
        }),
      ],
    ]);
    (loaded.assets as Map<string, unknown>).set(ASSET, {
      id: ASSET,
      number: 'MF-1',
      name: 'Utilaj',
      disposedOn: '2026-09-05',
    });
    return loaded;
  };
  const part = (amount: string, extra: Record<string, unknown> = {}) => ({
    account: '7583',
    vat: 'S-21',
    amount,
    ...extra,
  });

  test('its invoice and its credit note both carry the asset', () => {
    const loaded = sold();
    const sale = recognize(loaded, { allocations: [part('1000.00', { asset: ASSET })] });
    expect(sale.effect?.taxEntries[0]?.attributes.assets).toBe(ASSET);
    post(loaded, sale, 1, ITEM, INVOICE);
    Object.assign(loaded.openItems.get(ITEM)!, {
      kind: 'receivable',
      controlAccount: '461',
      normalSide: 'D',
      balanceBani: 121000n,
      balanceMinor: 121000n,
    });
    const note = creditRecognition.evaluate(
      creditInput.parse({ documentId: NOTE, originalDocumentId: INVOICE, account: '7583' }),
      loaded,
      new RuleContext(register, 'preview'),
    );
    expect(
      note.effect?.taxEntries.map((entry) => [entry.baseBani, entry.attributes.assets]),
    ).toEqual([[-100000n, ASSET]]);
  });

  test('is named once, and never beside other income of the same invoice', () => {
    const twice = recognize(sold(), {
      allocations: [part('400.00', { asset: ASSET }), part('600.00', { asset: ASSET })],
    });
    expect(issues(twice)).toContain('block ASSET');
    const mixed = recognize(sold(), {
      allocations: [
        part('400.00', { asset: ASSET }),
        { account: '704', vat: 'S-21', amount: '600.00' },
      ],
    });
    expect(issues(mixed)).toContain('block ACCOUNT_MIX');
  });

  // Capital goods used in the business and sold are left out of the pro-rata (art. 300 alin. (7)
  // lit. a)): they would raise it.
  test('stays out of the pro-rata', () => {
    const entry = (taxNo: number, code: string, bani: bigint, attributes = {}) => ({
      entryId: uuid(1),
      seq: 1,
      taxNo,
      key: 'vat',
      code,
      direction: 'output' as const,
      baseBani: bani,
      taxBani: 0n,
      deductibleBani: 0n,
      ledgerBani: 0n,
      taxPoint: '2026-05-10' as LocalDate,
      exigibility: '2026-05-10' as LocalDate,
      documentId: uuid(taxNo),
      partyId: PARTY,
      originTaxEntry: null,
      attributes,
    });
    const suppliesWith = (account: string) =>
      prorataYear(
        [
          entry(1, 'S-21', 100_00n),
          entry(2, 'EX-292', 300_00n),
          entry(3, 'S-21', 900_00n, { assets: uuid(9) }),
        ],
        2026,
        new Set(),
        new Map(),
        new Map([[uuid(9), { id: uuid(9), account, catalogCode: '2.1' } as AssetState]]),
      ).supplies;
    expect(suppliesWith('2131')).toMatchObject({
      withDeduction: 100_00n,
      withoutDeduction: 300_00n,
      excluded: 900_00n,
    });
    // A building is left out only as an accessory operation, with its analysis (lit. c)).
    expect(suppliesWith('212')).toMatchObject({
      withDeduction: 1000_00n,
      withoutDeduction: 300_00n,
      excluded: 0n,
    });
  });
});
